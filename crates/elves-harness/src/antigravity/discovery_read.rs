//! Antigravity 会话发现、侧栏聚合、目录/模型/Skill 探测及只读统计查询。

use super::*;
use crate::queue_input::publish_queue_changed;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NativeCapabilityKind {
    Fork,
    ForkHistory,
    Side,
}

/// 在 `timeout` 内异步等待首个 `available_commands_update` 帧；
/// 传入 `buffered` 时将期间收到的其他帧按序暂存供后续重放，否则丢弃非目标帧。
pub(super) async fn wait_for_available_commands(
    updates: &mut tokio::sync::mpsc::UnboundedReceiver<Value>,
    timeout: Duration,
    mut buffered: Option<&mut Vec<Value>>,
) -> Option<(Vec<Value>, bool)> {
    let deadline = tokio::time::Instant::now() + timeout;
    while let Ok(Some(frame)) = tokio::time::timeout_at(deadline, updates.recv()).await {
        if let Some(parsed) = projection::extract_available_commands_update(&frame) {
            return Some(parsed);
        }
        if let Some(buf) = buffered.as_deref_mut() {
            buf.push(frame);
        }
    }
    None
}

#[derive(Default)]
struct SidebarGoalSupportMaps {
    command_goal_support: HashMap<(String, String), bool>,
    instance_goal_support: HashMap<String, bool>,
    workspace_goal_overrides: HashMap<(String, String), bool>,
    signed_out_instances: HashSet<String>,
}

const WORKSPACE_GOAL_OVERRIDE_CACHE_TTL: Duration = Duration::from_secs(2);
const WSL_GOAL_OVERRIDE_SOFT_BUDGET: Duration = Duration::from_millis(120);

impl Antigravity {
    /// OPT-061（MUST-2 / 复验 F3）：聚合侧栏原生 `/goal` 能力快照与工作区自定义 `goal` 技能遮蔽表；
    /// 先为所有可见实例补齐真实 `quota_identity`（停机 WSL 零冷唤醒），杜绝重启冷态 `quota_identities` 为空时跳过登出/换号校验；
    /// 实例级快照允许命中未标脏/同账号/同版本的自然过期磁盘恢复快照，并与各可见工作区遮蔽检查统一收口。
    async fn collect_sidebar_goal_support_maps(
        &self,
        enabled: Option<&[String]>,
    ) -> SidebarGoalSupportMaps {
        let (unique_goal_check_cwds, visible_inst_cfgs): (
            Vec<((String, String), EnvConfig, String)>,
            Vec<(String, EnvConfig)>,
        ) = {
            let saved = self.saved.read_snapshot();
            let mut seen_cwds = HashSet::new();
            let mut seen_insts = HashSet::new();
            let mut out_cwds = Vec::new();
            let mut out_insts = Vec::new();
            for c in saved.conversations.values().filter(|c| {
                c.side.is_none()
                    && crate::session_deletion::is_visible_conversation(
                        &self.deletions,
                        c.deleted,
                        &c.config.instance_id(),
                        &c.native_id,
                        enabled,
                    )
            }) {
                let inst_id = c.config.instance_id();
                if seen_insts.insert(inst_id.clone()) {
                    out_insts.push((inst_id.clone(), c.config.clone()));
                }
                let key = (inst_id, Self::command_catalog_cwd_key(&c.config, &c.cwd));
                if !c.cwd.trim().is_empty() && seen_cwds.insert(key.clone()) {
                    out_cwds.push((key, c.config.clone(), c.cwd.clone()));
                }
            }
            (out_cwds, out_insts)
        };
        let mut identities = self.quota_identities.lock().await.clone();
        for (inst_id, cfg) in &visible_inst_cfgs {
            if !identities.contains_key(inst_id) {
                let acc = self.quota_identity(cfg).await;
                identities.insert(inst_id.clone(), acc);
            }
        }
        let catalog_versions = self
            .catalog_store
            .collect_non_stale_map(|cat| {
                cat.agent_info["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
            })
            .await;
        let mut instance_goal_support: HashMap<String, bool> = self
            .instance_command_catalogs
            .lock()
            .await
            .iter()
            .filter(|(inst, cmds)| {
                if !cmds.has_usable_snapshot()
                    || !cmds.matches_epoch(self.current_command_epoch(inst))
                {
                    return false;
                }
                match identities.get(*inst) {
                    Some(identity) => {
                        if identity.signed_out
                            || !cmds.matches_account(Self::hash_account_scope(&identity.scope))
                        {
                            return false;
                        }
                    }
                    None if cmds.account_scope_hash.is_some() => return false,
                    None => {}
                }
                let expected_ver = catalog_versions.get(*inst).and_then(Option::as_deref);
                cmds.matches_version(expected_ver)
            })
            .filter_map(|(inst, cmds)| cmds.supports_native_goal.map(|val| (inst.clone(), val)))
            .collect();
        let command_goal_support: HashMap<(String, String), bool> = {
            let catalogs = self.command_catalogs.lock().await;
            let meta = self.command_catalog_meta.lock().await;
            catalogs
                .iter()
                .filter(|(key, cmds)| {
                    if cmds.at.elapsed() >= CATALOG_TTL {
                        return false;
                    }
                    let entry_meta = meta.get(*key);
                    let scope_hash = match identities.get(&key.0) {
                        Some(identity) => {
                            if identity.signed_out {
                                return false;
                            }
                            Some(Self::hash_account_scope(&identity.scope))
                        }
                        None if entry_meta.is_some_and(|m| m.account_scope_hash.is_some()) => {
                            return false;
                        }
                        None => None,
                    };
                    let expected_ver = catalog_versions.get(&key.0).and_then(Option::as_deref);
                    self.is_workspace_command_entry_trusted(
                        &key.0,
                        cmds,
                        entry_meta,
                        expected_ver,
                        scope_hash,
                        instance_goal_support.contains_key(&key.0),
                    )
                })
                .filter_map(|(key, cmds)| cmds.supports_native_goal.map(|val| (key.clone(), val)))
                .collect()
        };
        for (inst_id, cfg) in visible_inst_cfgs {
            if instance_goal_support.contains_key(&inst_id) {
                continue;
            }
            let Some(account) = identities.get(&inst_id) else {
                continue;
            };
            if account.signed_out {
                continue;
            }
            let scope_hash = Self::hash_account_scope(&account.scope);
            let expected_ver_val = catalog_versions
                .get(&inst_id)
                .and_then(Option::as_deref)
                .map(|v| json!(v));
            let _ = &cfg;
            if let Some(restored) = self
                .restore_instance_commands_from_disk(
                    &inst_id,
                    expected_ver_val.as_ref(),
                    Some(scope_hash),
                )
                .await
                && let Some(supported) = restored.supports_native_goal
            {
                instance_goal_support.insert(inst_id, supported);
            }
        }
        let mut workspace_goal_overrides: HashMap<(String, String), bool> = HashMap::new();
        for (key, cfg, cwd_val) in unique_goal_check_cwds {
            let overridden = self.workspace_has_custom_goal_skill(&cfg, &cwd_val).await;
            workspace_goal_overrides.insert(key, overridden);
        }
        let signed_out_instances: HashSet<String> = identities
            .iter()
            .filter_map(|(inst, acc)| acc.signed_out.then(|| inst.clone()))
            .collect();
        SidebarGoalSupportMaps {
            command_goal_support,
            instance_goal_support,
            workspace_goal_overrides,
            signed_out_instances,
        }
    }
}

impl Antigravity {
    /// 记录实例配置解析或只读发现失败并写入 60s 退避冷却，避免侧栏热路径在实例不可用时反复触发环境探测。
    pub(crate) async fn record_discovery_error(&self, instance_id: &str, message: String) {
        self.discoveries.lock().await.insert(
            instance_id.to_owned(),
            DiscoveryState {
                next_allowed_at: Instant::now() + DISCOVERY_FAILURE_COOLDOWN,
                last_error: Some(message),
            },
        );
    }

    /// 目标 WSL 当前处于 `Stopped` 状态时静默推迟下一次运行态复查，不写入错误提示也不唤醒发行版。
    async fn defer_stopped_wsl_discovery(&self, instance_id: &str) {
        self.discoveries.lock().await.insert(
            instance_id.to_owned(),
            DiscoveryState {
                next_allowed_at: Instant::now() + WSL_STOPPED_DISCOVERY_RECHECK_TTL,
                last_error: None,
            },
        );
    }

    /// 纯只读扫描指定本机或 WSL Antigravity 实例的已落盘会话索引（`conversation_summaries.db`），
    /// 绝不启动 `agy acp`、不拉起 MCP、不触碰凭据或上游网络。
    pub(super) async fn read_only_discover_sessions(
        &self,
        config: &EnvConfig,
    ) -> anyhow::Result<local_store::DiscoveryOutcome> {
        if config.is_local() {
            let Some(root) = self.resolve_gemini_root(config).await else {
                return Ok(local_store::DiscoveryOutcome::default());
            };
            tokio::task::spawn_blocking(move || local_store::discover_local_sessions(&root))
                .await
                .context("Antigravity 本地只读发现任务异常退出")?
        } else {
            local_store::discover_wsl_sessions(&config.distribution, &config.user).await
        }
    }

    /// 测试辅助入口：直接执行一次纯只读发现。
    #[cfg(test)]
    pub(crate) async fn discover_in(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let _inflight = self.try_acquire_discovery_inflight(&config.instance_id());
        self.discover_in_core(config, sidebar).await.map(|_| ())
    }

