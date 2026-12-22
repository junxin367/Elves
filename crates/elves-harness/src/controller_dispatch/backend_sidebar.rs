use elves_protocol_types::action::{HarnessAction, ReadAction};

use super::super::*;

impl HarnessController {
    /// Codex 主路径执行及侧栏三端实例发现、过滤与合并。
    pub(super) async fn dispatch_codex_and_sidebar(
        &self,
        action_kind: &HarnessAction,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 用户要求默认仅 Codex；旧客户端或后台读取未显式启用 Claude 时也不能启动 WSL 扫描。
        let include_claude = payload["includeClaude"] == true;
        let is_sidebar = *action_kind == HarnessAction::Read(ReadAction::Sidebar);
        // 托盘后台未读角标轮询携带 lightweight=true：仅做纯内存未读聚合，跳过全部目录发现与外部占用扫描。
        let lightweight_sidebar = is_sidebar && payload["lightweight"] == true;
        let enabled_instances = parse_enabled_instance_ids(&payload)?;
        if let Some(object) = payload.as_object_mut() {
            object.remove("instanceId");
            object.remove("enabledInstanceIds");
            object.remove("backend");
            if !lightweight_sidebar {
                object.remove("lightweight");
            }
        }
        // 未启用 Codex（包括首次没有任何实例）时只读已保存的项目元数据，不调用 app-server。
        // 旧请求未传实例列表时尊重共享开关，但不能因此替旧客户端启动额外的 WSL 发现。
        let read_codex = if !is_sidebar {
            true
        } else if let Some(ids) = &enabled_instances {
            ids.iter().any(|id| id == "codex:local")
        } else {
            let snapshot = self.engines.shared_settings().snapshot().await?;
            let settings = &snapshot["settings"];
            if settings["sessionInstances"].is_object() {
                settings["sessionInstances"]["codex:local"] == true
            } else {
                settings["sessionTypes"]["codex"] == true
            }
        };
        let mut result = if read_codex {
            send_timing::set_backend("codex");
            send_timing::set_instance_id("codex:local");
            let _codex_backend_stage = send_timing::stage("backendTotalMs");
            match self
                .call_codex_backend(action_kind.as_str(), payload, authorization)
                .await
            {
                Ok(value) => value,
                Err(failure)
                    if is_sidebar && crate::codex_service::is_cli_not_found_error(&failure) =>
                {
                    // 本机未安装 Codex CLI 时不阻断侧栏，也不伪造“Codex 项目目录暂不可用”告警，直接回退本地文件夹与已启用实例发现。
                    authorization.check().await?;
                    self.engines
                        .codex()
                        .folder_sidebar(lightweight_sidebar)
                        .await
                }
                Err(failure)
                    if is_sidebar
                        && enabled_instances.as_ref().map_or(include_claude, |ids| {
                            ids.iter().any(|id| {
                                id.starts_with("antigravity:") || id.starts_with("claude:")
                            })
                        })
                        && failure
                            .downcast_ref::<ApiError>()
                            .is_none_or(|error| error.status_code() >= 500) =>
                {
                    // 单个实例不可用不是全局断线。混合列表保留真实警告，不能把缺失的会话当作已删除。
                    authorization.check().await?;
                    let mut value = self
                        .engines
                        .codex()
                        .folder_sidebar(lightweight_sidebar)
                        .await;
                    value["complete"] = json!(false);
                    value["pinnedThreadsComplete"] = json!(false);
                    let warning = value["projectPreferencesWarning"]
                        .as_str()
                        .unwrap_or_default();
                    value["projectPreferencesWarning"] =
                        json!(format!("Codex 项目目录暂不可用：{failure}。{warning}"));
                    value
                }
                Err(failure) => return Err(failure),
            }
        } else {
            authorization.check().await?;
            self.engines
                .codex()
                .folder_sidebar(lightweight_sidebar)
                .await
        };
        instances::annotate_codex(&mut result);
        if is_sidebar {
            let projects = result["projects"].as_array().cloned().unwrap_or_default();
            result["projects"] = json!(
                self.engines
                    .codex()
                    .merge_sidebar_projects(projects, lightweight_sidebar)
                    .await
            );
        }
        if is_sidebar && let Some(ids) = &enabled_instances {
            self.merge_enabled_instances_sidebar(
                &mut result,
                ids,
                lightweight_sidebar,
                authorization,
            )
            .await;
        } else if is_sidebar && include_claude {
            // 用户要求默认仅启用 Codex；网页明确关闭 Claude 时不触发 WSL 原生会话发现。
            // 用户要求在正常列表刷新中只读发现指定 WSL 原生会话；不能复制其他服务登记文件或启动/恢复模型来“发现”。
            if lightweight_sidebar {
                self.engines
                    .claude()
                    .merge_sidebar_lightweight(&mut result)
                    .await;
            } else {
                if let Err(failure) = self.engines.claude().discover(&result).await {
                    result["claudeDiscoveryError"] =
                        json!(format!("Claude 原生会话发现暂不可用：{failure}"));
                }
                // 两种后端共用同一项目目录；在同一服务目录中合并 Claude 会话。
                self.engines.claude().merge_sidebar(&mut result).await;
            }
        }
        Ok(result)
    }