    /// 执行纯只读会话发现并在检测到新增或元数据变化时广播 `remote/sidebarChanged`，供启动预热与侧栏后台刷新使用。
    pub(crate) async fn discover_in_and_notify(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<bool> {
        let changed = self.discover_in_core(config, sidebar).await?;
        if changed && self.is_accepting() {
            self.publish(json!({ "method": "remote/sidebarChanged" }));
        }
        Ok(changed)
    }

    pub(super) async fn discover_in_core(
        self: &Arc<Self>,
        config: &EnvConfig,
        sidebar: &Value,
    ) -> anyhow::Result<bool> {
        crate::instances::validate_instance_env_config(config)?;
        if !self.is_accepting() {
            return Ok(false);
        }
        let inst_id = config.instance_id();
        {
            let now = Instant::now();
            let cache = self.discoveries.lock().await;
            if cache
                .get(&inst_id)
                .is_some_and(|state| now < state.next_allowed_at)
            {
                return Ok(false);
            }
        }
        let gate = self.lock(&format!("discover:{inst_id}")).await;
        let _guard = gate.lock().await;
        if !self.is_accepting() {
            return Ok(false);
        }
        {
            let now = Instant::now();
            let cache = self.discoveries.lock().await;
            if cache
                .get(&inst_id)
                .is_some_and(|state| now < state.next_allowed_at)
            {
                return Ok(false);
            }
        }
        let started = Instant::now();
        // 用户要求（2026-12-09）：已停止的 WSL 发行版内不可能有外部 CLI 写入新会话，
        // 被动发现前必须检查共享运行态缓存；未运行时静默跳过并保留已有会话，绝不冷启 VHDX。
        if !config.is_local() && !self.is_wsl_running(&config.distribution).await {
            self.defer_stopped_wsl_discovery(&inst_id).await;
            return Ok(false);
        }
        let outcome = match self.read_only_discover_sessions(config).await {
            Ok(outcome) => outcome,
            Err(err) if crate::wsl_worker::is_cold_passive_skipped_anyhow(&err) => {
                // OPT-046（N-01）：发行版前台空闲满 60s 后 Sidecar 归零冷态，后台周期发现经 PassivePiggyback
                // 静默跳过，绝不写入 DiscoveryState.last_error 或触发 60s 失败退避。
                return Ok(false);
            }
            Err(err) => {
                self.record_discovery_error(&inst_id, err.to_string()).await;
                return Err(err);
            }
        };
        // 所有产品目录都读取失败、没有任何会话可用时，与单目录失败一致：整次失败并进入退避冷却。
        if outcome.sessions.is_empty() && !outcome.errors.is_empty() {
            let message = outcome.errors.join("；");
            self.record_discovery_error(&inst_id, message.clone()).await;
            return Err(anyhow::anyhow!(message));
        }
        // 用户要求（AGY-002）：单个产品目录（CLI / 桌面 App / IDE）读取失败时，其余目录的会话照常导入，
        // 失败原因不能被吞掉：写入发现错误状态（侧栏可见）并记诊断日志；错误文本变化时才记日志，避免固定失败反复刷屏。
        let partial_error = (!outcome.errors.is_empty()).then(|| {
            format!(
                "部分产品目录读取失败，其余会话已正常更新：{}",
                outcome.errors.join("；")
            )
        });
        let sessions = outcome.sessions;
        // I/O 完成后以非阻塞 try_read 参与 lifecycle_gate 并复核 is_accepting：
        // 绝不阻塞在等待写锁的 release() 上（无死锁风险），同时彻底阻止关停后继续落盘或广播。
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return Ok(false);
        };
        if !self.is_accepting() {
            return Ok(false);
        }
        let session_count = sessions.len();
        // 先在 `saved` 锁外快照子智能体发现缓存，保持锁序单向无嵌套。
        let cached_subagents: Vec<(String, Vec<String>)> = {
            let cache = self.subagent_discovery_cache.lock().await;
            cache
                .iter()
                .map(|(parent_id, entry)| {
                    let ids = entry
                        .discovery
                        .resolved
                        .iter()
                        .map(|sub| sub.native_id().to_owned())
                        .collect();
                    (parent_id.clone(), ids)
                })
                .collect()
        };
        let mut saved = self.saved.lock().await;
        // 用户要求（2026-12-23）：只拦截新扫描的非主会话（子代理、run_workflow 工作会话、/swarm worker、无头调用等），
        // 不用清理已经进入 SavedStore 的既有会话。此处仅对尚未在同实例绑定任何会话记录的全新 native_id 核对内存已知子代理集，
        // 绝不删除、隐藏或改动已入库会话，且仅扫描驻留内存轮次（零冷历史读盘）。
        let known_subagent_ids =
            Self::collect_resident_known_subagent_native_ids(&saved, &inst_id, &cached_subagents);
        let default_perm = crate::instance_settings::antigravity_default_permission_mode(
            &self.directory,
            &inst_id,
        )
        .ok();
        let mut changed = false;
        for entry in sessions {
            let Some(native_id) = entry["sessionId"]
                .as_str()
                .filter(|s| local_store::valid_native_id(s))
            else {
                continue;
            };
            if self.deletions.deleted(&inst_id, native_id) {
                continue;
            }
            if !Self::has_existing_binding_in_instance(&saved, &inst_id, native_id)
                && known_subagent_ids.contains(native_id)
            {
                continue;
            }
            changed |= Self::merge_discovered_session_with_default_permission(
                &mut saved,
                config,
                &entry,
                sidebar,
                default_perm.as_deref(),
            );
        }
        if changed && let Err(err) = self.persist_locked(&mut saved, None).await {
            drop(saved);
            self.record_discovery_error(&inst_id, err.to_string()).await;
            return Err(err);
        }
        drop(saved);
        let ttl = if config.is_local() {
            DISCOVERY_TTL
        } else {
            WSL_DISCOVERY_TTL
        };
        let previous_error = self
            .discoveries
            .lock()
            .await
            .insert(
                inst_id.clone(),
                DiscoveryState {
                    next_allowed_at: Instant::now() + ttl,
                    last_error: partial_error.clone(),
                },
            )
            .and_then(|state| state.last_error);
        if let Some(message) = partial_error
            && previous_error.as_deref() != Some(message.as_str())
        {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.discovery_partial_failure",
                json!({"instanceId": inst_id, "message": message}),
            );
        }
        if changed {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.discovery",
                json!({
                    "instanceId": inst_id,
                    "source": "local_readonly_db",
                    "sessionCount": session_count,
                    "changed": changed,
                    "elapsedMs": started.elapsed().as_millis() as u64,
                }),
            );
        }
        Ok(changed)
    }

    /// 检查目标 `native_id` 是否已在本实例的 `SavedStore` 中拥有绑定记录（含活跃、空闲、侧边及已删墓碑或历史换绑旧 ID）。
    pub(super) fn has_existing_binding_in_instance(
        saved: &SavedStore,
        instance_id: &str,
        native_id: &str,
    ) -> bool {
        saved.conversations.values().any(|c| {
            c.config.instance_id() == instance_id
                && (c.native_id == native_id
                    || c.superseded_native_ids.iter().any(|old| old == native_id))
        })
    }

    /// 收集同实例内存驻留态已知的全部子智能体 `native_id`（来自 `subagent_discovery_cache` 与已驻留内存的父会话轮次 `_agySubagentNativeId`），
    /// 绝不触发未加载冷会话的 SQLite / JSON 历史读盘。
    fn collect_resident_known_subagent_native_ids(
        saved: &SavedStore,
        instance_id: &str,
        cached_subagents: &[(String, Vec<String>)],
    ) -> HashSet<String> {
        let mut known = HashSet::new();
        for (parent_id, child_ids) in cached_subagents {
            if saved
                .conversations
                .get(parent_id)
                .is_some_and(|c| c.config.instance_id() == instance_id)
            {
                for cid in child_ids {
                    if local_store::valid_native_id(cid) {
                        known.insert(cid.clone());
                    }
                }
            }
        }
        for conv in saved.conversations.values() {
            if conv.deleted || conv.config.instance_id() != instance_id {
                continue;
            }
            // 使用 `loaded_arc()` 同时覆盖 `staged` 与刚结束轮次提交至 `TurnSlot` 的驻留内存会话，
            // 且不触碰 `OnceLock` 局部 `view_pin`、不触发已驱逐冷会话的磁盘加载。
            let Some(turns) = conv.turns.loaded_arc() else {
                continue;
            };
            for turn in turns.iter() {
                for item_ref in crate::item_ref::TurnRef::new(turn.as_ref()).items() {
                    if let Some(sub_id) = item_ref
                        .agy_subagent_native_id()
                        .map(str::trim)
                        .filter(|s| local_store::valid_native_id(s))
                    {
                        known.insert(sub_id.to_owned());
                    }
                }
            }
        }
        known
    }

    #[cfg(test)]
    pub(super) fn merge_discovered_session(
        saved: &mut SavedStore,
        config: &EnvConfig,
        entry: &Value,
        sidebar: &Value,
    ) -> bool {
        Self::merge_discovered_session_with_default_permission(saved, config, entry, sidebar, None)
    }

    pub(super) fn merge_discovered_session_with_default_permission(
        saved: &mut SavedStore,
        config: &EnvConfig,
        entry: &Value,
        sidebar: &Value,
        default_permission_mode: Option<&str>,
    ) -> bool {
        let Some(native_id) = entry["sessionId"].as_str().filter(|s| !s.is_empty()) else {
            return false;
        };
        let instance_id = config.instance_id();
        // 单轮 `/rewind` 清空后新建原生会话接续时，旧原生 ID 已记入 superseded_native_ids，禁止历史发现重复导入。
        if saved.conversations.values().any(|c| {
            c.config.instance_id() == instance_id
                && c.superseded_native_ids.iter().any(|old| old == native_id)
        }) {
            return false;
        }
        // 用户要求历史编辑后仍只有原 Elves 会话：内部 ID 保持不变，发现时须按同一实例的原生 ID 复用。
        // 已移出的记录仍阻止重复导入；其他实例中恰好同名的原生 ID 不能接替本实例的会话。
        let id = saved
            .conversations
            .values()
            .filter(|c| c.native_id == native_id && c.config.instance_id() == instance_id)
            .min_by_key(|c| c.deleted)
            .map(|c| c.id.clone())
            .unwrap_or_else(|| format!("antigravity-{native_id}"));
        let raw_cwd = entry["cwd"].as_str().unwrap_or("");
        let normalized_cwd = projection::normalize_acp_cwd(raw_cwd, !config.is_local());
        let display_cwd = if !config.is_local() && normalized_cwd.starts_with('/') {
            crate::preferences::wsl_path(&config.distribution, &normalized_cwd)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| normalized_cwd.clone())
        } else {
            normalized_cwd.clone()
        };
        let native_updated_at = entry["updatedAt"]
            .as_str()
            .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
            .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok());
        let updated_at = native_updated_at.unwrap_or_else(now_ms);
        let project_id = Self::resolve_project_id_for_cwd(sidebar, &display_cwd);

        if let Some(existing) = saved.conversations.get_mut(&id) {
            // 旧原生 ID 对应的内部 ID 可能已被编辑后的会话继续使用，旧条目不能再更新它的元数据；
            // 已关闭、已退订或已清盘的临时侧边墓碑同样保持静止，防止被后台发现复活或刷新时间戳。
            if existing.deleted
                || existing
                    .side
                    .as_ref()
                    .is_some_and(|s| s.is_readonly() || s.native_cleaned)
                || existing.native_id != native_id
                || existing.config.instance_id() != instance_id
            {
                return false;
            }
            let mut changed = false;
            let current_project_matches_canonical = !existing.project_id.is_null()
                && sidebar["projects"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|p| p["id"] == existing.project_id);
            if !project_id.is_null()
                && (existing.project_id.is_null()
                    || (!current_project_matches_canonical && existing.project_id != project_id))
            {
                existing.project_id = project_id;
                changed = true;
            }
            // 用户要求 Elves 会话经外部命令行继续执行后同步更新：原生列表返回明确更晚的时间戳时，
            // 空闲托管会话同样推进 `updated_at`（缺失原生时间时不借 `now_ms` 伪造排序跳动）。
            if let Some(native_at) = native_updated_at
                && (existing.discovered || !existing.active())
                && native_at > existing.updated_at
            {
                existing.updated_at = native_at;
                changed = true;
            }
            return changed;
        }
        let title = entry["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Antigravity 会话")
            .to_owned();
        let linux_cwd = if config.is_local() {
            String::new()
        } else {
            normalized_cwd
        };
        saved.conversations.insert(
            id.clone(),
            Conversation {
                backend: antigravity_backend(),
                id,
                native_id: native_id.to_owned(),
                project_id,
                cwd: display_cwd,
                linux_cwd,
                config: config.clone(),
                title,
                model: String::new(),
                effort: String::new(),
                // 首次发现外部 CLI 创建的原生会话时优先采纳该实例配置的默认权限模式（与 insert_recovered 对齐），未配置时回退 default。
                permission_mode: Some(
                    default_permission_mode
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("default")
                        .to_owned(),
                ),
                permission_revision: 0,
                available_modes: vec![
                    "default".into(),
                    "accept-edits".into(),
                    "auto".into(),
                    "bypassPermissions".into(),
                ],
                created_at: updated_at,
                updated_at,
                pinned: false,
                unread: false,
                deleted: false,
                discovered: true,
                history_loaded: false,
                local_transcript_mtime_ms: 0,
                local_transcript_len: 0,
                local_projection_version: 0,
                observed_checkpoint_step: None,
                observed_usage_step: None,
                context_updated_at_ms: 0,
                edit_history_head: "agy-head-0".into(),
                token_usage: Value::Null,
                goal: Value::Null,
                supports_native_goal: None,
                supports_native_fork: None,
                supports_native_fork_history: None,
                supports_native_side: None,
                forked_from: None,
                side: None,
                remote_queue: AntigravityQueue::default(),
                active_turn_id: None,
                passive_wakeup: PassiveWakeupState::default(),
                compaction: json!({ "state": "idle" }),
                compaction_model_restore: None,
                superseded_native_ids: Vec::new(),
                rewound_transcript_len: None,
                last_turn_outcome: encode_cached_outcome(Value::Null),
                confirmed_input_steps: BTreeMap::new(),
                pending_steering_records: BTreeMap::new(),
                last_stream_checkpoint_at_ms: 0,
                stream_checkpoint_agent_bytes: 0,
                turns: SharedTurns::default(),
            },
        );
        true
    }

    /// 供 `clearRecentPriority` 使用的纯内存轻量投影：仅读取命中 `requested` 的主会话及其未关闭侧边状态，
    /// 不触发 WSL `wsl.exe python3` 占用探测、本机 `.db` 句柄扫描/Restart Manager 或配置读盘，
    /// 因为 `recent_priority::clearable` 仅依赖空闲/已读/异常/等待及 `sideThreadAttention`，不读取 `externalWriter`。
    pub(crate) async fn priority_clear_rows(
        &self,
        enabled: Option<&[String]>,
        requested: &HashSet<&str>,
    ) -> Vec<Value> {
        if !requested.iter().any(|id| Self::owns_id(id)) {
            return Vec::new();
        }
        let waiting = {
            let guard = self.requests.lock().await;
            crate::service_history::collect_waiting_request_method_summaries(
                &guard,
                |_| true,
                |pending| &pending.view()["method"],
            )
        };
        let saved = self.saved.read_snapshot();
        let mut side_entries: Vec<(&Conversation, &SideConversationState)> = Vec::new();
        let mut rows: Vec<Value> = Vec::new();
        for c in saved.conversations.values().filter(|c| {
            crate::session_deletion::is_visible_conversation(
                &self.deletions,
                c.deleted,
                &c.config.instance_id(),
                &c.native_id,
                enabled,
            )
        }) {
            if let Some(side) = c.side.as_ref() {
                if !side.closed && requested.contains(side.parent_id.as_str()) {
                    side_entries.push((c, side));
                }
                continue;
            }
            if !requested.contains(c.id.as_str()) {
                continue;
            }
            let mut view = c.view_with_capabilities(
                waiting.contains_key(&c.id),
                &self.epoch,
                None,
                None,
                None,
                None,
                None,
            );
            crate::service_history::apply_waiting_requests(
                &mut view,
                waiting.get(&c.id).cloned().unwrap_or_default(),
            );
            rows.push(view);
        }
        if !rows.is_empty() && !side_entries.is_empty() {
            let mut scratch = json!({});
            let attention_by_parent =
                Self::aggregate_sidebar_sides(&mut scratch, &side_entries, &waiting);
            for row in &mut rows {
                if let Some(id) = row["id"].as_str()
                    && let Some(attention) = attention_by_parent.get(id)
                {
                    row["sideThreadAttention"] = attention.clone();
                }
            }
        }
        rows
    }

    pub(crate) async fn merge_sidebar_instances(
        &self,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
    ) {
        self.merge_sidebar_instances_with_options(sidebar, enabled, true)
            .await;
    }

    /// 供托盘后台未读角标轮询使用的纯内存侧栏投影：保留完整的未读、优先事项与侧边关注聚合，
    /// 跳过本机 `.db` 句柄/Restart Manager 扫描与 WSL `wsl.exe python3` 外部占用探测。
    pub(crate) async fn merge_sidebar_instances_lightweight(
        &self,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
    ) {
        self.merge_sidebar_instances_with_options(sidebar, enabled, false)
            .await;
    }

    async fn merge_sidebar_instances_with_options(
        &self,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
        include_occupancy: bool,
    ) {
        let live: HashMap<String, Arc<ActiveRuntime>> = self
            .runtimes
            .lock()
            .await
            .iter()
            .filter(|(_, rt)| rt.client.is_live())
            .map(|(id, rt)| (id.clone(), rt.clone()))
            .collect();
        let configured_windows =
            crate::instance_settings::antigravity_context_window_map(&self.directory)
                .unwrap_or_default();
        // 复验 RF-2 / 第 3 轮 MUST-2：`merge_sidebar_instances_lightweight`（`include_occupancy == false`）供托盘未读角标轮询使用，
        // 必须保持纯内存零磁盘/零 WSL Plan9 I/O；仅无阻塞读取内存已知 `signed_out` 集合防止托盘轻投影泄露已登出能力。
        let SidebarGoalSupportMaps {
            command_goal_support,
            instance_goal_support,
            workspace_goal_overrides,
            signed_out_instances,
        } = if include_occupancy {
            self.collect_sidebar_goal_support_maps(enabled).await
        } else {
            let signed_out_instances = self
                .quota_identities
                .try_lock()
                .map(|map| {
                    map.iter()
                        .filter_map(|(inst, acc)| acc.signed_out.then(|| inst.clone()))
                        .collect()
                })
                .unwrap_or_default();
            SidebarGoalSupportMaps {
                signed_out_instances,
                ..SidebarGoalSupportMaps::default()
            }
        };
        let instance_fork_support: HashMap<String, bool> = {
            let mut map = self
                .catalog_store
                .collect_fresh_map(|cat| cat.supports_session_fork)
                .await;
            for (inst, supported) in self.fork_support.lock().await.iter() {
                map.entry(inst.clone()).or_insert(*supported);
            }
            map
        };
        let instance_fork_history_support: HashMap<String, bool> = {
            let mut map = self
                .catalog_store
                .collect_fresh_map(|cat| cat.supports_fork_history())
                .await;
            for (inst, supported) in self.fork_history_support.lock().await.iter() {
                map.entry(inst.clone()).or_insert(*supported);
            }
            map
        };
        let instance_side_support: HashMap<String, bool> = {
            let mut map = self
                .catalog_store
                .collect_fresh_map(|cat| cat.supports_side_threads)
                .await;
            for (inst, supported) in self.side_support.lock().await.iter() {
                map.entry(inst.clone()).or_insert(*supported);
            }
            map
        };
        // 先完成无锁/读盘准备，再紧凑读取 requests 与 saved 缩小两者状态竞态窗口。
        let waiting = {
            let guard = self.requests.lock().await;
            crate::service_history::collect_waiting_request_method_summaries(
                &guard,
                |_| true,
                |pending| &pending.view()["method"],
            )
        };
        let saved = self.saved.read_snapshot();
        let mut instances = BTreeMap::<String, (EnvConfig, Vec<String>)>::new();
        let mut self_owned_before: HashSet<String> = HashSet::new();
        let mut side_entries: Vec<(&Conversation, &SideConversationState)> = Vec::new();
        let mut rows: Vec<Value> = Vec::new();
        for c in saved.conversations.values().filter(|c| {
            crate::session_deletion::is_visible_conversation(
                &self.deletions,
                c.deleted,
                &c.config.instance_id(),
                &c.native_id,
                enabled,
            )
        }) {
            // 侧边会话不进入普通主列表（最近/置顶/项目），统一聚合到所属主会话的 sideThreadAttention
            // 及顶层 sideThreadIds / sideThreadParents / unreadSideThreads。
            if let Some(side) = c.side.as_ref() {
                if !side.closed {
                    side_entries.push((c, side));
                }
                continue;
            }
            let inst_id = c.config.instance_id();
            let matched_live_rt = live
                .get(&c.id)
                .filter(|rt| rt.native_session_id == c.native_id);
            let self_owned_now = matched_live_rt.is_some()
                || self
                    .owned_sessions
                    .check(Some(&c.id), &inst_id, &c.native_id)
                    == OwnedSessionCheck::OwnedByExempt;
            if self_owned_now {
                self_owned_before.insert(c.id.clone());
            } else if local_store::valid_native_id(&c.native_id) {
                instances
                    .entry(inst_id.clone())
                    .or_insert_with(|| (c.config.clone(), Vec::new()))
                    .1
                    .push(c.native_id.clone());
            }
            let cmd_key = (
                inst_id.clone(),
                Self::command_catalog_cwd_key(&c.config, &c.cwd),
            );
            let has_live_rt = matched_live_rt.is_some();
            let has_goal_override = workspace_goal_overrides
                .get(&cmd_key)
                .copied()
                .unwrap_or(false);
            let resolved_goal_support = if has_goal_override {
                Some(false)
            } else {
                command_goal_support
                    .get(&cmd_key)
                    .copied()
                    .or_else(|| instance_goal_support.get(&inst_id).copied())
            };
            let mut view = c.view_with_capabilities(
                waiting.contains_key(&c.id),
                &self.epoch,
                configured_windows.get(&inst_id).copied(),
                resolved_goal_support,
                instance_fork_support.get(&inst_id).copied(),
                instance_fork_history_support.get(&inst_id).copied(),
                instance_side_support.get(&inst_id).copied(),
            );
            // OPT-061（第 3 轮 MUST-2）：统一经单源目标能力裁决，确保实时目录 `Some(false)`、工作区自定义 `goal` 技能
            // 以及已登出态一律压过会话历史落盘的 `c.supports_native_goal = Some(true)`，彻底消除侧栏同屏撕裂与登出泄露。
            Self::apply_resolved_goal_capability_to_view(
                &mut view,
                c.supports_native_goal,
                resolved_goal_support,
                signed_out_instances.contains(&inst_id),
                c.side_ephemeral() == Some(true),
            );
            let (native_settings, _, _) = build_antigravity_native_permission_settings(
                c.permission_mode.as_deref(),
                matched_live_rt.map(Arc::as_ref),
            );
            view["nativeSettings"] = native_settings;
            view["backgroundTaskItems"] =
                json!(self.cached_live_background_task_items(c, has_live_rt, now_ms(),));
            crate::service_history::apply_waiting_requests(
                &mut view,
                waiting.get(&c.id).cloned().unwrap_or_default(),
            );
            rows.push(view);
        }
        let attention_by_parent = Self::aggregate_sidebar_sides(sidebar, &side_entries, &waiting);
        drop(saved);
        for row in &mut rows {
            if let Some(id) = row["id"].as_str()
                && let Some(attention) = attention_by_parent.get(id)
            {
                row["sideThreadAttention"] = attention.clone();
            }
        }
        // 用户要求已确认的外部占用在列表显示锁；Elves 自己的 ACP（含启动中、关闭中与后台同步）不算占用，
        // 多实例并发探测（本机与 WSL 互不串行阻塞），WSL 实例使用受 `read_occupancy_cache_epoch` 保护的短 TTL 缓存与后台 SWR 刷新。
        // 托盘未读角标等轻量读取（include_occupancy=false）跳过全部磁盘/句柄/WSL 占用探测。
        let mut ownership: HashMap<(String, String), Option<(&'static str, Option<i32>)>> =
            HashMap::new();
        let mut live_after: HashMap<String, String> = HashMap::new();
        let mut lease_after: HashMap<String, OwnedSessionCheck> = HashMap::new();
        let mut live_owners_by_native: HashMap<(String, String), Vec<String>> = HashMap::new();
        let mut aba_recheck_override: HashMap<String, Value> = HashMap::new();
        if include_occupancy {
            let probe_epoch_before = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
            let probe_results = futures_util::future::join_all(instances.iter().map(
                |(instance, (config, ids))| async move {
                    let mut per_instance: Vec<(
                        (String, String),
                        Option<(&'static str, Option<i32>)>,
                    )> = Vec::new();
                    if config.is_local() {
                        per_instance.extend(
                            self.sidebar_local_occupancy_for_instance(
                                instance,
                                config,
                                ids,
                                probe_epoch_before,
                            )
                            .await,
                        );
                    } else {
                        let states = self
                            .sidebar_wsl_occupancy_for_instance(
                                instance,
                                config,
                                ids,
                                probe_epoch_before,
                            )
                            .await;
                        per_instance.extend(states.into_iter().map(|(id, hit)| {
                            ((instance.clone(), id), hit.map(|kind| (kind, None)))
                        }));
                    }
                    per_instance
                },
            ))
            .await;
            for per_instance in probe_results {
                ownership.extend(per_instance);
            }
            // 异步查盘/查 WSL 返回后，在持有 `self.runtimes` 锁的同一临界区内原子快照活跃连接与 `owned_sessions`，
            // 消除 `runtimes.insert` 与 `drop(_startup_lease)` 之间的非原子交接窗口，
            // 同时核对同实例其他会话是否持有同 native_id（对齐 check_self_managed_occupancy）。
            let saved_after = self.saved.read_snapshot();
            let probe_epoch_after = {
                let runtimes = self.runtimes.lock().await;
                live_after = runtimes
                    .iter()
                    .filter(|(_, rt)| rt.client.is_live())
                    .map(|(id, rt)| (id.clone(), rt.native_session_id.clone()))
                    .collect();
                lease_after = rows
                    .iter()
                    .filter_map(|row| {
                        let row_id = row["id"].as_str()?;
                        let inst_id = row["instanceId"].as_str().unwrap_or("");
                        let native_id = row["nativeId"].as_str().unwrap_or("");
                        Some((
                            row_id.to_owned(),
                            self.owned_sessions.check(Some(row_id), inst_id, native_id),
                        ))
                    })
                    .collect();
                self.read_occupancy_cache_epoch.load(Ordering::Acquire)
            };
            for (tid, sid) in &live_after {
                if let Some(conv) = saved_after.conversations.get(tid) {
                    live_owners_by_native
                        .entry((conv.config.instance_id(), sid.clone()))
                        .or_default()
                        .push(tid.clone());
                }
            }
            drop(saved_after);
            // 若批量探测期间发生过自托管租约切换（ABA 窗口，例如短暂 sync_discovered / fork_source / rewind），
            // 仅对本批即将判为外部占用的极少数行做一次实时复核，防止把已结束的自身短暂租约留成误报。
            if probe_epoch_after != probe_epoch_before {
                for row in &rows {
                    let row_id = row["id"].as_str().unwrap_or("");
                    let inst_id = row["instanceId"].as_str().unwrap_or("");
                    let native_id = row["nativeId"].as_str().unwrap_or("");
                    let lease_state = lease_after
                        .get(row_id)
                        .copied()
                        .unwrap_or(OwnedSessionCheck::Unowned);
                    let live_self = self_owned_before.contains(row_id)
                        || live_after.get(row_id).is_some_and(|sid| sid == native_id);
                    let held_by_other_runtime = live_owners_by_native
                        .get(&(inst_id.to_owned(), native_id.to_owned()))
                        .is_some_and(|owners| owners.iter().any(|tid| tid != row_id));
                    if !live_self
                        && lease_state == OwnedSessionCheck::Unowned
                        && !held_by_other_runtime
                        && matches!(
                            ownership.get(&(inst_id.to_owned(), native_id.to_owned())),
                            Some(Some(_))
                        )
                        && let Some((config, _)) = instances.get(inst_id)
                    {
                        let rechecked = self
                            .probe_external_occupancy(
                                Some(row_id),
                                config,
                                native_id,
                                true,
                                "sidebar",
                            )
                            .await;
                        let value = match rechecked {
                            ExternalOccupancy::Occupied => json!(true),
                            ExternalOccupancy::Free => json!(false),
                            ExternalOccupancy::Unknown => Value::Null,
                        };
                        aba_recheck_override.insert(row_id.to_owned(), value);
                    }
                }
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row["updatedAt"].as_u64().unwrap_or(0)));
        for mut row in rows {
            if include_occupancy {
                let row_id = row["id"].as_str().unwrap_or("");
                let inst_id = row["instanceId"].as_str().unwrap_or("");
                let native_id = row["nativeId"].as_str().unwrap_or("");
                let lease_state = lease_after
                    .get(row_id)
                    .copied()
                    .unwrap_or(OwnedSessionCheck::Unowned);
                let live_self = self_owned_before.contains(row_id)
                    || live_after.get(row_id).is_some_and(|sid| sid == native_id);
                let held_by_other_runtime = live_owners_by_native
                    .get(&(inst_id.to_owned(), native_id.to_owned()))
                    .is_some_and(|owners| owners.iter().any(|tid| tid != row_id));
                row["externalWriter"] =
                    if live_self || lease_state == OwnedSessionCheck::OwnedByExempt {
                        json!(false)
                    } else if held_by_other_runtime {
                        self.record_external_occupancy_hit(
                            "sidebar",
                            Some(row_id),
                            inst_id,
                            native_id,
                            "other_runtime",
                            None,
                        );
                        json!(true)
                    } else if lease_state == OwnedSessionCheck::OwnedByOther {
                        self.record_external_occupancy_hit(
                            "sidebar",
                            Some(row_id),
                            inst_id,
                            native_id,
                            "other_owned_lease",
                            None,
                        );
                        json!(true)
                    } else if let Some(overridden) = aba_recheck_override.get(row_id) {
                        overridden.clone()
                    } else {
                        match ownership.get(&(inst_id.to_owned(), native_id.to_owned())) {
                            Some(Some((hit_kind, os_error))) => {
                                self.record_external_occupancy_hit(
                                    "sidebar",
                                    Some(row_id),
                                    inst_id,
                                    native_id,
                                    hit_kind,
                                    *os_error,
                                );
                                json!(true)
                            }
                            Some(None) => json!(false),
                            None => Value::Null,
                        }
                    };
            } else {
                row["externalWriter"] = Value::Null;
            }
            // 对齐 Claude 侧栏项目映射：先把历史/启动期写入的 desktopProjectId / serverProjectId 等规范化为当前 project.id，
            // 若仍未命中当前任一项目再按 cwd 回退归组，防止项目视图漏挂。
            if let Some(project) = crate::instances::find_sidebar_project_by_id(
                sidebar,
                &row["projectId"],
                &[
                    "id",
                    "desktopProjectId",
                    "serverProjectId",
                    "harnessProjectId",
                ],
            ) {
                row["projectId"] = project["id"].clone();
            } else if let Some(cwd) = row["cwd"].as_str() {
                let matched = Self::resolve_project_id_for_cwd(sidebar, cwd);
                if !matched.is_null() {
                    row["projectId"] = matched;
                }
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
                threads.push(row);
            }
        }
    }

    /// 纯内存提取所有未删除且未关闭的 Antigravity 会话宿主机工作目录（含 WSL UNC 映射，零外部进程开销），
    /// 供无 Codex 环境下的跨项目只读文件边界核验使用。
    pub(crate) fn registered_conversation_roots(&self) -> Vec<std::path::PathBuf> {
        let saved = self.saved.read_snapshot();
        crate::preferences::collect_visible_conversation_roots(
            &self.deletions,
            saved.conversations.values().map(|c| {
                crate::preferences::ConversationRootEntry::new(
                    (
                        c.deleted,
                        c.side.as_ref().is_some_and(|side| side.closed),
                        c.config.is_local(),
                    ),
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
        let lookup = super::subagents::parse_id(id).map(|(p, _)| p);
        let key = lookup.as_deref().unwrap_or(id);
        let saved = self.saved.read_snapshot();
        let c = saved.conversations.get(key)?;
        crate::preferences::wsl_distribution_for_conversation(
            c.deleted,
            c.config.is_local(),
            &c.config.distribution,
        )
    }

    async fn sidebar_local_occupancy_for_instance(
        &self,
        instance: &str,
        config: &EnvConfig,
        raw_ids: &[String],
        probe_epoch_before: u64,
    ) -> Vec<((String, String), Option<(&'static str, Option<i32>)>)> {
        let Some(root) = self.resolve_gemini_root(config).await else {
            return Vec::new();
        };
        let mut ids = raw_ids.to_vec();
        ids.sort();
        let exempt_pids = self
            .acp_pool
            .local_pids_holding_idle_natives(instance, &ids);
        // 对齐 WSL 侧短 TTL 占用缓存：4 秒内同一 epoch/实例/免检集直接复用结果，
        // 避免热刷新侧栏高频独占打开全部会话 `.db` 与调用 Windows Restart Manager。
        const LOCAL_OCCUPANCY_TTL: Duration = Duration::from_secs(4);
        const LOCAL_OCCUPANCY_STALE_TTL: Duration = Duration::from_secs(120);
        type LocalOccupancyCacheKey = (u64, (String, Vec<String>, Vec<(String, Vec<u32>)>));
        type LocalOccupancyCacheMap = HashMap<
            LocalOccupancyCacheKey,
            (
                Instant,
                Vec<((String, String), Option<(&'static str, Option<i32>)>)>,
            ),
        >;
        static LOCAL_OCCUPANCY_CACHE: OnceLock<std::sync::Mutex<LocalOccupancyCacheMap>> =
            OnceLock::new();
        static LOCAL_OCCUPANCY_REFRESHING: OnceLock<std::sync::Mutex<HashSet<String>>> =
            OnceLock::new();
        let cache = LOCAL_OCCUPANCY_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
        let mut exempt_sorted: Vec<(String, Vec<u32>)> = exempt_pids
            .iter()
            .map(|(native_id, pids)| {
                let mut sorted_pids = pids.clone();
                sorted_pids.sort_unstable();
                (native_id.clone(), sorted_pids)
            })
            .collect();
        exempt_sorted.sort_by(|left, right| left.0.cmp(&right.0));
        let cache_key = (
            probe_epoch_before,
            (instance.to_owned(), ids.clone(), exempt_sorted),
        );
        // 仅在已挂载完整 HarnessController 的运行态启用进程级 SWR 缓存（独立单测无 controller，直接实时探测避免跨用例串扰）。
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            let (fresh_hit, stale_hit) = {
                let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
                if let Some((at, rows)) = guard.get(&cache_key) {
                    let age = at.elapsed();
                    if age < LOCAL_OCCUPANCY_TTL {
                        (Some(rows.clone()), None)
                    } else if age < LOCAL_OCCUPANCY_STALE_TTL {
                        (None, Some(rows.clone()))
                    } else {
                        (None, None)
                    }
                } else {
                    (None, None)
                }
            };
            if let Some(cached) = fresh_hit {
                return cached;
            }
            let prev_rows = stale_hit.unwrap_or_default();
            let refreshing =
                LOCAL_OCCUPANCY_REFRESHING.get_or_init(|| std::sync::Mutex::new(HashSet::new()));
            let should_spawn = refreshing
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(instance.to_owned());
            if should_spawn {
                let service = controller.engines.antigravity().clone();
                let inst_owned = instance.to_owned();
                let ids_owned = ids.clone();
                let prev_occupied: HashSet<String> = prev_rows
                    .iter()
                    .filter_map(|((_, nid), hit)| hit.is_some().then(|| nid.clone()))
                    .collect();
                tokio::spawn(async move {
                    struct LocalGuard(&'static std::sync::Mutex<HashSet<String>>, String);
                    impl Drop for LocalGuard {
                        fn drop(&mut self) {
                            self.0
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .remove(&self.1);
                        }
                    }
                    let _guard = LocalGuard(refreshing, inst_owned.clone());
                    let states = tokio::task::spawn_blocking(move || {
                        local_store::local_session_occupancy_detailed_with_exempt(
                            &root,
                            &ids_owned,
                            true,
                            &exempt_pids,
                        )
                    })
                    .await
                    .unwrap_or_default();
                    let next_occupied: HashSet<String> = states
                        .iter()
                        .filter_map(|(nid, hit)| hit.is_some().then(|| nid.clone()))
                        .collect();
                    let mapped: Vec<_> = states
                        .into_iter()
                        .map(|(id, hit)| {
                            (
                                (inst_owned.clone(), id),
                                hit.map(|h| (h.kind.as_str(), h.os_error)),
                            )
                        })
                        .collect();
                    let inserted = crate::cache::insert_epoch_ttl_cache(
                        cache,
                        true,
                        &service.read_occupancy_cache_epoch,
                        LOCAL_OCCUPANCY_STALE_TTL,
                        16,
                        cache_key,
                        mapped,
                    );
                    if inserted && next_occupied != prev_occupied {
                        service.publish(json!({
                            "method": "remote/sidebarChanged"
                        }));
                    }
                });
            }
            return prev_rows;
        }
        let states = tokio::task::spawn_blocking(move || {
            local_store::local_session_occupancy_detailed_with_exempt(
                &root,
                &ids,
                true,
                &exempt_pids,
            )
        })
        .await
        .unwrap_or_default();
        states
            .into_iter()
            .map(|(id, hit)| {
                (
                    (instance.to_owned(), id),
                    hit.map(|h| (h.kind.as_str(), h.os_error)),
                )
            })
            .collect()
    }

    pub(super) fn command_catalog_cwd_key(config: &EnvConfig, cwd: &str) -> String {
        if !cwd.trim().is_empty() {
            return elves_core::normalize_path_key(cwd);
        }
        if config.is_local() {
            let home = directories::BaseDirs::new()
                .map(|d| d.home_dir().to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into());
            elves_core::normalize_path_key(&home)
        } else {
            "~".into()
        }
    }

    /// 通过 ACP 探测实例模型目录、思考深度、权限模式、按工作区 `cwd` 隔离的原生斜杠命令及官方订阅等级（`_meta.antigravity.tier`）。
    pub(super) async fn probe_catalog(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<(CachedCatalog, CachedCommands)> {
        self.probe_catalog_with_options(config, cwd, force, true)
            .await
    }

    /// 生成不可逆 64 位 FNV-1a 账号范围指纹（仅用于同实例换号隔离，绝不落盘明文邮箱）。
    pub(super) fn hash_account_scope(scope: &str) -> u64 {
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for &b in scope.as_bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }

    /// OPT-061（MUST-2 / 复验 #2）：单一真源检查目标工作区 `cwd` 是否存在有效自定义 `goal` 技能，
    /// 1:1 对齐 `local_store/extensions.rs` 规则：扫描 `.gemini/skills`、`.agents/skills` 与 `.agent/skills`
    /// （支持软链/Junction 目录、直接 `SKILL.md` / `stable/SKILL.md` / 最高 SemVer `<ver>/SKILL.md` 及 YAML frontmatter `name: goal`），
    /// 并读取 `~/.gemini/config/skills.json` 与 `.agents/skills.json` 顶层 `exclude` 清单防误杀。
    pub(super) fn workspace_has_custom_goal_skill_sync(
        config: &EnvConfig,
        cwd: &str,
        gemini_root: Option<&Path>,
    ) -> bool {
        let trimmed = cwd.trim();
        if trimmed.is_empty() {
            return false;
        }
        let host_dir = if config.is_local() {
            PathBuf::from(trimmed)
        } else {
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with(r"\\wsl.localhost\") || lower.starts_with(r"\\wsl$\") {
                PathBuf::from(trimmed)
            } else if trimmed.starts_with('/') {
                match crate::preferences::wsl_path(&config.distribution, trimmed) {
                    Ok(path) => path,
                    Err(_) => return false,
                }
            } else {
                PathBuf::from(trimmed)
            }
        };
        local_store::workspace_has_custom_goal_skill(&host_dir, gemini_root)
    }

    async fn workspace_has_custom_goal_skill(&self, config: &EnvConfig, cwd: &str) -> bool {
        let trimmed = cwd.trim();
        if trimmed.is_empty() {
            return false;
        }
        if !config.is_local() && !self.is_wsl_running(&config.distribution).await {
            return false;
        }
        let cache_key = (
            config.instance_id(),
            Self::command_catalog_cwd_key(config, trimmed),
        );
        let stale_cached = {
            let guard = self
                .workspace_goal_override_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(&(at, val)) = guard.get(&cache_key) {
                if at.elapsed() < WORKSPACE_GOAL_OVERRIDE_CACHE_TTL {
                    return val;
                }
                Some(val)
            } else {
                None
            }
        };
        let gemini_root = self.resolve_gemini_root(config).await;
        let cfg = config.clone();
        let cwd_owned = trimmed.to_owned();
        if config.is_local() {
            let val = tokio::task::spawn_blocking(move || {
                Self::workspace_has_custom_goal_skill_sync(&cfg, &cwd_owned, gemini_root.as_deref())
            })
            .await
            .unwrap_or(false);
            self.workspace_goal_override_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(cache_key, (Instant::now(), val));
            return val;
        }
        // OPT-061（复验 RF-3）：Running WSL 下对 Plan9 工作区技能扫描施加 120ms 软等待，
        // 避免慢 WSL 击穿 `detail_authorized` 首屏软预算；超时先返旧缓存/false 并在后台完成后静默校正。
        let fallback_val = stale_cached.unwrap_or(false);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let weak = self.weak.clone();
        let cache_key_bg = cache_key.clone();
        tokio::spawn(async move {
            let val = tokio::task::spawn_blocking(move || {
                Self::workspace_has_custom_goal_skill_sync(&cfg, &cwd_owned, gemini_root.as_deref())
            })
            .await
            .unwrap_or(false);
            if let Some(svc) = weak.upgrade() {
                svc.workspace_goal_override_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(cache_key_bg, (Instant::now(), val));
                if tx.send(val).is_err() && val != fallback_val {
                    svc.publish(json!({
                        "method": "remote/sidebarChanged"
                    }));
                }
            } else {
                let _ = tx.send(val);
            }
        });
        match tokio::time::timeout(WSL_GOAL_OVERRIDE_SOFT_BUDGET, rx).await {
            Ok(Ok(val)) => val,
            _ => fallback_val,
        }
    }

    /// OPT-061（H-4 / MUST-2 / 复验 #2）：将磁盘持久化记录中的实例级内置命令快照还原为内存 `InstanceCachedCommands`。
    /// - 显式标脏记录（`record.stale == true`，如登出或 CLI 升级软失效）绝不允许复活旧命令；
    /// - 严格按“且”要求 `commands` 非空且 `supports_native_goal.is_some()`；
    /// - 按独立命令采集时间戳 `commands_remaining_fresh` 精确继承剩余新鲜期，杜绝仅更新模型时洗白过期命令。
    fn persisted_commands_to_cached(
        record: &crate::model_catalog_cache::PersistedModelCatalog,
        command_epoch: u64,
    ) -> Option<InstanceCachedCommands> {
        if record.stale || !record.has_usable_commands() {
            return None;
        }
        let remaining = record.commands_remaining_fresh(now_ms(), CATALOG_TTL);
        let agent_version = record.agent_info["version"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned);
        Some(InstanceCachedCommands {
            commands: record.commands.clone(),
            supports_native_goal: record.supports_native_goal,
            fresh_until: Instant::now() + remaining,
            agent_version,
            account_scope_hash: record.account_scope_hash,
            command_epoch,
        })
    }

    /// OPT-061（H-4 / MUST-2 / 复验 F3）：从 L2 磁盘恢复实例模型目录的同时，经 `quota_identity(config)` 核对真实登录态
    /// 与不可逆账号指纹，仅在未登出、账号一致且单调代次未变时同步按原始剩余新鲜期回填 `instance_command_catalogs`。
    pub(super) async fn restore_catalog_from_disk(
        &self,
        config: &EnvConfig,
    ) -> Option<(CachedCatalog, bool)> {
        let inst_id = config.instance_id();
        let start_epoch = self.catalog_store.epoch();
        let start_cmd_epoch = self.current_command_epoch(&inst_id);
        let mut restored_cmds: Option<InstanceCachedCommands> = None;
        let restored = self
            .catalog_store
            .restore_from_disk(&inst_id, |record| {
                restored_cmds = Self::persisted_commands_to_cached(&record, start_cmd_epoch);
                CachedCatalog::from_persisted(record)
            })
            .await?;
        if let Some(cmds) = restored_cmds {
            let account = self.quota_identity(config).await;
            let scope_hash = Self::hash_account_scope(&account.scope);
            if !account.signed_out && cmds.matches_account(scope_hash) {
                let mut inst_map = self.instance_command_catalogs.lock().await;
                if self.catalog_store.epoch() == start_epoch
                    && self.current_command_epoch(&inst_id) == start_cmd_epoch
                {
                    inst_map.entry(inst_id).or_insert(cmds);
                }
            }
        }
        Some(restored)
    }

    /// 当 L1 模型目录已由活跃宿主等路径回填但 `instance_command_catalogs` 尚空时，
    /// 按 `epoch`、单调命令代次、未标脏、非空 `agent_info["version"]` 与账号指纹一致性从磁盘补读实例级内置命令快照。
    pub(super) async fn restore_instance_commands_from_disk(
        &self,
        inst_id: &str,
        expected_agent_version: Option<&Value>,
        expected_account_scope_hash: Option<u64>,
    ) -> Option<InstanceCachedCommands> {
        let start_epoch = self.catalog_store.epoch();
        let start_cmd_epoch = self.current_command_epoch(inst_id);
        let record = crate::model_catalog_cache::load(&self.storage, inst_id, "antigravity")?;
        if record.stale {
            return None;
        }
        if let Some(expected_ver) = expected_agent_version {
            let expected_str = expected_ver.as_str().filter(|v| !v.is_empty());
            let record_str = record.agent_info["version"]
                .as_str()
                .filter(|v| !v.is_empty());
            if expected_str.is_none() || expected_str != record_str {
                return None;
            }
        }
        let cmds = Self::persisted_commands_to_cached(&record, start_cmd_epoch)?;
        if let Some(scope_hash) = expected_account_scope_hash
            && !cmds.matches_account(scope_hash)
        {
            return None;
        }
        let signed_out = self
            .quota_identities
            .lock()
            .await
            .get(inst_id)
            .is_some_and(|id| id.signed_out);
        if signed_out {
            return None;
        }
        let mut inst_map = self.instance_command_catalogs.lock().await;
        if self.catalog_store.epoch() != start_epoch
            || self.current_command_epoch(inst_id) != start_cmd_epoch
        {
            return None;
        }
        if let Some(existing) = inst_map.get(inst_id) {
            return Some(existing.clone());
        }
        inst_map.insert(inst_id.to_owned(), cmds.clone());
        Some(cmds)
    }

    /// 仅需模型/能力目录（`!need_commands` 或 SWR 回退）时：
    /// - 已登出或缺少账号指纹（`account_scope_hash == None`）严禁读取任何命令快照；
    /// - 优先命中目标工作区 `preferred_cwd_key` 的新鲜可信实时观测，再回退实例级快照（内存未命中时补读磁盘持久化实例快照），
    ///   保证 `models_in` 过期 SWR 态与 `skills_in` / `cached_goal_support` / 侧栏 `list` 同屏一致，
    ///   严禁跨目录借用同实例其他工作区的 `supports_native_goal`。
    async fn fallback_cached_commands_for_instance(
        &self,
        config: &EnvConfig,
        preferred_cwd_key: Option<&(String, String)>,
        expected_version: Option<&str>,
        account_scope_hash: Option<u64>,
    ) -> CachedCommands {
        let inst_id = config.instance_id();
        let Some(scope_hash) = account_scope_hash else {
            return CachedCommands {
                at: Instant::now(),
                commands: Vec::new(),
                supports_native_goal: None,
            };
        };
        let min_valid_epoch = self.current_command_epoch(&inst_id);
        let mut inst_goal = self
            .instance_command_catalogs
            .lock()
            .await
            .get(&inst_id)
            .filter(|c| {
                c.has_usable_snapshot()
                    && c.matches_epoch(min_valid_epoch)
                    && c.matches_version(expected_version)
                    && c.matches_account(scope_hash)
            })
            .and_then(|c| c.supports_native_goal);
        if inst_goal.is_none() {
            let expected_ver_val = expected_version.map(|v| Value::String(v.to_owned()));
            inst_goal = self
                .restore_instance_commands_from_disk(
                    &inst_id,
                    expected_ver_val.as_ref(),
                    Some(scope_hash),
                )
                .await
                .filter(|c| {
                    c.has_usable_snapshot()
                        && c.matches_epoch(min_valid_epoch)
                        && c.matches_version(expected_version)
                        && c.matches_account(scope_hash)
                })
                .and_then(|c| c.supports_native_goal);
        }
        let preferred_cwd_goal = if let Some(cwd_key) = preferred_cwd_key {
            let catalogs = self.command_catalogs.lock().await;
            let meta = self.command_catalog_meta.lock().await;
            catalogs
                .get(cwd_key)
                .filter(|c| {
                    c.is_fresh()
                        && c.supports_native_goal.is_some()
                        && self.is_workspace_command_entry_trusted(
                            &inst_id,
                            c,
                            meta.get(cwd_key),
                            expected_version,
                            Some(scope_hash),
                            inst_goal.is_some(),
                        )
                })
                .and_then(|c| c.supports_native_goal)
        } else {
            None
        };
        CachedCommands {
            at: Instant::now(),
            commands: Vec::new(),
            supports_native_goal: preferred_cwd_goal.or(inst_goal),
        }
    }

    pub(super) async fn try_cached_catalog(
        &self,
        config: &EnvConfig,
        cmd_cache_key: &(String, String),
        need_commands: bool,
        account_scope_hash: Option<u64>,
    ) -> Option<(CachedCatalog, CachedCommands)> {
        let inst_id = config.instance_id();
        let cached = self.catalog_store.get_fresh(&inst_id).await?;
        let Some(scope_hash) = account_scope_hash else {
            if need_commands {
                return None;
            }
            return Some((
                cached,
                CachedCommands {
                    at: Instant::now(),
                    commands: Vec::new(),
                    supports_native_goal: None,
                },
            ));
        };
        let expected_version = cached.agent_info["version"]
            .as_str()
            .filter(|v| !v.is_empty())
            .map(str::to_owned);
        let min_valid_epoch = self.current_command_epoch(&inst_id);
        let fresh_inst_cmds = self
            .instance_command_catalogs
            .lock()
            .await
            .get(&inst_id)
            .filter(|c| {
                c.is_fresh()
                    && c.has_usable_snapshot()
                    && c.matches_epoch(min_valid_epoch)
                    && c.matches_version(expected_version.as_deref())
                    && c.matches_account(scope_hash)
            })
            .map(InstanceCachedCommands::to_cached_commands);
        // OPT-061（MUST-2 / 复验 R-3）：校验工作区命令缓存时同步核对非空可用性、代次、账号指纹、CLI 版本与无元数据防护。
        let cwd_hit = {
            let catalogs = self.command_catalogs.lock().await;
            let meta = self.command_catalog_meta.lock().await;
            catalogs
                .get(cmd_cache_key)
                .filter(|c| {
                    c.is_fresh()
                        && (!need_commands || c.has_usable_snapshot())
                        && self.is_workspace_command_entry_trusted(
                            &inst_id,
                            c,
                            meta.get(cmd_cache_key),
                            expected_version.as_deref(),
                            Some(scope_hash),
                            fresh_inst_cmds.is_some(),
                        )
                })
                .cloned()
        };
        if let Some(cmds) = cwd_hit {
            return Some((cached, cmds));
        }
        // OPT-061（H-4 / MUST-2）：内置斜杠命令仅取决于实例、CLI 版本与账号，跨工作区共享实例级新鲜完整命令快照。
        if let Some(cmds) = fresh_inst_cmds {
            return Some((cached, cmds));
        }
        if !need_commands {
            // 用户要求提升设置页切换实例读取速度：仅需模型/能力目录（如设置页或额度视图，cwd 常为空）时，
            // 只要 `self.catalogs` 在 5 分钟有效期内就直接命中，不再因 `(inst_id, "")` 缺少斜杠命令缓存而穿透重起 ACP。
            let fallback = self
                .fallback_cached_commands_for_instance(
                    config,
                    Some(cmd_cache_key),
                    expected_version.as_deref(),
                    Some(scope_hash),
                )
                .await;
            return Some((cached, fallback));
        }
        None
    }

    pub(super) async fn probe_catalog_with_options(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        force: bool,
        need_commands: bool,
    ) -> anyhow::Result<(CachedCatalog, CachedCommands)> {
        self.probe_catalog_inner(
            config,
            cwd,
            force,
            need_commands,
            None,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
    }

    pub(super) async fn probe_catalog_with_login_email(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        force: bool,
        need_commands: bool,
        known_email: Option<&str>,
    ) -> anyhow::Result<(CachedCatalog, CachedCommands)> {
        self.probe_catalog_inner(
            config,
            cwd,
            force,
            need_commands,
            known_email,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserManualRefresh,
            ),
        )
        .await
    }

    async fn probe_catalog_inner(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        force: bool,
        need_commands: bool,
        known_email: Option<&str>,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<(CachedCatalog, CachedCommands)> {
        crate::instances::validate_instance_env_config(config)?;
        // OPT-046（MUST-1）：WSL 探测入口先按 wake_policy 经网关门控，防止 Stopped WSL 触碰 9P 或冷启 agy acp。
        if !config.is_local() {
            crate::wsl_gateway::check_wsl_wake(&config.distribution, wake_policy).await?;
        }
        let inst_id = config.instance_id();
        let cwd_key = Self::command_catalog_cwd_key(config, cwd);
        let cmd_cache_key = (inst_id.clone(), cwd_key.clone());
        let pre_account = self.quota_identity(config).await;
        let pre_scope_hash =
            (!pre_account.signed_out).then(|| Self::hash_account_scope(&pre_account.scope));
        if !force
            && !(need_commands && pre_account.signed_out)
            && let Some(hit) = self
                .try_cached_catalog(config, &cmd_cache_key, need_commands, pre_scope_hash)
                .await
        {
            return Ok(hit);
        }
        let gate = self.lock(&format!("catalog:{inst_id}")).await;
        let guard = gate.lock_owned().await;
        let account = self.quota_identity(config).await;
        let account_scope_hash = Self::hash_account_scope(&account.scope);
        let active_scope_hash = (!account.signed_out).then_some(account_scope_hash);
        if !force
            && !(need_commands && account.signed_out)
            && let Some(hit) = self
                .try_cached_catalog(config, &cmd_cache_key, need_commands, active_scope_hash)
                .await
        {
            return Ok(hit);
        }

        if force {
            // OPT-061（MUST-2）：显式强刷时立即清理该实例内存与磁盘旧命令缓存，防止未重探或超时后旧命令复活。
            self.invalidate_instance_command_caches(&inst_id).await;
        }
        // OPT-061（MUST-2）：无论 `need_commands` 为何值，实例级目录探测一律固定在目标用户 Home 目录执行，
        // 绝不把业务工作区 `cwd` 传入临时 `agy acp` 会话，彻底杜绝单工作区自定义 `goal`/技能污染全局实例快照。
        let probe_cwd = if config.is_local() {
            directories::BaseDirs::new()
                .map(|d| d.home_dir().to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into())
        } else {
            "~".into()
        };
        let linux_cwd = Self::linux_cwd(config, &probe_cwd).await?;
        let effective_cwd = if config.is_local() {
            probe_cwd.clone()
        } else if linux_cwd == "~" {
            // `wsl.exe --cd ~` 支持波浪号，但 JSON-RPC `session/new` 不经 Shell 展开 `~`，需传真实绝对路径。
            let detected_home = crate::preferences::peek_or_local(&self.directory)
                .await
                .and_then(|envs| {
                    envs.into_iter()
                        .find(|e| {
                            crate::preferences::environment_matches_wsl(
                                e,
                                &config.distribution,
                                &config.user,
                                true,
                            )
                        })
                        .map(|e| e.home)
                })
                .filter(|h| h.starts_with('/'));
            detected_home.unwrap_or_else(|| {
                if config.user == "root" {
                    "/root".into()
                } else if !config.user.is_empty() {
                    format!("/home/{}", config.user)
                } else {
                    "/tmp".into()
                }
            })
        } else {
            linux_cwd.clone()
        };

        let in_login_watch = self.is_in_login_watch(&inst_id);
        // 终端登录等待期内采用 3 秒短冷却代替 60 秒长冷却，既不锁死登录后秒级复核，也防止窗口取消后并发狂刷 ACP。
        let auth_cooldown_ttl = if in_login_watch {
            Duration::from_secs(3)
        } else {
            AUTH_FAILURE_COOLDOWN_TTL
        };
        if !force {
            let mut cooldowns = self.auth_failure_cooldowns.lock().await;
            if let Some(entry) = cooldowns.get(&inst_id) {
                if entry.at.elapsed() < auth_cooldown_ttl && entry.account_scope == account.scope {
                    return Err(ApiError::backend_auth_required(entry.error.clone()).into());
                }
                cooldowns.remove(&inst_id);
            }
        } else {
            self.auth_failure_cooldowns.lock().await.remove(&inst_id);
        }
        let catalog_epoch = self.catalog_store.epoch();
        let start_cmd_epoch = self.current_command_epoch(&inst_id);
        // OPT-061（H-4）：当该实例在内存与磁盘均无匹配当前账号、未标脏且完整的内置命令快照时，即使本次以
        // `need_commands == false`（如首次 `models_in`）进入，也在同一次 `session_new` 中一并等待
        // `available_commands_update`（最多 1200ms，收到即提前结束）并落盘，消除 models 与 skills 双重探测排队。
        let expected_version = self
            .catalog_store
            .get_any(&inst_id)
            .await
            .and_then(|(cat, _)| {
                cat.agent_info["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
            });
        let has_usable_instance_commands = self
            .instance_command_catalogs
            .lock()
            .await
            .get(&inst_id)
            .is_some_and(|c| {
                c.is_fresh()
                    && c.has_usable_snapshot()
                    && c.matches_epoch(start_cmd_epoch)
                    && c.matches_account(account_scope_hash)
                    && c.matches_version(expected_version.as_deref())
            })
            || crate::model_catalog_cache::load(&self.storage, &inst_id, "antigravity")
                .is_some_and(|record| {
                    !record.stale
                        && record.has_usable_commands()
                        && !record
                            .commands_remaining_fresh(now_ms(), CATALOG_TTL)
                            .is_zero()
                        && record
                            .account_scope_hash
                            .is_none_or(|h| h == account_scope_hash)
                        && expected_version.as_deref().is_none_or(|expected| {
                            record.agent_info["version"]
                                .as_str()
                                .filter(|v| !v.is_empty())
                                == Some(expected)
                        })
                });
        let should_wait_commands = need_commands || !has_usable_instance_commands;
        let service = self.clone();
        let config_owned = config.clone();
        let known_email_owned = known_email.map(str::to_owned);
        // Read-Over-WS 的 rpcCancel 可能在 session_new 创建临时磁盘会话后中止探测请求；
        // 将 ACP 临时会话创建、命令采集、优雅关闭、临时轨迹删除与缓存写入放入独立不可取消任务，
        // 彻底避免磁盘残留空白会话并复用本次探测缓存。
        tokio::spawn(async move {
            let _guard = guard;
            service
                .catalog_probe_attempts
                .fetch_add(1, Ordering::Relaxed);
            let (client, mut channels) =
                AcpClient::spawn_helper(&config_owned, &probe_cwd, &linux_cwd, wake_policy).await?;
            let mut temp_session_id: Option<String> = None;
            let outcome = async {
                let init = client.initialize().await?;
                // 先调用只读 session/list 确认已登录；未登录时会立即返回 -32000，不触发 authenticate 的交互式 OAuth 阻塞。
                let _sessions = client.session_list().await?;
                let auth = match client.authenticate("oauth-personal").await {
                    Ok(value) => value,
                    Err(err) if acp::needs_login(&err) => return Err(err),
                    Err(_) => Value::Null,
                };
                let mut tier = projection::extract_tier(&auth);
                // 直接创建轻量临时 ACP 会话获取完整模型/思考深度/模式目录及 available_commands_update，
                // 绝不对 session/list 中的任意桌面 App 历史会话调用 session/load（跨 app-data-dir 或外部占用会报 404 trajectory not found）。
                let setup = client.session_new(&effective_cwd).await?;
                temp_session_id = setup["sessionId"]
                    .as_str()
                    .filter(|s| local_store::valid_native_id(s))
                    .map(str::to_owned);
                if tier.is_none() {
                    tier = projection::extract_tier(&setup);
                }
                let mut commands = Vec::new();
                let mut supports_native_goal: Option<bool> = None;
                let parsed_commands = if should_wait_commands {
                    // 在关闭临时会话前等待并接收 available_commands_update（最多 1200ms，收到即提前结束）。
                    // 若 1200ms 超时未收到，supports_native_goal 保持 None（仅短退避 15s），避免冷启动假阴性固化 300s。
                    wait_for_available_commands(
                        &mut channels.updates,
                        Duration::from_millis(1200),
                        None,
                    )
                    .await
                } else {
                    // 仅需模型/能力目录且已有可用命令快照时不干等 1200ms 斜杠命令帧，仅非阻塞顺带吸收已到达的命令更新。
                    runtime_host::drain_available_commands_updates(&mut channels.updates, true)
                };
                if let Some((parsed, native_goal)) = parsed_commands {
                    commands = parsed;
                    supports_native_goal = Some(native_goal);
                }
                let mut models = projection::normalize_models_from_setup(&setup);
                if models["data"].as_array().is_none_or(Vec::is_empty)
                    && let Some(fallback) =
                        usage::probe_models_cli(&config_owned, wake_policy).await
                {
                    models = fallback;
                }
                let supports_session_fork = projection::supports_session_fork(&init);
                let supports_fork_history = projection::supports_session_fork_at_turn(&init);
                let supports_side_threads = projection::supports_side_threads(&init);
                let now = Instant::now();
                Ok::<_, anyhow::Error>((
                    CachedCatalog {
                        models,
                        tier,
                        agent_info: init["agentInfo"].clone(),
                        supports_session_fork,
                        supports_fork_history,
                        supports_side_threads,
                    },
                    CachedCommands {
                        at: now,
                        commands,
                        supports_native_goal,
                    },
                ))
            }
            .await;

            // 将临时会话关闭、helper 进程退出及临时轨迹目录清理放入后台任务，不阻塞目录探测返回；
            // 先在此之前完成 remember_quota_login（依赖 client 读取邮箱），保证账号记录与磁盘清理两不误。
            let spawn_cleanup = |client: Arc<acp::AcpClient>,
                                 sid: Option<String>,
                                 svc: Arc<Antigravity>,
                                 cfg: EnvConfig| {
                tokio::spawn(async move {
                    if let Some(sid_ref) = sid.as_deref() {
                        let _ = client.session_close(sid_ref).await;
                    }
                    client.close().await;
                    if let Some(sid) = sid
                        && let Some(gemini_root) = svc.resolve_gemini_root(&cfg).await
                    {
                        tokio::task::spawn_blocking(move || {
                            let cli_root = gemini_root.join("antigravity-cli");
                            for ext in ["db", "pb"] {
                                let p = cli_root.join("conversations").join(format!("{sid}.{ext}"));
                                if std::fs::symlink_metadata(&p)
                                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
                                {
                                    let _ = std::fs::remove_file(&p);
                                }
                            }
                            let brain = cli_root.join("brain").join(&sid);
                            if std::fs::symlink_metadata(&brain)
                                .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir())
                            {
                                let _ = std::fs::remove_dir_all(&brain);
                            }
                        })
                        .await
                        .ok();
                    }
                });
            };

            if let Err(err) = &outcome
                && acp::needs_login(err)
            {
                service
                    .update_quota_identity(&config_owned, Some((&account.scope, None, None, true)))
                    .await;
                // 统一记录认证失败时间：等待期内按 3 秒短冷却限流，常规路径按 60 秒长冷却防抖。
                service.auth_failure_cooldowns.lock().await.insert(
                    inst_id.clone(),
                    AuthFailureCooldown {
                        at: Instant::now(),
                        account_scope: account.scope.clone(),
                        error: err.to_string(),
                    },
                );
            }
            let (catalog, cmds) = match outcome {
                Ok(pair) => {
                    service.auth_failure_cooldowns.lock().await.remove(&inst_id);
                    service.clear_login_watch(&inst_id);
                    pair
                }
                Err(err) => {
                    spawn_cleanup(
                        client,
                        temp_session_id,
                        service.clone(),
                        config_owned.clone(),
                    );
                    return Err(err);
                }
            };
            service
                .remember_quota_login_with_email(
                    &config_owned,
                    &account.scope,
                    &client,
                    catalog.tier.as_ref(),
                    known_email_owned.as_deref(),
                )
                .await;
            spawn_cleanup(
                client,
                temp_session_id,
                service.clone(),
                config_owned.clone(),
            );
            let probed_fork_support = catalog.supports_session_fork;
            let probed_fork_history_support = catalog.supports_fork_history();
            let probed_side_support = catalog.supports_side_threads;
            let probed_agent_version = catalog.agent_info["version"]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(str::to_owned);
            // OPT-061（MUST-2）：若本次探测观测到外部 CLI 版本变化，先清空旧版本内存与磁盘命令缓存。
            let version_changed = {
                let prev_cat_ver =
                    service
                        .catalog_store
                        .get_any(&inst_id)
                        .await
                        .and_then(|(cat, _)| {
                            cat.agent_info["version"]
                                .as_str()
                                .filter(|v| !v.is_empty())
                                .map(str::to_owned)
                        });
                let prev_cmd_ver = service
                    .instance_command_catalogs
                    .lock()
                    .await
                    .get(&inst_id)
                    .and_then(|c| c.agent_version.clone());
                probed_agent_version.as_deref().is_some_and(|new_ver| {
                    prev_cat_ver.as_deref().is_some_and(|old| old != new_ver)
                        || prev_cmd_ver.as_deref().is_some_and(|old| old != new_ver)
                })
            };
            // OPT-061（MUST-2 / 复验 R-01）：写回前核对探测期间未发生非版本失效、登出或换号；
            // 若并发仅发生了同一 `probed_agent_version` 的版本升级失效，则对齐最新代次放行新鲜命令落盘，不白丢新版本命令。
            let latest_account = service.quota_identity(&config_owned).await;
            let resolved_commit_epoch = (!latest_account.signed_out
                && Self::hash_account_scope(&latest_account.scope) == account_scope_hash)
                .then(|| {
                    service.resolve_probe_command_commit_epoch(
                        &inst_id,
                        start_cmd_epoch,
                        probed_agent_version.as_deref(),
                    )
                })
                .flatten();
            let allow_command_commit = resolved_commit_epoch.is_some();
            let commit_cmd_epoch = if let Some(base_epoch) = resolved_commit_epoch {
                if version_changed {
                    if let Some(new_ver) = probed_agent_version.as_deref() {
                        service
                            .invalidate_instance_command_caches_for_version_upgrade(
                                &inst_id, new_ver,
                            )
                            .await;
                    } else {
                        service.invalidate_instance_command_caches(&inst_id).await;
                    }
                    service.current_command_epoch(&inst_id)
                } else {
                    base_epoch
                }
            } else {
                start_cmd_epoch
            };
            // 通过统一 `catalog_store` 原子复核 `epoch` 并提交 L1+L2（含纯净实例级内置命令快照），随后在各派生能力锁内独立复核 `epoch` 防止覆盖软失效。
            service
                .catalog_store
                .commit_fresh(&inst_id, catalog_epoch, catalog.clone(), |cat| {
                    let record =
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
                        )?
                        .with_account_scope_hash(Some(account_scope_hash));
                    if allow_command_commit && cmds.has_usable_snapshot() {
                        Some(record.with_commands(
                            cmds.commands.clone(),
                            cmds.supports_native_goal,
                            Some(account_scope_hash),
                        ))
                    } else if !allow_command_commit || force || version_changed {
                        // 在途失效/换号、force=true 强刷或 CLI 版本升级且本次命令帧超时：严禁继承旧盘 `prev.commands` 复活旧命令。
                        Some(record.without_command_inheritance())
                    } else {
                        Some(record)
                    }
                })
                .await;
            {
                let mut fork_map = service.fork_support.lock().await;
                if service.catalog_store.epoch() == catalog_epoch {
                    fork_map.insert(inst_id.clone(), probed_fork_support);
                }
            }
            {
                let mut fork_history_map = service.fork_history_support.lock().await;
                if service.catalog_store.epoch() == catalog_epoch {
                    fork_history_map.insert(inst_id.clone(), probed_fork_history_support);
                }
            }
            {
                let mut side_map = service.side_support.lock().await;
                if service.catalog_store.epoch() == catalog_epoch {
                    side_map.insert(inst_id.clone(), probed_side_support);
                }
            }
            // OPT-061（MUST-2）：仅当本次未在探测期失效、未换号且拿到完整可用命令快照时才写入
            // `instance_command_catalogs`；后台 SWR 1200ms 超时的空帧绝不写入 `command_catalogs` 遮蔽已有有效快照。
            if allow_command_commit && cmds.has_usable_snapshot() {
                let inst_cmds = InstanceCachedCommands::from_fresh(
                    cmds.commands.clone(),
                    cmds.supports_native_goal,
                    probed_agent_version,
                    Some(account_scope_hash),
                    commit_cmd_epoch,
                );
                let mut inst_cmd_map = service.instance_command_catalogs.lock().await;
                if service.catalog_store.epoch() == catalog_epoch
                    && service.current_command_epoch(&inst_id) == commit_cmd_epoch
                {
                    inst_cmd_map.insert(inst_id.clone(), inst_cmds);
                }
            }
            let _ = cmd_cache_key;
            // 同步更新同实例已加载会话的内存能力标记，避免手动升级 CLI 后旧落盘的 Some(false) 继续压制分支或侧边入口。
            {
                let mut saved = service.saved.lock().await;
                if service.catalog_store.epoch() == catalog_epoch {
                    for conv in saved.conversations.values_mut() {
                        if !conv.deleted && conv.config.instance_id() == inst_id {
                            conv.supports_native_fork = Some(probed_fork_support);
                            conv.supports_native_fork_history = Some(probed_fork_history_support);
                            conv.supports_native_side = Some(probed_side_support);
                        }
                    }
                }
            }
            Ok((catalog, cmds))
        })
        .await
        .context("Antigravity 目录探测任务异常")?
    }

    pub(super) async fn cached_goal_support(&self, config: &EnvConfig, cwd: &str) -> Option<bool> {
        self.cached_goal_support_with_auth(config, cwd).await.0
    }

    /// 返回 `(实时目标能力快照, 实例当前是否已登出)`，供 `detail_authorized`、`native_goal_supported`、
    /// `sides.rs` 与 `turn_dispatch.rs` 配合 `resolve_effective_goal_support` 一次完成单源裁决。
    pub(super) async fn cached_goal_support_with_auth(
        &self,
        config: &EnvConfig,
        cwd: &str,
    ) -> (Option<bool>, bool) {
        let inst_id = config.instance_id();
        let account = self.quota_identity(config).await;
        if account.signed_out {
            return (None, true);
        }
        // OPT-061（MUST-2）：单一真源工作区自定义 `goal` 技能遮蔽检查永远优先于全局/缓存能力。
        if self.workspace_has_custom_goal_skill(config, cwd).await {
            return (Some(false), false);
        }
        let scope_hash = Self::hash_account_scope(&account.scope);
        let expected_version = self
            .catalog_store
            .get_any(&inst_id)
            .await
            .and_then(|(cat, _)| {
                cat.agent_info["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
            });
        let min_valid_epoch = self.current_command_epoch(&inst_id);
        let inst_goal_val = self
            .instance_command_catalogs
            .lock()
            .await
            .get(&inst_id)
            .filter(|c| {
                c.has_usable_snapshot()
                    && c.matches_epoch(min_valid_epoch)
                    && c.matches_account(scope_hash)
                    && c.matches_version(expected_version.as_deref())
            })
            .and_then(|c| c.supports_native_goal);
        let key = (inst_id.clone(), Self::command_catalog_cwd_key(config, cwd));
        {
            let catalogs = self.command_catalogs.lock().await;
            let meta = self.command_catalog_meta.lock().await;
            if let Some(val) = catalogs
                .get(&key)
                .filter(|c| {
                    c.at.elapsed() < CATALOG_TTL
                        && self.is_workspace_command_entry_trusted(
                            &inst_id,
                            c,
                            meta.get(&key),
                            expected_version.as_deref(),
                            Some(scope_hash),
                            inst_goal_val.is_some(),
                        )
                })
                .and_then(|c| c.supports_native_goal)
            {
                return (Some(val), false);
            }
        }
        // OPT-061（H-4 / MUST-2）：工作区未单独覆盖时回退实例级有效快照（不因自然过 5 分钟 TTL 返回 None，
        // 若 L1 尚空则顺手尝试从磁盘恢复未标脏有效快照），确保与 `/api/read/skills` SWR 同屏能力完全一致。
        if let Some(val) = inst_goal_val {
            return (Some(val), false);
        }
        let expected_ver_val = expected_version.as_deref().map(|v| json!(v));
        let disk_val = self
            .restore_instance_commands_from_disk(
                &inst_id,
                expected_ver_val.as_ref(),
                Some(scope_hash),
            )
            .await
            .and_then(|c| c.supports_native_goal);
        (disk_val, false)
    }

    pub(super) async fn cached_fork_support(&self, config: &EnvConfig) -> Option<bool> {
        let inst_id = config.instance_id();
        if let Some(cat) = self.catalog_store.get_fresh(&inst_id).await {
            return Some(cat.supports_session_fork);
        }
        self.fork_support.lock().await.get(&inst_id).copied()
    }

    pub(super) async fn cached_fork_history_support(&self, config: &EnvConfig) -> Option<bool> {
        let inst_id = config.instance_id();
        if let Some(cat) = self.catalog_store.get_fresh(&inst_id).await {
            return Some(cat.supports_fork_history());
        }
        self.fork_history_support
            .lock()
            .await
            .get(&inst_id)
            .copied()
    }

    pub(crate) async fn cached_side_support(&self, config: &EnvConfig) -> Option<bool> {
        let inst_id = config.instance_id();
        if let Some(cat) = self.catalog_store.get_fresh(&inst_id).await {
            return Some(cat.supports_side_threads);
        }
        self.side_support.lock().await.get(&inst_id).copied()
    }

    /// 更新指定已落盘会话的单项原生能力标记，并在值发生变化时广播 `thread/settings/updated`。
    async fn update_conversation_native_capability(
        &self,
        thread_id: Option<&str>,
        capability_key: &'static str,
        supported: bool,
        field: impl FnOnce(&mut Conversation) -> &mut Option<bool>,
    ) {
        let Some(tid) =
            thread_id.filter(|s| !s.is_empty() && !s.starts_with("antigravity-pending-"))
        else {
            return;
        };
        let changed = {
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved
                .conversations
                .get_mut(tid)
                .filter(|c| c.can_accept_runtime_write())
            {
                let slot = field(conv);
                let changed = *slot != Some(supported);
                *slot = Some(supported);
                changed
            } else {
                false
            }
        };
        if changed {
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": {
                    "threadId": tid,
                    "nativeCapabilities": {
                        capability_key: supported,
                    }
                }
            }));
        }
    }

    pub(super) async fn record_native_capability_support(
        &self,
        kind: NativeCapabilityKind,
        instance_id: &str,
        thread_id: Option<&str>,
        supported: bool,
    ) {
        let support_map = match kind {
            NativeCapabilityKind::Fork => &self.fork_support,
            NativeCapabilityKind::ForkHistory => &self.fork_history_support,
            NativeCapabilityKind::Side => &self.side_support,
        };
        support_map
            .lock()
            .await
            .insert(instance_id.to_owned(), supported);
        self.catalog_store
            .mutate_in_place(instance_id, |cat| match kind {
                NativeCapabilityKind::Fork => cat.supports_session_fork = supported,
                NativeCapabilityKind::ForkHistory => cat.supports_fork_history = supported,
                NativeCapabilityKind::Side => cat.supports_side_threads = supported,
            })
            .await;
        let capability_key = match kind {
            NativeCapabilityKind::Fork => "fork",
            NativeCapabilityKind::ForkHistory => "forkHistory",
            NativeCapabilityKind::Side => "side",
        };
        self.update_conversation_native_capability(thread_id, capability_key, supported, |conv| {
            match kind {
                NativeCapabilityKind::Fork => &mut conv.supports_native_fork,
                NativeCapabilityKind::ForkHistory => &mut conv.supports_native_fork_history,
                NativeCapabilityKind::Side => &mut conv.supports_native_side,
            }
        })
        .await;
    }

    /// 判定目标实例在指定工作区 `cwd` 下是否确认支持原生 `/goal`：
    /// 经单源 `resolve_effective_goal_support` 裁决：已登出必为 `false`，工作区自定义 `goal` 技能与实时目录观测永远优先于历史落盘 `conv_support`，
    /// 仅未登出且缓存与历史均未知时触发一次目录探测。
    pub(super) async fn native_goal_supported(
        self: &Arc<Self>,
        config: &EnvConfig,
        cwd: &str,
        conv_support: Option<bool>,
    ) -> bool {
        let (catalog_goal, signed_out) = self.cached_goal_support_with_auth(config, cwd).await;
        if let Some(effective) =
            Self::resolve_effective_goal_support(conv_support, catalog_goal, signed_out)
        {
            return effective;
        }
        if !config.is_local() && !self.is_wsl_running(&config.distribution).await {
            return false;
        }
        self.probe_catalog(config, cwd, false)
            .await
            .is_ok_and(|(_, cmds)| cmds.supports_native_goal == Some(true))
    }

    /// 后台 SWR 刷新 Antigravity 模型目录；复用 `catalog_store` 的 RAII 单飞去重并固定在用户 Home 目录探测，
    /// 传 `force: false` 避免与并发预热撞车双重冷启，失败保留旧缓存，绝不阻塞前端首帧展示。
    fn refresh_models_in_background(self: &Arc<Self>, config: &EnvConfig) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let inst_id = config.instance_id();
        let service = self.clone();
        let cfg = config.clone();
        runtime.spawn(async move {
            // OPT-046（MUST-1）：后台单飞刷新对 WSL 统一前置 RequireRunning，Stopped 时静默跳过零唤醒。
            if !cfg.is_local() && !service.is_wsl_running(&cfg.distribution).await {
                return;
            }
            let Some(_guard) = service.catalog_store.try_begin_refresh(inst_id) else {
                return;
            };
            let _ = service
                .probe_catalog_with_options(&cfg, "", false, false)
                .await;
        });
    }

    /// OPT-046（MUST-1 / OPT-061 隔离）：纯本机 L1/L2 读取同实例缓存目录与内置命令
    /// （绝不触碰 9P `gemini_root` 或调 `quota_identity(config)`；优先核对内存 `self.quota_identities`，
    /// 服务冷重启内存为空时回退纯本机 SQLite `account_profile::read_active_account`：
    /// 已登出直接返回 `(None, None)`，缺少有效账号指纹时不复活旧内置命令且不污染内存缓存）。
    async fn load_persisted_catalog_and_commands_without_9p(
        &self,
        inst_id: &str,
    ) -> (Option<CachedCatalog>, Option<InstanceCachedCommands>) {
        let mem_identity = self.quota_identities.lock().await.get(inst_id).cloned();
        let effective_scope_hash = if let Some(id) = mem_identity {
            if id.signed_out {
                return (None, None);
            }
            (!id.scope.is_empty()).then(|| Self::hash_account_scope(&id.scope))
        } else {
            let dir = self.directory.clone();
            let inst_owned = inst_id.to_owned();
            let persisted = tokio::task::spawn_blocking(move || {
                crate::account_profile::read_active_account(&dir, &inst_owned)
                    .ok()
                    .flatten()
            })
            .await
            .ok()
            .flatten();
            if let Some(record) = persisted {
                if record.is_signed_out() {
                    return (None, None);
                }
                record.metadata["scope"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(Self::hash_account_scope)
            } else {
                None
            }
        };
        let catalog = match self.catalog_store.get_any(inst_id).await {
            Some((cat, _)) => Some(cat),
            None => self
                .catalog_store
                .restore_from_disk(inst_id, CachedCatalog::from_persisted)
                .await
                .map(|(cat, _)| cat),
        };
        let Some(scope_hash) = effective_scope_hash else {
            return (catalog, None);
        };
        let expected_ver_val = catalog.as_ref().map(|cat| &cat.agent_info["version"]);
        let expected_ver_str = expected_ver_val
            .and_then(|v| v.as_str())
            .filter(|v| !v.is_empty());
        let min_valid_epoch = self.current_command_epoch(inst_id);
        let mem_cmds = self
            .instance_command_catalogs
            .lock()
            .await
            .get(inst_id)
            .filter(|c| {
                c.has_usable_snapshot()
                    && c.matches_epoch(min_valid_epoch)
                    && c.matches_version(expected_ver_str)
                    && c.matches_account(scope_hash)
            })
            .cloned();
        let cmds = match mem_cmds {
            Some(c) => Some(c),
            None => {
                self.restore_instance_commands_from_disk(
                    inst_id,
                    expected_ver_val,
                    Some(scope_hash),
                )
                .await
            }
        };
        (catalog, cmds)
    }

    fn catalog_native_capabilities(cat: &CachedCatalog, goal: Option<bool>) -> Value {
        json!({
            "goal": goal,
            "compact": true,
            "fork": cat.supports_session_fork,
            "forkHistory": cat.supports_fork_history(),
            "side": cat.supports_side_threads,
        })
    }

    async fn try_stopped_wsl_models_fallback(
        &self,
        config: &EnvConfig,
    ) -> anyhow::Result<Option<Value>> {
        if config.is_local() || self.is_wsl_running(&config.distribution).await {
            return Ok(None);
        }
        let inst_id = config.instance_id();
        let (catalog, cmds) = self
            .load_persisted_catalog_and_commands_without_9p(&inst_id)
            .await;
        if let Some(cat) = catalog {
            let mut decorated = crate::instance_settings::decorate_model_visibility(
                &self.directory,
                &inst_id,
                cat.models.clone(),
            )?;
            decorated["nativeCapabilities"] =
                Self::catalog_native_capabilities(&cat, cmds.and_then(|c| c.supports_native_goal));
            // OPT-046（R2-MUST-3）：停机回退旧盘缓存也恒标 catalogComplete=false，防止前端覆写 loadedAt。
            decorated["catalogComplete"] = json!(false);
            decorated["wslStopped"] = json!(true);
            return Ok(Some(decorated));
        }
        Ok(Some(json!({
            "ok": true,
            "backend": "antigravity",
            "instanceId": inst_id,
            "data": [],
            "catalogComplete": false,
            "wslStopped": true,
        })))
    }

    async fn try_stopped_wsl_skills_fallback(
        &self,
        config: &EnvConfig,
        cwd: &str,
    ) -> anyhow::Result<Option<Value>> {
        if config.is_local() || self.is_wsl_running(&config.distribution).await {
            return Ok(None);
        }
        let inst_id = config.instance_id();
        let (catalog, cmds) = self
            .load_persisted_catalog_and_commands_without_9p(&inst_id)
            .await;
        if let (Some(cat), Some(cmds)) = (catalog, cmds) {
            return Ok(Some(json!({
                "ok": true,
                "backend": "antigravity",
                "instanceId": inst_id,
                "cwd": cwd,
                "globalPaths": [],
                "data": cmds.commands,
                "nativeCapabilities": Self::catalog_native_capabilities(&cat, cmds.supports_native_goal),
                "wslStopped": true,
            })));
        }
        // OPT-046（R2-MUST-3）：无任何有效持久化缓存时返回 503，避免前端写入空数组毒化 1h/7d 技能缓存。
        Err(error(
            503,
            format!(
                "WSL 发行版 {} 当前已停止，暂不自动唤醒以探测技能目录",
                config.distribution
            ),
        ))
    }

    pub(crate) async fn models_in(
        self: &Arc<Self>,
        config: EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        if let Some(fallback) = self.try_stopped_wsl_models_fallback(&config).await? {
            return Ok(fallback);
        }
        let inst_id = config.instance_id();
        let cmd_cache_key = (inst_id.clone(), Self::command_catalog_cwd_key(&config, cwd));
        let (catalog, cmds) = if !force {
            let account = self.quota_identity(&config).await;
            let scope_hash =
                (!account.signed_out).then(|| Self::hash_account_scope(&account.scope));
            if let Some(hit) = self
                .try_cached_catalog(&config, &cmd_cache_key, false, scope_hash)
                .await
            {
                hit
            } else {
                // 三层 SWR：经统一 `catalog_store` 先查 L1 过期/软失效条目，再查 L2 持久化盘回退（内部带 epoch 线性化并同步回填实例级命令目录）。
                let stale_or_disk = match self.catalog_store.get_any(&inst_id).await {
                    Some((cat, fresh)) => Some((cat, !fresh)),
                    None => self
                        .restore_catalog_from_disk(&config)
                        .await
                        .map(|(cat, fresh)| (cat, !fresh)),
                };
                if let Some((cat, needs_refresh)) = stale_or_disk {
                    if needs_refresh {
                        self.refresh_models_in_background(&config);
                    }
                    let expected_ver = cat.agent_info["version"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .map(str::to_owned);
                    let fallback = self
                        .fallback_cached_commands_for_instance(
                            &config,
                            Some(&cmd_cache_key),
                            expected_ver.as_deref(),
                            scope_hash,
                        )
                        .await;
                    (cat, fallback)
                } else {
                    self.probe_catalog_with_options(&config, cwd, false, false)
                        .await?
                }
            }
        } else {
            self.invalidate_instance_command_caches(&inst_id).await;
            self.probe_catalog_with_options(&config, cwd, true, false)
                .await?
        };
        let supports_fork_history = catalog.supports_fork_history();
        let effective_goal = if self.workspace_has_custom_goal_skill(&config, cwd).await {
            Some(false)
        } else {
            cmds.supports_native_goal
        };
        let mut decorated = crate::instance_settings::decorate_model_visibility(
            &self.directory,
            &inst_id,
            catalog.models,
        )?;
        decorated["nativeCapabilities"] = json!({
            "goal": effective_goal,
            "compact": true,
            "fork": catalog.supports_session_fork,
            "forkHistory": supports_fork_history,
            "side": catalog.supports_side_threads,
        });
        Ok(decorated)
    }

    pub(crate) async fn session_models(
        self: &Arc<Self>,
        id: &str,
        _include_available: bool,
        force: bool,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return self.subagent_models(id).await;
        }
        let c = self.conversation(id).await?;
        self.models_in(c.config, &c.cwd, force).await
    }

    /// OPT-061（H-4）：后台按 `instance_id` 单飞 SWR 刷新 Antigravity 实例级内置命令/模型目录，
    /// 固定在目标 Home 目录探测，避免切项目或服务重启后多端并发重复冷启 `agy acp`。
    fn refresh_skills_in_background(self: &Arc<Self>, config: &EnvConfig) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let inst_id = config.instance_id();
        {
            let mut inflight = self
                .skills_refresh_inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !inflight.insert(inst_id.clone()) {
                return;
            }
        }
        struct InflightGuard {
            service: Arc<Antigravity>,
            key: String,
        }
        impl Drop for InflightGuard {
            fn drop(&mut self) {
                self.service
                    .skills_refresh_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&self.key);
            }
        }
        let guard = InflightGuard {
            service: self.clone(),
            key: inst_id,
        };
        let service = self.clone();
        let cfg = config.clone();
        runtime.spawn(async move {
            let _guard = guard;
            // OPT-046（MUST-1）：后台单飞刷新对 WSL 统一前置 RequireRunning，Stopped 时静默跳过零唤醒。
            if !cfg.is_local() && !service.is_wsl_running(&cfg.distribution).await {
                return;
            }
            let _ = service
                .probe_catalog_with_options(&cfg, "", false, true)
                .await;
        });
    }

    pub(crate) async fn skills_in(
        self: &Arc<Self>,
        config: EnvConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        if let Some(fallback) = self.try_stopped_wsl_skills_fallback(&config, cwd).await? {
            return Ok(fallback);
        }
        let inst_id = config.instance_id();
        let cmd_cache_key = (inst_id.clone(), Self::command_catalog_cwd_key(&config, cwd));
        let (catalog, cmds) = if !force {
            let account = self.quota_identity(&config).await;
            let scope_hash = Self::hash_account_scope(&account.scope);
            if account.signed_out {
                // OPT-061（H-4）：已登出实例绝不从内存或磁盘复活旧账号内置命令快照，走正常探测/鉴权冷却路径。
                self.probe_catalog(&config, cwd, false).await?
            } else if let Some(hit) = self
                .try_cached_catalog(&config, &cmd_cache_key, true, Some(scope_hash))
                .await
            {
                hit
            } else {
                // OPT-061（H-4 / MUST-2）：三层 SWR（L1 过期 -> L2 未标脏磁盘恢复）；
                // 仅复用同账号、同 CLI 版本、未显式作废且完整（commands 非空 && supports_native_goal.is_some()）的内置命令快照，
                // 工作区级实时观测覆盖优先于实例级共享快照；自然过 TTL 时毫秒级返回并按 `instance_id` 后台单飞刷新。
                let catalog_entry = match self.catalog_store.get_any(&inst_id).await {
                    Some(hit) => Some(hit),
                    None => self.restore_catalog_from_disk(&config).await,
                };
                let expected_version = catalog_entry.as_ref().and_then(|(cat, _)| {
                    cat.agent_info["version"].as_str().filter(|v| !v.is_empty())
                });
                let min_valid_epoch = self.current_command_epoch(&inst_id);
                let mem_inst_cmds = self
                    .instance_command_catalogs
                    .lock()
                    .await
                    .get(&inst_id)
                    .filter(|c| {
                        c.has_usable_snapshot()
                            && c.matches_epoch(min_valid_epoch)
                            && c.matches_account(scope_hash)
                            && c.matches_version(expected_version)
                    })
                    .cloned();
                let cwd_cmds = {
                    let catalogs = self.command_catalogs.lock().await;
                    let meta = self.command_catalog_meta.lock().await;
                    catalogs
                        .get(&cmd_cache_key)
                        .filter(|c| {
                            c.has_usable_snapshot()
                                && self.is_workspace_command_entry_trusted(
                                    &inst_id,
                                    c,
                                    meta.get(&cmd_cache_key),
                                    expected_version,
                                    Some(scope_hash),
                                    mem_inst_cmds.is_some(),
                                )
                        })
                        .cloned()
                };
                let (usable_cmds, cmds_fresh) = if let Some(cmds) = cwd_cmds {
                    let fresh = cmds.is_fresh();
                    (Some(cmds), fresh)
                } else {
                    let inst_cmds = match mem_inst_cmds {
                        Some(cmds) => Some(cmds),
                        None => match catalog_entry {
                            Some((ref cat, _)) => {
                                self.restore_instance_commands_from_disk(
                                    &inst_id,
                                    Some(&cat.agent_info["version"]),
                                    Some(scope_hash),
                                )
                                .await
                            }
                            None => None,
                        },
                    };
                    match inst_cmds {
                        Some(cmds) => {
                            let fresh = cmds.is_fresh();
                            (Some(cmds.to_cached_commands()), fresh)
                        }
                        None => (None, false),
                    }
                };
                if let (Some((cat, cat_fresh)), Some(cmds)) = (catalog_entry, usable_cmds) {
                    if !cat_fresh || !cmds_fresh {
                        self.refresh_skills_in_background(&config);
                    }
                    (cat, cmds)
                } else {
                    self.probe_catalog(&config, cwd, false).await?
                }
            }
        } else {
            self.invalidate_instance_command_caches(&inst_id).await;
            self.probe_catalog(&config, cwd, true).await?
        };
        let gemini_root = self.resolve_gemini_root(&config).await;
        let trimmed_cwd = cwd.trim();
        let workspace_path = (!trimmed_cwd.is_empty()).then(|| PathBuf::from(trimmed_cwd));
        let wsl_running_or_local =
            config.is_local() || self.is_wsl_running(&config.distribution).await;
        let (local_skills, has_local_goal_override) = if wsl_running_or_local {
            let cfg_scan = config.clone();
            let cwd_scan = trimmed_cwd.to_owned();
            let root_for_scan = gemini_root.clone();
            let ws_for_scan = workspace_path.clone();
            let (skills, overridden) = tokio::task::spawn_blocking(move || {
                let skills = if let Some(ref root) = root_for_scan {
                    let user_home = root.parent().map(Path::to_path_buf);
                    local_store::scan_slash_skills(
                        root,
                        user_home.as_deref(),
                        ws_for_scan.as_deref(),
                    )
                } else {
                    Vec::new()
                };
                // OPT-061（第 3 轮 MUST-2）：与同一次 `local_skills` 直扫盘同步计算 `has_local_goal_override`
                // 并刷新短 TTL 缓存，杜绝同一次 `/api/read/skills` 响应内 2s 缓存自相矛盾。
                let overridden = if cwd_scan.is_empty() {
                    false
                } else {
                    Self::workspace_has_custom_goal_skill_sync(
                        &cfg_scan,
                        &cwd_scan,
                        root_for_scan.as_deref(),
                    )
                };
                (skills, overridden)
            })
            .await
            .unwrap_or((Vec::new(), false));
            if !trimmed_cwd.is_empty() {
                self.workspace_goal_override_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(cmd_cache_key.clone(), (Instant::now(), overridden));
            }
            (skills, overridden)
        } else {
            (Vec::new(), false)
        };
        let supports_native_goal = if has_local_goal_override {
            Some(false)
        } else {
            cmds.supports_native_goal
        };
        let mut seen = std::collections::BTreeSet::new();
        let mut merged = Vec::new();
        for item in cmds.commands.into_iter().chain(local_skills) {
            if let Some(name) = item["name"].as_str() {
                let key = name.to_ascii_lowercase();
                if seen.insert(key) {
                    merged.push(item);
                }
            }
        }
        Ok(json!({
            "ok": true,
            "backend": "antigravity",
            "instanceId": inst_id,
            "cwd": cwd,
            "globalPaths": [],
            "data": merged,
            "nativeCapabilities": {
                "goal": supports_native_goal,
                "compact": true,
                "fork": catalog.supports_session_fork,
                "forkHistory": catalog.supports_fork_history(),
                "side": catalog.supports_side_threads,
            },
        }))
    }

    fn lookup_cold_account_usage_cache(
        &self,
        id: &str,
        key: &super::AgyColdAccountUsageKey,
    ) -> Option<Option<Value>> {
        self.cold_account_usage_metrics_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|(cached_key, _)| cached_key == key)
            .map(|(_, metrics)| metrics.clone())
    }

    fn store_cold_account_usage_cache(
        &self,
        id: &str,
        key: super::AgyColdAccountUsageKey,
        metrics: Option<Value>,
    ) {
        let mut cache = self
            .cold_account_usage_metrics_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 2048 && !cache.contains_key(id) {
            // 复验 #8：超上限时仅按较旧更新时间淘汰 512 项而非清空全表，防止 >2048 会话实例触发全量重读雪崩。
            let mut by_age: Vec<(u64, String)> = cache
                .iter()
                .map(|(k, (entry_key, _))| (entry_key.updated_at, k.clone()))
                .collect();
            by_age.sort_by_key(|(updated, _)| *updated);
            for (_, old_id) in by_age.into_iter().take(512) {
                cache.remove(&old_id);
            }
        }
        cache.insert(id.to_owned(), (key, metrics));
    }

    /// 计算全冷会话实例级 `account_usage` 确定性聚合指纹，仅覆盖未驻留内存的冷会话集合；
    /// 任一会话增删、内容代次、更新时间、模型、上下文窗口或 `token_usage` 变动均会改变指纹。
    fn compute_cold_account_usage_fingerprint<'a>(
        configured_window: Option<u64>,
        entries: impl IntoIterator<Item = (&'a str, &'a super::AgyColdAccountUsageKey)>,
    ) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        configured_window.hash(&mut hasher);
        for (id, key) in entries {
            id.hash(&mut hasher);
            key.hash(&mut hasher);
        }
        hasher.finish()
    }

    /// OPT-060（H-3）：零冷读计算实例级 ACP Token 统计。
    /// - 严禁对未加载会话调用 `c.turns.iter()` / `c.turns.is_empty()`；
    /// - 已驻留内存的热会话直接基于 `loaded_arc()` 计算；
    /// - 未驻留冷会话先查专属 `cold_account_usage_metrics_cache`（与含本地转录的 `cold_session_metrics_cache` 隔离），
    ///   未命中时仅经 `load_cold_working_turns`（`load_session_turns_unhydrated`，物理 0 次触碰 `session_item_outputs`、
    ///   0 次写入 `TurnSlot`）算完轻量指标后立即丢弃临时轮次并写入缓存；
    /// - 全冷会话且指纹一致时 O(1) 复用 `account_usage_token_stats_cache`。
    async fn compute_instance_account_usage_tokens(
        &self,
        inst_id: &str,
        configured_window: Option<u64>,
    ) -> Value {
        struct SessionUsageWork {
            id: String,
            loaded: Option<crate::turn_cache::SharedTurnVec>,
            updated_at: u64,
            model: String,
            token_usage: Value,
            cold_key: super::AgyColdAccountUsageKey,
        }
        let mut items: Vec<SessionUsageWork> = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .values()
                .filter(|c| !c.deleted && c.config.instance_id() == inst_id)
                .map(|c| {
                    let content_generation = self.session_store.expected_content_generation(&c.id);
                    let token_usage_sig = serde_json::to_string(&c.token_usage).unwrap_or_default();
                    SessionUsageWork {
                        id: c.id.clone(),
                        loaded: c.turns.loaded_arc(),
                        updated_at: c.updated_at,
                        model: c.model.clone(),
                        token_usage: c.token_usage.clone(),
                        cold_key: super::AgyColdAccountUsageKey {
                            content_generation,
                            updated_at: c.updated_at,
                            model: c.model.clone(),
                            configured_context_window: configured_window,
                            token_usage_sig,
                        },
                    }
                })
                .collect()
        };
        items.sort_by(|a, b| a.id.cmp(&b.id));

        let all_cold = items.iter().all(|it| it.loaded.is_none());
        let start_fp = all_cold.then(|| {
            Self::compute_cold_account_usage_fingerprint(
                configured_window,
                items.iter().map(|it| (it.id.as_str(), &it.cold_key)),
            )
        });
        if let Some(fp) = start_fp
            && let Some(cached) = self
                .account_usage_token_stats_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(inst_id)
                .filter(|(cached_fp, _)| *cached_fp == fp)
                .map(|(_, stats)| stats.clone())
        {
            return cached;
        }

        let mut per_session = BTreeMap::new();
        let mut all_cold_storable = all_cold;
        for item in &items {
            if let Some(loaded) = &item.loaded {
                // 实例级累计统计跳过 `_agyInheritedHistory` 继承前缀，避免源会话历史 Token 在每个分支会话中被重复累计；
                // 尚未产生自有新轮次的分支会话（全部轮次均为继承历史）直接跳过，避免 `Value::Null` 污染整个实例的 `totalIncomplete`。
                let own_turns: Vec<&Value> = loaded
                    .iter()
                    .map(Arc::as_ref)
                    .filter(|t| !is_inherited_turn(t))
                    .collect();
                if own_turns.is_empty() && !loaded.is_empty() {
                    continue;
                }
                let effective_usage = projection::apply_configured_context_window(
                    &item.token_usage,
                    &item.model,
                    configured_window,
                );
                let metrics = projection::compute_session_metrics(
                    &own_turns,
                    &effective_usage,
                    &item.model,
                    now_ms(),
                );
                per_session.insert(item.id.clone(), metrics);
                continue;
            }

            if let Some(cached_opt) = self.lookup_cold_account_usage_cache(&item.id, &item.cold_key)
            {
                if let Some(metrics) = cached_opt {
                    per_session.insert(item.id.clone(), metrics);
                }
                continue;
            }

            let (working_turns, cacheable) = self.load_cold_working_turns(&item.id).await;
            if !cacheable
                && working_turns.is_empty()
                && self
                    .saved
                    .read_snapshot()
                    .conversations
                    .get(&item.id)
                    .is_none_or(|c| c.deleted)
            {
                all_cold_storable = false;
                continue;
            }
            let computed = {
                let own_turns: Vec<&Value> = working_turns
                    .iter()
                    .map(Arc::as_ref)
                    .filter(|t| !is_inherited_turn(t))
                    .collect();
                if own_turns.is_empty() && !working_turns.is_empty() {
                    None
                } else {
                    let effective_usage = projection::apply_configured_context_window(
                        &item.token_usage,
                        &item.model,
                        configured_window,
                    );
                    Some(projection::compute_session_metrics(
                        &own_turns,
                        &effective_usage,
                        &item.model,
                        now_ms(),
                    ))
                }
            };
            drop(working_turns);

            let storable = cacheable
                && self
                    .saved
                    .read_snapshot()
                    .conversations
                    .get(&item.id)
                    .is_some_and(|cur| {
                        !cur.deleted
                            && cur.turns.loaded_arc().is_none()
                            && !cur.active()
                            && !cur.compacting()
                            && cur.updated_at == item.updated_at
                            && cur.model == item.model
                            && cur.token_usage == item.token_usage
                    })
                && self.session_store.expected_content_generation(&item.id)
                    == item.cold_key.content_generation
                && self.configured_context_window(inst_id) == configured_window;
            if storable {
                self.store_cold_account_usage_cache(
                    &item.id,
                    item.cold_key.clone(),
                    computed.clone(),
                );
            } else {
                all_cold_storable = false;
            }
            if let Some(metrics) = computed {
                per_session.insert(item.id.clone(), metrics);
            }
        }

        let token_stats = projection::aggregate_instance_acp_tokens(&per_session);
        if let Some(fp) = start_fp.filter(|_| all_cold_storable) {
            let current_matches = {
                let saved = self.saved.read_snapshot();
                let mut current_keys: Vec<(String, super::AgyColdAccountUsageKey)> = Vec::new();
                let mut still_all_cold = true;
                for c in saved
                    .conversations
                    .values()
                    .filter(|c| !c.deleted && c.config.instance_id() == inst_id)
                {
                    if c.turns.loaded_arc().is_some() || c.active() || c.compacting() {
                        still_all_cold = false;
                        break;
                    }
                    current_keys.push((
                        c.id.clone(),
                        super::AgyColdAccountUsageKey {
                            content_generation: self
                                .session_store
                                .expected_content_generation(&c.id),
                            updated_at: c.updated_at,
                            model: c.model.clone(),
                            configured_context_window: configured_window,
                            token_usage_sig: serde_json::to_string(&c.token_usage)
                                .unwrap_or_default(),
                        },
                    ));
                }
                if still_all_cold && self.configured_context_window(inst_id) == configured_window {
                    current_keys.sort_by(|a, b| a.0.cmp(&b.0));
                    Self::compute_cold_account_usage_fingerprint(
                        configured_window,
                        current_keys.iter().map(|(id, k)| (id.as_str(), k)),
                    ) == fp
                } else {
                    false
                }
            };
            if current_matches {
                let mut cache = self
                    .account_usage_token_stats_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if cache.len() >= 64 && !cache.contains_key(inst_id) {
                    cache.clear();
                }
                cache.insert(inst_id.to_owned(), (fp, token_stats.clone()));
            }
        }
        token_stats
    }

    /// 严格通过 ACP 获取 Antigravity 实例的官方订阅等级、CLI 版本、认证状态与 ACP 会话 Token 统计。
    ///
    /// 重要约束：官方 `agy acp` 协议不提供 5h/7d 剩余额度百分比、重置时间及 Google 账号邮箱，
    /// 因此本接口如实返回 `quotaPercentSupported: false` 与 `accountEmailSupported: false`，绝不绕过 CLI 窃取凭据。
    pub(crate) async fn account_usage(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
    ) -> anyhow::Result<Value> {
        crate::instances::validate_instance_env_config(&config)?;
        let inst_id = config.instance_id();
        let inst_label = crate::instances::label("antigravity", &config.distribution, &config.user);

        let cached_usage = self
            .usage_cache
            .lock()
            .await
            .get(&inst_id)
            .filter(|entry| entry.at.elapsed() < USAGE_TTL)
            .cloned();
        if cached_usage.is_none() && !allow_probe {
            return Ok(json!({
                "ok": true,
                "backend": "antigravity",
                "instanceId": inst_id,
                "usage": Value::Null,
            }));
        }

        // 聚合该实例所有会话通过 ACP usage_update / PromptResponse 采集的真实 Token 统计（OPT-060：冷会话零解压零水合）。
        let configured_window = self.configured_context_window(&inst_id);
        let token_stats = self
            .compute_instance_account_usage_tokens(&inst_id, configured_window)
            .await;

        if let Some(cached) = cached_usage {
            let mut response = cached.response;
            response["usage"]["sessionTokens"] = json!({
                "sessionCount": token_stats["sessions"],
                "totalTokens": token_stats["totalTokens"],
                "inputTokens": token_stats["inputTokens"],
                "outputTokens": token_stats["outputTokens"],
                "cachedInputTokens": token_stats["cachedInputTokens"],
                "reasoningTokens": token_stats["reasoningTokens"],
            });
            response["usage"]["acpSessionTokens"] = token_stats;
            return Ok(response);
        }

        let probe_result = self
            .probe_catalog_with_options(&config, "", false, false)
            .await;
        let now = now_ms();
        let response = match probe_result {
            Ok((catalog, _)) => {
                let tier = catalog.tier.clone();
                let tier_name = tier.as_ref().and_then(|t| t["name"].as_str()).unwrap_or("");
                let tier_id = tier.as_ref().and_then(|t| t["id"].as_str()).unwrap_or("");
                let agent_version = catalog.agent_info["version"].as_str().unwrap_or("");
                json!({
                    "ok": true,
                    "backend": "antigravity",
                    "instanceId": inst_id,
                    "instanceLabel": inst_label,
                    "usage": {
                        "source": "antigravity-acp",
                        "observedAtMs": now,
                        "authenticated": true,
                        "authRequired": false,
                        "instanceLabel": inst_label,
                        "tierName": if !tier_name.is_empty() { json!(tier_name) } else { Value::Null },
                        "tierId": if !tier_id.is_empty() { json!(tier_id) } else { Value::Null },
                        "subscriptionTier": tier,
                        "subscriptionType": if !tier_name.is_empty() { json!(tier_name) } else { Value::Null },
                        "subscriptionTierId": if !tier_id.is_empty() { json!(tier_id) } else { Value::Null },
                        "agentVersion": if !agent_version.is_empty() { json!(agent_version) } else { Value::Null },
                        "agentInfo": catalog.agent_info,
                        "sessionTokens": {
                            "sessionCount": token_stats["sessions"],
                            "totalTokens": token_stats["totalTokens"],
                            "inputTokens": token_stats["inputTokens"],
                            "outputTokens": token_stats["outputTokens"],
                            "cachedInputTokens": token_stats["cachedInputTokens"],
                            "reasoningTokens": token_stats["reasoningTokens"],
                        },
                        "acpSessionTokens": token_stats,
                        "quotaPercentSupported": false,
                        "accountEmailSupported": false,
                        "acpLimitationNote": "官方 Antigravity ACP 协议暂未开放 5 小时 / 7 天剩余额度百分比、重置时间与账号邮箱接口，此处仅展示 ACP 官方返回的订阅等级与会话 Token 用量。",
                    }
                })
            }
            Err(failure) => {
                let message = failure.to_string();
                let auth_required = acp::needs_login(&failure);
                json!({
                    "ok": true,
                    "backend": "antigravity",
                    "instanceId": inst_id,
                    "instanceLabel": inst_label,
                    "usage": {
                        "source": "antigravity-acp",
                        "observedAtMs": now,
                        "authenticated": false,
                        "authRequired": auth_required,
                        "authMessage": message,
                        "instanceLabel": inst_label,
                        "error": message,
                        "sessionTokens": {
                            "sessionCount": token_stats["sessions"],
                            "totalTokens": token_stats["totalTokens"],
                            "inputTokens": token_stats["inputTokens"],
                            "outputTokens": token_stats["outputTokens"],
                            "cachedInputTokens": token_stats["cachedInputTokens"],
                            "reasoningTokens": token_stats["reasoningTokens"],
                        },
                        "acpSessionTokens": token_stats,
                        "quotaPercentSupported": false,
                        "accountEmailSupported": false,
                        "acpLimitationNote": "官方 Antigravity ACP 协议暂未开放 5 小时 / 7 天剩余额度百分比、重置时间与账号邮箱接口。",
                    }
                })
            }
        };
        self.usage_cache.lock().await.insert(
            inst_id,
            CachedUsage {
                at: Instant::now(),
                response: response.clone(),
            },
        );
        Ok(response)
    }

    pub(crate) async fn session_account_usage(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
    ) -> anyhow::Result<Value> {
        let parent = subagents::parse_id(id).map(|(parent, _)| parent);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        self.account_usage(c.config, allow_probe).await
    }

    pub(crate) async fn session_metrics(&self, id: &str) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return Ok(Value::Null);
        }
        let c = self.conversation(id).await?;
        // OPT-046：15s sessionMetrics 后台轮询对 Stopped WSL 严禁触发 9P 目录扫描，跳过 root 直接复用既有存储指标。
        let root = if !c.config.is_local() && !self.is_wsl_running(&c.config.distribution).await {
            None
        } else {
            self.resolve_gemini_root(&c.config).await
        };
        self.session_metrics_from_root(c, root).await
    }

    /// OPT-055（RW-1）：冷会话经 SQLite 只读轻量查询加载局部临时轮次供统计计算
    /// （物理零触碰/零解压 `session_item_outputs` 大工具输出表，绝不写回 `TurnSlot` 或污染 `BoundedTurnCache`）；
    /// 返回 `(working_turns, cacheable)`，仅来自已对齐 SQLite 的可靠结果允许写入冷统计缓存。
    async fn load_cold_working_turns(&self, id: &str) -> (Vec<Arc<Value>>, bool) {
        match self
            .session_store
            .load_cold_turns_unhydrated_if_fresh(id, || self.export_session_store_snapshot(id))
            .await
        {
            crate::session_store_bridge::ColdTurnsLoadResult::Memory(turns) => {
                (turns.as_ref().clone(), false)
            }
            crate::session_store_bridge::ColdTurnsLoadResult::Sqlite(turns) => {
                (turns.into_iter().map(Arc::new).collect(), true)
            }
            crate::session_store_bridge::ColdTurnsLoadResult::Deleted
            | crate::session_store_bridge::ColdTurnsLoadResult::Unavailable => (Vec::new(), false),
        }
    }

    fn build_cold_metrics_key(
        c: &Conversation,
        content_generation: u64,
        configured_context_window: Option<u64>,
        root: Option<&PathBuf>,
        transcript_file: Option<(PathBuf, u64, u64)>,
    ) -> super::AgyColdMetricsKey {
        super::AgyColdMetricsKey {
            native_id: c.native_id.clone(),
            updated_at: c.updated_at,
            content_generation,
            local_transcript_mtime_ms: c.local_transcript_mtime_ms,
            local_transcript_len: c.local_transcript_len,
            local_projection_version: c.local_projection_version,
            history_loaded: c.history_loaded,
            edit_history_head: c.edit_history_head.clone(),
            model: c.model.clone(),
            configured_context_window,
            rewound_transcript_len: c.rewound_transcript_len,
            root_path: root.cloned(),
            transcript_file,
            token_usage_sig: serde_json::to_string(&c.token_usage).unwrap_or_default(),
        }
    }

    fn lookup_cold_metrics_cache(&self, id: &str, key: &super::AgyColdMetricsKey) -> Option<Value> {
        let mut metrics = self
            .cold_session_metrics_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|(cached_key, _)| cached_key == key)
            .map(|(_, metrics)| metrics.clone())?;
        // OPT-055（RW-1 / A1+B1）：命中冷缓存后必须按实时墙钟刷新 `cacheRemainingMs`，
        // 避免 Gemini 15 分钟提示词缓存倒计时在空闲轮询期间永久冻结。
        if let Some(expires_at) = metrics["cacheExpiresAtMs"].as_u64() {
            metrics["cacheRemainingMs"] = json!(expires_at.saturating_sub(now_ms()));
        }
        Some(metrics)
    }

    fn store_cold_metrics_cache(&self, id: &str, key: super::AgyColdMetricsKey, metrics: &Value) {
        let mut cache = self
            .cold_session_metrics_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 256 && !cache.contains_key(id) {
            cache.clear();
        }
        cache.insert(id.to_owned(), (key, metrics.clone()));
    }

    /// OPT-055（RW-1 / A4）：区分“无转录文件”（`Some(None)`）与“瞬时权限/I/O 错误”（`None`），
    /// 绝不吞错映射为无转录态以免绕过错误上报或误命中旧无转录缓存。
    pub(super) async fn probe_cold_transcript_meta(
        &self,
        root: Option<&PathBuf>,
        native_id: &str,
    ) -> Option<Option<(PathBuf, u64, u64)>> {
        let Some(root_probe) = root.cloned() else {
            return Some(None);
        };
        if crate::wsl_gateway::guard_wsl_unc_path(
            &root_probe,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_err()
        {
            return Some(None);
        }
        let native_probe = native_id.to_owned();
        tokio::task::spawn_blocking(move || {
            local_store::find_metrics_transcript_file_checked(&root_probe, &native_probe)
        })
        .await
        .ok()
        .and_then(Result::ok)
    }

    fn cold_metrics_cache_key_if_storable(
        &self,
        c: &Conversation,
        current: &Conversation,
        start_content_gen: u64,
        configured_window: Option<u64>,
        root: Option<&PathBuf>,
        cold_transcript_file: Option<(PathBuf, u64, u64)>,
    ) -> Option<super::AgyColdMetricsKey> {
        if !(current.turns.loaded_arc().is_none()
            && !current.active()
            && !current.compacting()
            && current.passive_wakeup.turn_id().is_none()
            && current.updated_at == c.updated_at
            && current.local_transcript_mtime_ms == c.local_transcript_mtime_ms
            && current.local_transcript_len == c.local_transcript_len
            && current.local_projection_version == c.local_projection_version
            && current.history_loaded == c.history_loaded
            && current.model == c.model
            && current.rewound_transcript_len == c.rewound_transcript_len
            && current.token_usage == c.token_usage
            && self.session_store.expected_content_generation(&c.id) == start_content_gen
            && self.configured_context_window(&c.config.instance_id()) == configured_window)
        {
            return None;
        }
        Some(Self::build_cold_metrics_key(
            current,
            start_content_gen,
            configured_window,
            root,
            cold_transcript_file,
        ))
    }

    async fn guard_metrics_root(root: Option<PathBuf>) -> Option<PathBuf> {
        let candidate = root?;
        crate::wsl_gateway::guard_wsl_unc_path(
            &candidate,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .ok()
        .map(|()| candidate)
    }

    pub(super) async fn session_metrics_from_root(
        &self,
        mut c: Conversation,
        root: Option<PathBuf>,
    ) -> anyhow::Result<Value> {
        // 与其他实例共用 2 秒刷新：执行中只读当前会话追加的统计记录，不同步正文、不取得发送锁。
        // OPT-055（RW-1）：仅检查已驻留内存的 `loaded_arc()`，绝不调 `c.turns.last()` 唤醒冷会话缓存槽；
        // 非活跃冷会话先做带错误感知的轻量转录文件 `stat` 并查有界结果缓存，命中时 0 次 SQLite 查询、0 次转录全文解析。
        let loaded_turns = c.turns.loaded_arc();
        let configured_window = self.configured_context_window(&c.config.instance_id());
        let start_content_gen = self.session_store.expected_content_generation(&c.id);
        let mut cold_eligible = loaded_turns.is_none()
            && !c.active()
            && !c.compacting()
            && c.passive_wakeup.turn_id().is_none();
        let cold_transcript_file = if cold_eligible {
            match self
                .probe_cold_transcript_meta(root.as_ref(), &c.native_id)
                .await
            {
                Some(file_meta) => file_meta,
                None => {
                    // 磁盘/WSL 9P 瞬时 I/O 错误：跳过冷缓存，交由下方 `read_persisted` 按原契约上报错误。
                    cold_eligible = false;
                    None
                }
            }
        } else {
            None
        };
        if cold_eligible {
            let probe_key = Self::build_cold_metrics_key(
                &c,
                start_content_gen,
                configured_window,
                root.as_ref(),
                cold_transcript_file.clone(),
            );
            if let Some(cached) = self.lookup_cold_metrics_cache(&c.id, &probe_key) {
                return Ok(cached);
            }
        }
        let requested_turn = loaded_turns
            .as_deref()
            .and_then(|turns| turns.last())
            .and_then(|t| t["id"].as_str())
            .map(str::to_owned);
        // 若刚完成 `/rewind` 且原生转录文件尚未增长超过回退水位，跳过旧尾部统计避免把已回退轮次用量写回。
        let snapshot = if let Some(root) = Self::guard_metrics_root(root.clone()).await {
            let native_id = c.native_id.clone();
            let rewound_len = c.rewound_transcript_len;
            let directory = self.directory.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(min_len) = rewound_len
                    && let Some((_, _, file_len)) =
                        local_store::find_metrics_transcript_file(&root, &native_id)
                    && file_len <= min_len
                {
                    return Ok(None);
                }
                transcript_metrics::read_persisted(&root, &native_id, &directory)
            })
            .await
            .context("AGY Token 采集任务失败")?
            .context("读取或保存 AGY Token 账本失败")?
        } else {
            None
        };
        // OPT-055（RW-1）：统计计算一律在局部临时 `working_turns` 上进行；冷会话经轻量 `load_session_turns_unhydrated`
        // 只读加载临时轮次，零解压 `session_item_outputs`、绝不唤醒 `TurnSlot`，且保持热冷指标逐字段一致。
        let (mut working_turns, cold_turns_cacheable): (Vec<Arc<Value>>, bool) =
            match loaded_turns.as_deref() {
                Some(loaded) => (loaded.clone(), false),
                None => self.load_cold_working_turns(&c.id).await,
            };
        if let Some(snapshot) = &snapshot {
            // 新建空侧边或尚未完成历史回放的分支会话绝不直接回填原生父历史轮次，防止父会话速度污染侧边统计。
            if working_turns.is_empty() && !c.is_side() && c.forked_from.is_none() {
                working_turns = snapshot.turns.iter().cloned().map(Arc::new).collect();
            } else if !working_turns.is_empty() {
                sync_turn_usage_from_transcript(&mut working_turns, &snapshot.turns);
            }
        }
        // 历史编辑/新轮次在读取期间改变身份时丢弃旧快照；前端会按当前轮次立即再读。
        let mut usage_broadcast: Option<(Value, Value, String, String)> = None;
        let new_checkpoint = {
            let mut saved = self.saved.lock().await;
            let Some(current) = saved.conversations.get_mut(&c.id).filter(|current| {
                !current.deleted
                    && current.native_id == c.native_id
                    && current.edit_history_head == c.edit_history_head
            }) else {
                return Ok(Value::Null);
            };
            // 空闲、外部进程运行中，或当前尚未建立上下文基线（如原位 `/rewind` 截断老格式轮次后新轮尚无实时 `usage_update`）时，
            // 若增量尾读发现更新的末步 PLANNER_RESPONSE（且其后无更新的自动压缩），同步更新单步上下文占用并在显示口径变化时立即广播；
            // Elves 托管执行/压缩期间且已有有效 `token_usage` 时不回写，防止迟落盘的旧步骤覆盖实时 ACP usage_update。
            if let Some(snapshot) = &snapshot {
                if current.compacting() {
                    // 手动 `/compact` 期间已有磁盘上的 PLANNER_RESPONSE 必然属于压缩前旧步骤：
                    // 提前锚定 observed_usage_step 水位，防止压缩刚结束但 CHECKPOINT 尚未刷盘且存在 WSL 跨时钟超前时把旧步骤回填回圆环。
                    if let Some((step, _)) = &snapshot.last_context_usage {
                        current.observed_usage_step =
                            Some(current.observed_usage_step.unwrap_or(0).max(*step));
                    }
                } else {
                    let before = current.token_usage.clone();
                    // 同一批转录可同时包含检查点和后续请求，按步骤顺序处理后只发布一次最终值。
                    if let Some((step, at_ms)) = snapshot.context_checkpoint {
                        current.apply_context_checkpoint(step, at_ms);
                    }
                    let at = snapshot.usage["lastObservedAtMs"]
                        .as_u64()
                        .unwrap_or_default();
                    if (!current.active() || current.token_usage["last"]["totalTokens"].is_null())
                        && let Some((step, lu)) = &snapshot.last_context_usage
                        && at >= current.context_updated_at_ms
                        && (current.observed_usage_step.is_none_or(|prev| *step > prev)
                            || current.token_usage.is_null())
                    {
                        current.token_usage =
                            projection::merge_token_usage(&current.token_usage, lu, &current.model);
                        current.observed_usage_step = Some(*step);
                        current.context_updated_at_ms = at;
                    } else if !current.active()
                        && !current.token_usage["last"]["totalTokens"].is_null()
                        && let Some((step, _)) = &snapshot.last_context_usage
                    {
                        // 仅在非活跃态（已由更晚的实时 ACP usage_update 占先）时推进已观测步骤号，
                        // 避免托管执行中提前锁死水位导致转空闲后无法同步真实末步占用，也避免手动压缩前水位悬空。
                        current.observed_usage_step =
                            Some(current.observed_usage_step.unwrap_or(0).max(*step));
                    }
                    c.token_usage = current.token_usage.clone();
                    if c.token_usage != before {
                        usage_broadcast = Some((
                            before,
                            c.token_usage.clone(),
                            current.model.clone(),
                            current.config.instance_id(),
                        ));
                    }
                }
            }
            // 仅在当前托管轮已经确认所属输入时添加只读展示标记，不碰流式 items、压缩锁或发送队列。
            // 前台正在执行时复用已有增量尾读；最后一次轮询也能补到迟落盘的完成检查点。
            snapshot
                .as_ref()
                .and_then(|s| current.observe_checkpoints(&s.checkpoints))
        };
        if let Some((before, after, model, inst_id)) = usage_broadcast {
            self.publish_token_usage_if_display_changed(&c.id, &before, &after, &model, &inst_id);
        }
        if let Some(updates) = new_checkpoint {
            // 只发布原生已完成的检查点；不推测开始，不解除其他手动压缩锁。旧网页仍可按 resync 恢复。
            let mut params = json!({"threadId":c.id,"reason":"antigravity_checkpoint"});
            if !updates.is_empty() && updates.len() <= 32 {
                params["transcriptUpdates"] = json!(updates);
            }
            self.publish(json!({"method":"remote/resync","params":params}));
        }
        let effective_usage = projection::apply_configured_context_window(
            &c.token_usage,
            &c.model,
            configured_window,
        );
        let passive = c
            .passive_wakeup
            .turn_id()
            .zip(c.passive_wakeup.started_at_ms);
        let mut metrics = projection::compute_session_metrics_with_passive(
            &working_turns,
            &effective_usage,
            &c.model,
            now_ms(),
            passive,
        );
        if metrics.is_object() {
            // 本轮第一个已完成请求即可结算，不等待 ACP prompt 结束；只复用已有轮次归属，不扫描其他实例。
            // Windows 下对 WSL 活跃 WAL 会话库经目标 WSL 内无窗口 python3 只读查询，避免跨 9P 无法取 SQLite 锁。
            if let (Some(root), Some(s)) = (root.as_ref(), snapshot.as_ref()) {
                let side_fork_guard = c
                    .side
                    .as_ref()
                    .map(|side| (side.fork_parent_latest_turn_ms, side.forked_at_ms));
                let session = super::request_timing::session_witnesses_with_guard(
                    &working_turns,
                    s,
                    side_fork_guard,
                );
                if !session.turns.is_empty() {
                    match super::request_timing::read_session_for_config(
                        &c.config,
                        root,
                        &c.native_id,
                        &session,
                    )
                    .await
                    {
                        super::request_timing::TimingRead::Ok(timing) => {
                            // 大转录首次补扫尚未完整覆盖有效分支（!s.complete）时，只应用本轮速度，
                            // 避免将局部尾部 8 MiB 轮次冒充全会话平均速度。
                            if s.complete {
                                timing.apply(&mut metrics);
                            } else {
                                timing.apply_current_only(&mut metrics);
                            }
                        }
                        super::request_timing::TimingRead::Unavailable => {
                            // 读库瞬态不可用（如 WAL/SHM 切换瞬间、跨提交重试或 WSL 探针超时）不等于“已确认无计时”，
                            // 标记后交由前端在同轮未回退前提下保留上次已确认速度，避免速度瞬间闪隐。
                            metrics["requestTimingUnavailable"] = json!(true);
                        }
                    }
                }
            }
            let usage = snapshot
                .as_ref()
                .filter(|s| s.complete)
                .map(|s| reconciled_session_usage(&working_turns, s));
            if let Some((usage, total)) =
                usage.and_then(|u| transcript_metrics::total(&u).map(|n| (u, n)))
            {
                // UI-002：累计以完整有效分支为底，仅在同一输入范围有证据时覆盖实时回执；
                // 不再对整会话取 max，回退及日志补正都允许累计下降。
                metrics["totalTokens"] = json!(total);
                if let Some(obj) = metrics.as_object_mut() {
                    obj.remove("totalIncomplete");
                }
                metrics["sessionTokens"] = json!({
                    "inputTokens":usage["inputTokens"],"outputTokens":usage["outputTokens"],
                    "cachedInputTokens":usage["cachedReadTokens"],"reasoningTokens":usage["thoughtTokens"],
                });
                transcript_metrics::attach_usage_bill(&mut metrics, &usage);
            } else {
                metrics["totalTokens"] = Value::Null;
                metrics["totalIncomplete"] = json!(true);
                if let Some(obj) = metrics.as_object_mut() {
                    obj.remove("sessionTokens");
                }
                crate::session_metrics_cost::attach_session(&mut metrics, Value::Null, false);
            }
        }
        // 本地库读取不持发送锁；读取中若换轮、回退或换原生会话，则不用迟到的结果覆盖新轮。
        // OPT-055（RW-1）：改用 `current.turns.loaded_arc()` 避免在收尾校验唤醒冷会话；
        // 请求首尾均已加载正文时核对末轮 ID，非活跃稳定冷会话校验通过且无瞬态降级时写入有界结果缓存。
        let cache_key_to_store = {
            let snap = self.saved.read_snapshot();
            let Some(current) = snap.conversations.get(&c.id).filter(|current| {
                let current_loaded = current.turns.loaded_arc();
                let turn_matches = match (&loaded_turns, &current_loaded) {
                    (Some(_), Some(cur_turns)) => {
                        cur_turns.last().and_then(|t| t["id"].as_str()) == requested_turn.as_deref()
                    }
                    _ => true,
                };
                !current.deleted
                    && current.native_id == c.native_id
                    && current.edit_history_head == c.edit_history_head
                    && current.active_turn_id == c.active_turn_id
                    && turn_matches
            }) else {
                return Ok(Value::Null);
            };
            if cold_eligible
                && cold_turns_cacheable
                && metrics.is_object()
                && metrics["requestTimingUnavailable"] != true
                && snapshot.as_ref().is_none_or(|s| s.complete)
            {
                self.cold_metrics_cache_key_if_storable(
                    &c,
                    current,
                    start_content_gen,
                    configured_window,
                    root.as_ref(),
                    cold_transcript_file,
                )
            } else {
                None
            }
        };
        if let Some(store_key) = cache_key_to_store {
            self.store_cold_metrics_cache(&c.id, store_key, &metrics);
        }
        Ok(metrics)
    }

    /// 返回 Antigravity 会话所属实例的运行环境配置，供本机桌面客户端启动纯 `agy` 首次引导终端（不绑定会话、不抢占锁）。
    pub(crate) async fn onboarding_config(&self, id: &str) -> anyhow::Result<acp::EnvConfig> {
        let c = self.conversation(id).await?;
        if c.deleted {
            return Err(error(404, "Antigravity 会话不存在或已删除"));
        }
        crate::instances::validate_instance_env_config(&c.config)
            .map_err(|err| error(409, format!("Antigravity 实例配置无效：{err}")))?;
        Ok(c.config)
    }

    /// “在终端 / WSL 打开”所需的 Antigravity 启动参数与实时占用状态；只读核对，不关闭任何进程。
    pub(crate) async fn open_in_session(
        self: &Arc<Self>,
        id: &str,
        prepare_launch: bool,
    ) -> anyhow::Result<Option<(crate::open_in::CliSession, crate::open_in::Occupancy)>> {
        use crate::open_in::{CliSession, Occupancy};
        if Self::is_subagent_id(id) {
            return Ok(None);
        }
        let c = self.conversation(id).await?;
        if c.deleted
            || !local_store::valid_native_id(&c.native_id)
            || crate::instances::validate_instance_env_config(&c.config).is_err()
        {
            return Ok(None);
        }
        // 用户要求统一实例相关 Open in 入口：本机 Antigravity 开放本机 CLI 入口，WSL Antigravity 开放 WSL 入口，
        // 均经 `agy --resume <native_id>` 进入对应会话。
        let Some(launch) = crate::open_in::build_local_or_wsl_cli_launch(
            c.config.is_local(),
            &c.config.executable,
            &c.config.distribution,
            &c.config.user,
            &c.linux_cwd,
        ) else {
            return Ok(None);
        };
        let window_title =
            crate::open_in::format_cli_window_title("Antigravity CLI", &c.title, &c.native_id);
        let inst_id = c.config.instance_id();
        let has_live_runtime = self
            .runtimes
            .lock()
            .await
            .get(&c.id)
            .is_some_and(|rt| rt.client.is_live() && rt.native_session_id == c.native_id);
        let owned_by_self = matches!(
            self.owned_sessions
                .check(Some(&c.id), &inst_id, &c.native_id),
            OwnedSessionCheck::OwnedByExempt
        );
        let has_pending_req = self
            .requests
            .lock()
            .await
            .get(&c.id)
            .is_some_and(|map| !map.is_empty());
        // 用户拍板（R26-Q1）：与 Codex 对齐，待发队列、未完成编辑与活跃 goal 均计入终端忙碌态。
        let busy = Self::is_conversation_busy_for_terminal(&c, has_pending_req);
        let occupancy = if has_live_runtime || owned_by_self {
            if busy || !has_live_runtime {
                Occupancy::HarnessBusy
            } else {
                Occupancy::HarnessIdle
            }
        } else {
            match self
                .probe_external_occupancy(Some(&c.id), &c.config, &c.native_id, false, "open_in")
                .await
            {
                ExternalOccupancy::Occupied => Occupancy::External,
                ExternalOccupancy::Free => {
                    if busy {
                        Occupancy::HarnessBusy
                    } else {
                        Occupancy::Free
                    }
                }
                ExternalOccupancy::Unknown => {
                    return Err(error(409, "无法确认 Antigravity 会话占用状态，请稍后重试"));
                }
            }
        };
        let mut arguments = vec!["--resume".into(), c.native_id];
        if prepare_launch {
            // 用户要求恢复当前会话权限。交互式 agy 的默认模式不传 --mode，
            // 只有明确选择无限制才跳过审批，不能把 auto 当作无限制。
            match c.permission_mode.as_deref() {
                None | Some("default") => {}
                Some(mode @ ("accept-edits" | "auto")) => {
                    arguments.extend(["--mode".into(), mode.to_owned()])
                }
                Some("bypassPermissions") => {
                    arguments.push("--dangerously-skip-permissions".into())
                }
                Some(_) => return Err(error(409, "Antigravity 会话权限模式无效")),
            }
        }
        Ok(Some((
            CliSession {
                backend: "antigravity",
                instance_id: inst_id,
                launch,
                arguments,
                window_title,
            },
            occupancy,
        )))
    }

    fn is_conversation_busy_for_terminal(c: &Conversation, has_pending_req: bool) -> bool {
        has_pending_req
            || c.active()
            || c.compacting()
            || c.goal["status"] == "active"
            || !c.remote_queue.messages.is_empty()
            || c.remote_queue
                .edits
                .values()
                .any(|edit| edit.state == "editing")
    }

    /// 用户确认关闭 Elves 对当前 Antigravity 会话的占用后，优雅执行 `session/close` 并解绑共享宿主，
    /// 释放 `presence/<native_id>.lock` 以便终端内 `agy --resume` 顺利接手。
    pub(crate) async fn release_for_terminal(self: &Arc<Self>, id: &str) -> anyhow::Result<()> {
        let lock = self.lock(id).await;
        let _guard = lock.lock().await;
        let c = self.conversation(id).await?;
        let inst_id = c.config.instance_id();
        let has_pending_req = self
            .requests
            .lock()
            .await
            .get(id)
            .is_some_and(|map| !map.is_empty());
        // 用户拍板（R26-Q1）：外部占用探测返回 Unknown 时必须 Fail-Closed 返回 409 拒绝，
        // 且待发队列/未完成编辑/活跃 goal 均禁止释放占用。
        let external = self
            .probe_external_occupancy(Some(id), &c.config, &c.native_id, true, "open_in_release")
            .await;
        if external == ExternalOccupancy::Unknown {
            return Err(error(409, "无法确认 Antigravity 会话占用状态，请稍后重试"));
        }
        crate::open_in::ensure_terminal_release_allowed(
            external == ExternalOccupancy::Occupied,
            Self::is_conversation_busy_for_terminal(&c, has_pending_req),
        )?;
        let removed = {
            let mut runtimes = self.runtimes.lock().await;
            if runtimes.contains_key(id) {
                self.remove_runtime_with_closing_lease(
                    &mut runtimes,
                    id,
                    &inst_id,
                    None,
                    "open_in_release",
                )
            } else {
                None
            }
        };
        if let Some((rt, closing_lease)) = removed {
            spawn_close_runtime_with_lease(
                self.acp_pool.clone(),
                rt,
                closing_lease,
                CloseRuntimeMode::IdleForMaintenanceOrDeletion {
                    fail_on_session_close_err: true,
                },
            )
            .await
            .map_err(|err| error(503, format!("关闭空闲原生连接任务异常中断：{err}")))??;
        }
        let _ = self
            .acp_pool
            .close_hosts_for_native_if_idle(&inst_id, &[c.native_id.clone()], false)
            .await;
        self.invalidate_read_occupancy_cache(&inst_id, &c.native_id);
        Ok(())
    }

    pub(crate) async fn related_threads(&self, id: &str) -> anyhow::Result<Value> {
        self.related_threads_impl(id, None).await
    }

    pub(crate) async fn queue(&self, id: &str) -> anyhow::Result<Value> {
        // 用户拍板（R26-Q2）：与 Claude 对齐，子智能体查询队列前须先校验父会话存在（不存在/已删返 404）。
        if let Some((parent, _)) = subagents::parse_id(id) {
            self.conversation(&parent).await?;
            return Ok(crate::queue_input::empty_queue_snapshot(id, &self.epoch));
        }
        let c = self.conversation(id).await?;
        Ok(c.remote_queue.snapshot(id, &self.epoch))
    }

    pub(crate) async fn queue_edit_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 会话 ID")?;
        let edit_id = payload["editId"].as_str().context("缺少编辑 ID")?;
        let c = self.conversation(id).await?;
        let mut state = c.remote_queue.snapshot(id, &self.epoch);
        state["editId"] = json!(edit_id);
        state["operationPending"] = json!(false);
        if let Some(edit) = c.remote_queue.edits.get(edit_id) {
            state["messageId"] = json!(edit.original.id);
            state["editState"] = json!(edit.state);
            state["operationFingerprint"] = json!(edit.fingerprint);
            state["canResume"] = json!(edit.state == "editing");
            state["canDismiss"] = json!(edit.state != "editing");
            state["message"] = if edit.state == "editing" {
                edit.original.view(c.remote_queue.paused)
            } else {
                Value::Null
            };
            state["result"] = edit.result.clone();
            return Ok(state);
        }
        state["editState"] = json!("missing");
        state["operationFingerprint"] = Value::Null;
        state["canResume"] = json!(false);
        state["canDismiss"] = json!(true);
        state["message"] = Value::Null;
        state["result"] = Value::Null;
        Ok(state)
    }

    /// 从按时间升序排列的轮次切片中逆序查找指定 `client_id` 的原生送达或拒绝证据（热/冷两分支共用）。
    fn find_queue_send_evidence<T: std::borrow::Borrow<Value>>(
        id: &str,
        client_id: &str,
        turns: &[T],
    ) -> (Option<Value>, Option<Value>) {
        // 原生用户项才表示送达；本地轮次、投递中的队列和未知结果都不能解除回执锁。
        let mut rejection = None;
        let mut delivered_reply: Option<Value> = None;
        for turn_ref in turns.iter().rev() {
            let turn = turn_ref.borrow();
            if let Some(item) = turn["items"].as_array().and_then(|items| {
                items.iter().find(|i| {
                    i["type"] == "userMessage"
                        && i["clientId"] == client_id
                        && i["remotePendingInput"] != true
                })
            }) {
                let mut reply = json!({
                    "ok": true,
                    "threadId": id,
                    "clientUserMessageId": client_id,
                    "state": "delivered",
                    "confirmed": true,
                    "deliveryState": "accepted",
                    "turnId": turn["id"],
                    "messageId": item["id"]
                });
                let sent_at = item["sentAtMs"]
                    .as_u64()
                    .or_else(|| turn["turnStartedAtMs"].as_u64())
                    .unwrap_or(0);
                let pending_steering = item["pendingSteering"] == true;
                elves_protocol_types::apply_steering_receipt_fields(
                    &mut reply,
                    client_id,
                    turn["id"].as_str(),
                    sent_at,
                    pending_steering,
                );
                delivered_reply = Some(reply);
                break;
            }
            if elves_protocol_types::TurnRef::new(turn).rejected_input_id() == Some(client_id)
                && turn["error"]["source"] == "antigravity"
            {
                rejection.get_or_insert(turn["error"].clone());
            }
        }
        (delivered_reply, rejection)
    }

    /// OPT-055（RW-2）：冷会话按 `page.start_index` 分页游标循环从最新轮向第 0 轮回溯查找原生送达/拒绝证据，
    /// 绝不触碰 `session_item_outputs` 与 `TurnSlot`，并与热会话 `turns.iter().rev()` 保持 100% 逆序语义等价。
    async fn find_cold_queue_send_evidence(
        &self,
        id: &str,
        client_id: &str,
    ) -> (Option<Value>, Option<Value>) {
        match self
            .session_store
            .resolve_fresh_read_source(id, None, || self.export_session_store_snapshot(id))
            .await
        {
            Ok(crate::session_store_bridge::FreshReadSource::Memory(mem)) => {
                return Self::find_queue_send_evidence(id, client_id, &mem.turns);
            }
            Ok(crate::session_store_bridge::FreshReadSource::Sqlite) => {}
            Ok(crate::session_store_bridge::FreshReadSource::Deleted)
            | Ok(crate::session_store_bridge::FreshReadSource::Syncing)
            | Err(_) => return (None, None),
        }
        let mut cursor: Option<usize> = None;
        let mut page_limit = 20usize;
        let mut retried_out_of_range = false;
        let mut delivered_reply: Option<Value> = None;
        let mut rejection: Option<Value> = None;
        loop {
            let Ok(page) = self
                .session_store
                .query_history_page(id.to_owned(), cursor, page_limit, false)
                .await
            else {
                break;
            };
            if page.cursor_out_of_range && !retried_out_of_range {
                cursor = None;
                page_limit = 20;
                retried_out_of_range = true;
                continue;
            }
            if page.turns_desc.is_empty() {
                break;
            }
            let page_asc: Vec<Value> = page
                .turns_desc
                .into_iter()
                .rev()
                .map(elves_session_store::StoredTurn::into_internal_turn)
                .collect();
            let (page_delivered, page_rejection) =
                Self::find_queue_send_evidence(id, client_id, &page_asc);
            if let Some(reply) = page_delivered {
                delivered_reply = Some(reply);
                break;
            }
            if let Some(err) = page_rejection {
                rejection.get_or_insert(err);
            }
            if page.start_index == 0 || cursor.is_some_and(|prev| page.start_index >= prev) {
                break;
            }
            cursor = Some(page.start_index);
            page_limit = 50;
        }
        (delivered_reply, rejection)
    }

    pub(crate) async fn queue_send_state(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Antigravity 会话 ID")?;
        let client_id = payload["clientUserMessageId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| error(400, "缺少客户端消息标识"))?;
        let (loaded_turns, has_unknown_entry, fallback_state) = {
            let saved = self.saved.read_snapshot();
            let c = saved
                .conversations
                .get(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            let loaded_turns = c.turns.loaded_arc();
            let has_unknown_entry = c
                .remote_queue
                .messages
                .iter()
                .any(|m| m.id == client_id && m.state == "unknown");
            let queued = c.remote_queue.messages.iter().any(|m| {
                !m.compact
                    && !m.direct
                    && m.id == client_id
                    && matches!(m.state.as_str(), "" | "queued" | "paused" | "editing")
            });
            let mut state = if queued {
                c.remote_queue.snapshot(id, &self.epoch)
            } else {
                json!({"ok":true,"threadId":id})
            };
            state["clientUserMessageId"] = json!(client_id);
            state["confirmed"] = json!(queued);
            state["deliveryState"] = json!(if queued { "queued" } else { "unknown" });
            state["state"] = state["deliveryState"].clone();
            if queued {
                state["messageId"] = json!(client_id);
            }
            (loaded_turns, has_unknown_entry, state)
        };
        // OPT-003 / OPT-055（RW-2）：热会话直接在内存切片查找；冷会话按分页游标从最新轮回溯至第 0 轮，
        // 绝不唤醒 `TurnSlot` 污染 `BoundedTurnCache`，查到证据后自动核销残留 unknown 队列项防死锁。
        let (delivered_reply, rejection) = if let Some(loaded) = loaded_turns.as_deref() {
            Self::find_queue_send_evidence(id, client_id, loaded)
        } else {
            self.find_cold_queue_send_evidence(id, client_id).await
        };
        if delivered_reply.is_some() || rejection.is_some() {
            if has_unknown_entry {
                let mut write_saved = self.saved.lock().await;
                if let Some(conv) = write_saved
                    .conversations
                    .get_mut(id)
                    .filter(|conv| conv.can_accept_runtime_write())
                {
                    let before = conv.remote_queue.messages.len();
                    conv.remote_queue.confirm_sent(client_id);
                    if conv.remote_queue.messages.len() != before {
                        let _ = self.persist_locked(&mut write_saved, None).await;
                        drop(write_saved);
                        publish_queue_changed(self.queue(id), |event| self.publish(event)).await;
                    }
                }
            }
            if let Some(reply) = delivered_reply {
                return Ok(reply);
            }
            if let Some(native) = rejection {
                let message = native["nativeMessage"]
                    .as_str()
                    .or_else(|| native["message"].as_str())
                    .filter(|text| !text.is_empty())
                    .unwrap_or("原生操作未完成");
                let status_code = native["statusCode"].as_u64().map(|v| v as u16);
                let backend_auth = native["backendAuthRequired"] == true
                    || status_code == Some(401)
                    || status_code == Some(crate::BACKEND_AUTH_REQUIRED_STATUS);
                let mut reply = json!({
                    "ok": true,
                    "threadId": id,
                    "clientUserMessageId": client_id,
                    "confirmed": false,
                    "state": "failed",
                    "deliveryState": "failed",
                    "code": if backend_auth { json!(crate::BACKEND_AUTH_REQUIRED_STATUS) } else { native["statusCode"].clone() },
                    "message": message,
                });
                if backend_auth {
                    reply["backendAuthRequired"] = json!(true);
                }
                return Ok(reply);
            }
        }
        Ok(fallback_state)
    }

    /// 定位目标 Antigravity 实例的 `~/.gemini` 本地配置与转录根目录（本机或 WSL UNC）。
    pub(super) async fn resolve_gemini_root(&self, config: &EnvConfig) -> Option<PathBuf> {
        #[cfg(test)]
        if let Some(root) = self.test_gemini_root.lock().unwrap().clone() {
            return Some(root);
        }
        if config.is_local() {
            return directories::BaseDirs::new().map(|d| d.home_dir().join(".gemini"));
        }
        let envs = crate::preferences::detect(&self.directory, false).await;
        if let Some(env) = envs.iter().find(|e| {
            crate::preferences::environment_matches_wsl(e, &config.distribution, &config.user, true)
        }) {
            let home = env.antigravity_home();
            if !home.is_empty()
                && let Ok(path) = crate::preferences::wsl_path(&config.distribution, &home)
            {
                return Some(path);
            }
        }
        let fallback_home = if config.user == "root" {
            "/root/.gemini".to_owned()
        } else if !config.user.is_empty() {
            format!("/home/{}/.gemini", config.user)
        } else {
            return None;
        };
        crate::preferences::wsl_path(&config.distribution, &fallback_home).ok()
    }
}