    async fn merge_enabled_instances_sidebar(
        &self,
        result: &mut Value,
        ids: &[String],
        lightweight_sidebar: bool,
        authorization: &HarnessAuthorization,
    ) {
        // 按实例筛选只改变返回列表；关闭实例不停止原生任务，也不删除会话。
        instances::filter_sidebar(result, ids);
        if lightweight_sidebar {
            self.engines
                .claude()
                .merge_sidebar_instances_lightweight(result, Some(ids))
                .await;
            self.engines
                .antigravity()
                .merge_sidebar_instances_lightweight(result, Some(ids))
                .await;
            return;
        }
        self.schedule_claude_sidebar_discovery(result, ids, authorization)
            .await;
        self.engines
            .claude()
            .merge_sidebar_instances(result, Some(ids))
            .await;
        self.schedule_antigravity_sidebar_discovery(result, ids, authorization)
            .await;
        self.engines
            .antigravity()
            .merge_sidebar_instances(result, Some(ids))
            .await;
    }

    /// 触发或回填已启用 Claude 实例的只读发现：正式运行走 SWR 异步单飞，测试构建保持同步确定性。
    async fn schedule_claude_sidebar_discovery(
        &self,
        result: &mut Value,
        ids: &[String],
        authorization: &HarnessAuthorization,
    ) {
        // 用户要求完整支持本机与 WSL Claude 识别和发现；对所有已启用 claude:* 实例执行只读发现。
        // 正式运行下对齐 Antigravity SWR 异步模型：首屏立即返回已保存 Claude 会话快照（0 外部扫盘/WSL 阻塞），
        // 后台按实例单飞并发扫描并在发现新增或状态变化时通过 `remote/sidebarChanged` 静默刷新；
        // 测试构建保留同步直跑以保证隔离集成测试断言的确定性。
        #[cfg(test)]
        {
            let _ = authorization;
            for id in ids.iter().filter(|id| id.starts_with("claude:")) {
                let outcome = async {
                    let config = self.claude_instance_config(id).await?;
                    self.engines.claude().discover_in(&config, result).await
                }
                .await;
                if let Err(failure) = outcome {
                    result["claudeDiscoveryError"] =
                        json!(format!("Claude 实例发现暂不可用：{failure}"));
                }
            }
        }
        #[cfg(not(test))]
        {
            #[derive(Default)]
            struct ClaudeDiscoveryTracker {
                in_flight: std::collections::HashSet<String>,
                last_done: HashMap<String, Instant>,
            }
            struct ClaudeDiscoveryInflightGuard {
                tracker: &'static std::sync::Mutex<ClaudeDiscoveryTracker>,
                ids: Vec<String>,
            }
            impl Drop for ClaudeDiscoveryInflightGuard {
                fn drop(&mut self) {
                    let mut guard = self
                        .tracker
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    let now = Instant::now();
                    for id in &self.ids {
                        guard.in_flight.remove(id);
                        guard.last_done.insert(id.clone(), now);
                    }
                }
            }
            static CLAUDE_DISCOVERY_TRACKER: OnceLock<std::sync::Mutex<ClaudeDiscoveryTracker>> =
                OnceLock::new();
            static CLAUDE_DISCOVERY_ERRORS: OnceLock<std::sync::Mutex<HashMap<String, String>>> =
                OnceLock::new();
            let tracker = CLAUDE_DISCOVERY_TRACKER
                .get_or_init(|| std::sync::Mutex::new(ClaudeDiscoveryTracker::default()));
            let errors_map =
                CLAUDE_DISCOVERY_ERRORS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
            let mut due_claude = Vec::new();
            {
                let mut guard = tracker.lock().unwrap_or_else(|error| error.into_inner());
                let err_guard = errors_map.lock().unwrap_or_else(|error| error.into_inner());
                for id in ids.iter().filter(|id| id.starts_with("claude:")) {
                    if let Some(failure) = err_guard.get(id) {
                        result["claudeDiscoveryError"] =
                            json!(format!("Claude 实例发现暂不可用：{failure}"));
                    }
                    // 将“真实在途”与“完成后 3 秒冷却”拆离：慢扫描超过 3 秒绝不允许第二个任务重入，
                    // 防止重入任务在 discover_in 命中 10 秒冷却返回 Ok(()) 并误擦前序失败错误。
                    let in_flight = guard.in_flight.contains(id);
                    let recently_done = guard
                        .last_done
                        .get(id)
                        .is_some_and(|at| at.elapsed() < Duration::from_secs(3));
                    if !in_flight && !recently_done {
                        guard.in_flight.insert(id.clone());
                        due_claude.push(id.clone());
                    }
                }
            }
            if !due_claude.is_empty() {
                let inflight_guard = ClaudeDiscoveryInflightGuard {
                    tracker,
                    ids: due_claude.clone(),
                };
                let controller = authorization.controller.clone();
                let sidebar_snapshot = result.clone();
                tokio::spawn(async move {
                    let _inflight_guard = inflight_guard;
                    let before_fp = controller.engines.claude().sidebar_revision_fingerprint();
                    let outcomes =
                        futures_util::future::join_all(due_claude.into_iter().map(|id| {
                            let controller = controller.clone();
                            let sidebar_snapshot = sidebar_snapshot.clone();
                            async move {
                                let outcome = async {
                                    let config = controller.claude_instance_config(&id).await?;
                                    controller
                                        .engines
                                        .claude()
                                        .discover_in_checked(&config, &sidebar_snapshot)
                                        .await
                                }
                                .await;
                                (id, outcome)
                            }
                        }))
                        .await;
                    let mut errors_changed = false;
                    {
                        let mut err_guard =
                            errors_map.lock().unwrap_or_else(|error| error.into_inner());
                        for (id, outcome) in outcomes {
                            match outcome {
                                Ok(true) => {
                                    if err_guard.remove(&id).is_some() {
                                        errors_changed = true;
                                    }
                                }
                                // 命中 10 秒退避冷却跳过时保留已有错误提示，避免 3~10 秒内假消失。
                                Ok(false) => {}
                                Err(failure) => {
                                    let message = failure.to_string();
                                    if err_guard.get(&id).map(String::as_str)
                                        != Some(message.as_str())
                                    {
                                        errors_changed = true;
                                    }
                                    err_guard.insert(id, message);
                                }
                            }
                        }
                    }
                    if errors_changed
                        || controller.engines.claude().sidebar_revision_fingerprint() != before_fp
                    {
                        controller.publish_event(json!({
                            "method": "remote/sidebarChanged",
                            "params": {"reason": "claudeDiscovery"}
                        }));
                    }
                });
            }
        }
    }

    async fn schedule_antigravity_sidebar_discovery(
        &self,
        result: &mut Value,
        ids: &[String],
        authorization: &HarnessAuthorization,
    ) {
        // 用户要求（2026-12-02）：对齐 Claude 只读发现逻辑，Antigravity 会话发现仅走本地只读索引
        // （`conversation_summaries.db`），不再冷启 `agy acp` 与 MCP；先原子抢占 in-flight 守卫，
        // 再将环境配置解析与只读扫描一并下沉至后台批量任务，彻底消除冷启动阻塞与 TOCTOU 并发重入。
        let mut due_antigravity = Vec::new();
        for id in ids.iter().filter(|id| id.starts_with("antigravity:")) {
            if self
                .engines
                .antigravity()
                .should_schedule_discovery(id)
                .await
                && let Some(guard) = self
                    .engines
                    .antigravity()
                    .try_acquire_discovery_inflight(id)
            {
                due_antigravity.push((id.clone(), guard));
            }
            if let Some(failure) = self.engines.antigravity().last_discovery_error(id).await {
                result["antigravityDiscoveryError"] =
                    json!(format!("Antigravity 实例发现暂不可用：{failure}"));
            }
        }
        if !due_antigravity.is_empty() {
            let controller = authorization.controller.clone();
            let sidebar_snapshot = result.clone();
            tokio::spawn(async move {
                controller
                    .run_antigravity_discovery_batch(due_antigravity, sidebar_snapshot)
                    .await;
            });
        }
    }

    pub(crate) async fn claude_instance_config(
        &self,
        id: &str,
    ) -> anyhow::Result<claude::WslConfig> {
        if let Some(default) = self.engines.claude().explicit_or_test_config()
            && id == default.instance_id()
        {
            return Ok(default);
        }
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| instance.id == id && instance.backend == "claude" && instance.ready)
            .ok_or_else(|| ApiError::new(409, "所选 Claude 实例暂不可用或执行接入尚未支持"))?;
        Ok(claude::WslConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    pub(crate) async fn claude_default_config(&self) -> anyhow::Result<claude::WslConfig> {
        if let Some(explicit) = self.engines.claude().explicit_config()? {
            return Ok(explicit);
        }
        let environments = preferences::detect(&self.state_dir, false).await;
        let enabled_ids = self
            .engines
            .shared_settings()
            .enabled_instance_ids_with_prefix("claude:")
            .await;
        let mut candidates: Vec<_> = instances::catalog(&environments)
            .into_iter()
            .filter(|instance| instance.backend == "claude" && instance.ready)
            .collect();
        // 优先使用共享设置中已启用的 Claude 实例；同优先级下优先本机 Windows Claude，其次 WSL Claude。
        candidates.sort_by_key(|instance| {
            (
                !enabled_ids.iter().any(|id| id == &instance.id),
                !instance.distribution.is_empty(),
            )
        });
        if let Some(instance) = candidates.into_iter().next() {
            return Ok(claude::WslConfig {
                distribution: instance.distribution,
                user: instance.user,
                executable: instance.executable,
            });
        }
        #[cfg(test)]
        if let Some(test_cfg) = self.engines.claude().explicit_or_test_config() {
            return Ok(test_cfg);
        }
        Err(ApiError::new(409, "未检测到可用的 Claude 实例（需要官方 claude CLI）").into())
    }

    /// 为 `/api/session` 提供零 `wsl.exe` 阻塞的首屏实例提示（`codexInstalled`、`claudeInstanceId`、`claudeWslDistribution`）。
    pub(crate) async fn session_bootstrap_instance_hints(
        &self,
    ) -> (bool, Option<String>, Option<String>) {
        if let Some(environments) = preferences::peek_or_local(&self.state_dir).await {
            let catalog = instances::catalog(&environments);
            let mut codex_installed = catalog
                .iter()
                .any(|item| item.id == "codex:local" && item.installed);
            #[cfg(test)]
            if self.engines.test_backend().is_some() {
                codex_installed = true;
            }
            if let Ok(Some(explicit)) = self.engines.claude().explicit_config() {
                let id = explicit.instance_id();
                let distro = (!explicit.distribution.is_empty()).then_some(explicit.distribution);
                return (codex_installed, Some(id), distro);
            }
            let enabled_ids = self
                .engines
                .shared_settings()
                .enabled_instance_ids_with_prefix("claude:")
                .await;
            let mut claude_candidates: Vec<_> = catalog
                .into_iter()
                .filter(|item| item.backend == "claude" && item.ready)
                .collect();
            claude_candidates.sort_by_key(|item| {
                (
                    !enabled_ids.iter().any(|id| id == &item.id),
                    !item.distribution.is_empty(),
                )
            });
            if let Some(chosen) = claude_candidates.into_iter().next() {
                let distro = (!chosen.distribution.is_empty()).then_some(chosen.distribution);
                return (codex_installed, Some(chosen.id), distro);
            }
            return (codex_installed, None, None);
        }
        let fallback = self.engines.claude().explicit_or_test_config();
        let id = fallback.as_ref().map(|cfg| cfg.instance_id());
        let distro =
            fallback.and_then(|cfg| (!cfg.distribution.is_empty()).then_some(cfg.distribution));
        (true, id, distro)
    }

    /// 按共享设置中已启用的 Antigravity 实例执行一次启动期纯只读会话发现预热。
    pub(crate) async fn discover_enabled_antigravity_instances(&self) {
        if self.tunnel.is_closing() {
            return;
        }
        let ids = self
            .engines
            .shared_settings()
            .enabled_instance_ids_with_prefix("antigravity:")
            .await;
        if ids.is_empty() {
            return;
        }
        let mut due = Vec::new();
        for id in ids {
            if self
                .engines
                .antigravity()
                .should_schedule_discovery(&id)
                .await
                && let Some(guard) = self
                    .engines
                    .antigravity()
                    .try_acquire_discovery_inflight(&id)
            {
                due.push((id, guard));
            }
        }
        if due.is_empty() {
            return;
        }
        let mut sidebar = self.engines.codex().folder_sidebar(false).await;
        let projects = sidebar["projects"].as_array().cloned().unwrap_or_default();
        sidebar["projects"] = json!(
            self.engines
                .codex()
                .merge_sidebar_projects(projects, false)
                .await
        );
        self.run_antigravity_discovery_batch(due, sidebar).await;
    }

    /// 在后台批量执行已抢占去重守卫的 Antigravity 只读会话发现：
    /// 同一批次共享一次 `preferences::detect` 环境目录快照，配置缺失也写入冷却退避，避免热路径反复探测。
    pub(crate) async fn run_antigravity_discovery_batch(
        &self,
        items: Vec<(String, antigravity::DiscoveryInflightGuard)>,
        sidebar: Value,
    ) {
        if items.is_empty() || self.tunnel.is_closing() {
            return;
        }
        let environments = preferences::detect(&self.state_dir, false).await;
        let catalog = instances::catalog(&environments);
        for (id, _inflight) in items {
            if self.tunnel.is_closing() {
                break;
            }
            let config = catalog
                .iter()
                .find(|instance| {
                    instance.id == id && instance.backend == "antigravity" && instance.ready
                })
                .map(|instance| antigravity::acp::EnvConfig {
                    distribution: instance.distribution.clone(),
                    user: instance.user.clone(),
                    executable: instance.executable.clone(),
                });
            let Some(config) = config else {
                self.engines
                    .antigravity()
                    .record_discovery_error(
                        &id,
                        "所选 Antigravity 实例暂不可用或未检测到 agy CLI".into(),
                    )
                    .await;
                continue;
            };
            if let Err(error) = self
                .engines
                .antigravity()
                .discover_in_and_notify(&config, &sidebar)
                .await
            {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.discovery_failed",
                    json!({
                        "instanceId": id,
                        "message": format!("{error:#}"),
                    }),
                );
            }
        }
    }

    pub(crate) async fn antigravity_instance_config(
        &self,
        id: &str,
    ) -> anyhow::Result<antigravity::acp::EnvConfig> {
        // 新实例只能从服务端检测结果解析；不接受请求携带的发行版、用户或程序路径。
        let environments = preferences::detect(&self.state_dir, false).await;
        let instance = instances::catalog(&environments)
            .into_iter()
            .find(|instance| {
                instance.id == id && instance.backend == "antigravity" && instance.ready
            })
            .ok_or_else(|| ApiError::new(409, "所选 Antigravity 实例暂不可用或未检测到 agy CLI"))?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    pub(crate) async fn antigravity_default_config(
        &self,
    ) -> anyhow::Result<antigravity::acp::EnvConfig> {
        let environments = preferences::detect(&self.state_dir, false).await;
        let mut candidates: Vec<_> = instances::catalog(&environments)
            .into_iter()
            .filter(|instance| instance.backend == "antigravity" && instance.ready)
            .collect();
        // 优先使用本机 Antigravity 实例，不存在时回退至已检测就绪的 WSL Antigravity 实例。
        candidates.sort_by_key(|instance| !instance.distribution.is_empty());
        let instance = candidates.into_iter().next().ok_or_else(|| {
            ApiError::new(409, "未检测到可用的 Antigravity 实例（需要官方 agy CLI）")
        })?;
        Ok(antigravity::acp::EnvConfig {
            distribution: instance.distribution,
            user: instance.user,
            executable: instance.executable,
        })
    }

    pub(crate) async fn call_codex_backend(
        &self,
        action: &str,
        payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if action == "workspaceContext"
            && payload["threadId"].is_null()
            && let Some(id) = payload["projectId"].as_str()
        {
            let context = if self.engines.is_harness_connected() {
                self.engines.codex().local_project_context(id).await
            } else {
                self.engines.codex().saved_workspace_context(id).await
            };
            if let Some(context) = context {
                authorization.check().await?;
                return Ok(context);
            }
        }
        // 用户要求移除远程桌面注入路由：所有 Codex 读写都由服务管理，失败只保留原错误与回执，不换通道重发。
        #[cfg(test)]
        if let Some(bridge) = self.engines.test_backend() {
            return bridge.call_authorized(action, payload, authorization).await;
        }
        execution::Scope::service(
            self.engines.codex().audit.clone(),
            action,
            &payload,
            Some(authorization),
        )
        .recorded(
            self.engines
                .codex()
                .call(action, payload, Some(authorization)),
        )
        .await
    }
}
