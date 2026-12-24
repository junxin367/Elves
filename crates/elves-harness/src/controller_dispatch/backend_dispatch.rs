use elves_protocol_types::action::{CommandAction, HarnessAction, QueueAction, ReadAction};

use super::super::*;
use crate::item_ref::{PayloadMut, PayloadRef};

/// `call_backend` 入口校验并归一后的路由目标身份。
struct BackendTarget {
    instance_id: Option<String>,
    thread_id: Option<String>,
    claude_thread: bool,
    antigravity_thread: bool,
    requested: Option<String>,
}

/// 实例级路由的后端静态描述，供 Antigravity 与 Claude 共用。
struct RequestedBackendSpec<C> {
    backend: &'static str,
    backend_label: &'static str,
    transport_name: &'static str,
    instance_id_of: fn(&C) -> String,
    map_err: fn(anyhow::Error) -> anyhow::Error,
}

/// 实例级路由的请求上下文。
struct RequestedActionContext<'a> {
    action_kind: &'a HarnessAction,
    instance_id: Option<&'a str>,
    payload: &'a Value,
    authorization: &'a HarnessAuthorization,
}

impl HarnessController {
    pub(crate) async fn call_backend(
        &self,
        action: &str,
        mut payload: Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if self.tunnel.is_closing() {
            return Err(ApiError::new(503, "远程服务正在关闭，操作尚未派发").into());
        }
        // 剥离仅限服务端内部写入的受信任多模态还原字段，防止客户端请求体伪造绕过暂存区与路径归属校验。
        PayloadMut::new(&mut payload).clear_agy_external_media_blocks();
        let action_kind = HarnessAction::parse(action);
        let target = self
            .resolve_backend_target(&action_kind, &mut payload)
            .await?;
        self.stage_backend_attachments(&action_kind, &target, &mut payload, authorization)
            .await?;

        if action_kind == HarnessAction::Read(ReadAction::SessionMetrics) {
            return Box::pin(self.handle_session_metrics_read(&target, authorization)).await;
        }
        if action_kind == HarnessAction::Read(ReadAction::ClaudeUsage) {
            return Box::pin(self.handle_claude_usage_read(&target, &payload, authorization)).await;
        }
        if action_kind == HarnessAction::Read(ReadAction::AntigravityUsage) {
            return Box::pin(self.handle_antigravity_usage_read(&target, authorization)).await;
        }
        if let Some(readonly_response) =
            self.readonly_catalog_guard(&action_kind, &target, authorization)
        {
            return Ok(readonly_response);
        }

        if target.antigravity_thread {
            return Box::pin(self.dispatch_antigravity_thread(
                &action_kind,
                target.thread_id.as_deref().unwrap(),
                &payload,
                authorization,
            ))
            .await;
        }
        if target.requested.as_deref() == Some("antigravity") {
            return Box::pin(self.dispatch_antigravity_requested(
                &action_kind,
                target.instance_id.as_deref(),
                &payload,
                authorization,
            ))
            .await;
        }
        if target.claude_thread {
            return Box::pin(self.dispatch_claude_thread(
                &action_kind,
                target.thread_id.as_deref().unwrap(),
                &payload,
                authorization,
            ))
            .await;
        }
        if target.requested.as_deref() == Some("claude") {
            return Box::pin(self.dispatch_claude_requested(
                &action_kind,
                target.instance_id.as_deref(),
                &payload,
                authorization,
            ))
            .await;
        }
        Box::pin(self.dispatch_codex_and_sidebar(&action_kind, payload, authorization)).await
    }

    /// 校验草稿/指纹、解析并锁定 `instanceId` / `backend` / `threadId` 归属与子代理只读边界。
    async fn resolve_backend_target(
        &self,
        action_kind: &HarnessAction,
        payload: &mut Value,
    ) -> anyhow::Result<BackendTarget> {
        if matches!(
            action_kind,
            HarnessAction::Command(
                CommandAction::Send
                    | CommandAction::Create
                    | CommandAction::Queue(QueueAction::Edit)
            )
        ) {
            queue_input::validate_draft(payload)?;
        }
        // 仅在缺失时计算兜底指纹，绝不覆盖 `call_authorized` 在引用组装改写 prompt/quotes 之前基于原始载荷预计算的指纹。
        if matches!(
            action_kind,
            HarnessAction::Command(CommandAction::Queue(
                QueueAction::Edit | QueueAction::CancelEdit
            ))
        ) && PayloadRef::new(payload)
            .queue_edit_fingerprint_value()
            .is_none()
        {
            let fingerprint = queue_input::fingerprint(action_kind.as_str(), payload);
            PayloadMut::new(payload).set_queue_edit_fingerprint(json!(fingerprint));
        }
        let instance_id = payload
            .get("instanceId")
            .map(|value| {
                value
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 160)
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::new(400, "会话实例标识无效"))
            })
            .transpose()?;
        if let Some(id) = &instance_id {
            let backend = id.split(':').next().unwrap_or("");
            if !instances::TYPES.iter().any(|kind| kind.id == backend) {
                return Err(ApiError::new(400, "未知会话实例类型").into());
            }
            if payload.get("backend").is_some_and(|value| value != backend) {
                return Err(ApiError::new(409, "会话类型与实例不匹配").into());
            }
            payload["backend"] = json!(backend);
        }
        let thread_id = payload["threadId"].as_str().map(str::to_owned);
        let claude_thread = thread_id.as_deref().is_some_and(claude::Claude::owns_id);
        let antigravity_thread = thread_id
            .as_deref()
            .is_some_and(antigravity::Antigravity::owns_id);
        if *action_kind == HarnessAction::Command(CommandAction::ReleaseExternalHolders)
            && !claude_thread
        {
            // 只有 Claude 会话能核对并关闭别的进程的持有；Codex 与 Antigravity 的占用提示仍只提供重试。
            return Err(ApiError::new(409, "仅 Claude 会话支持关闭其他占用").into());
        }
        if *action_kind == HarnessAction::Command(CommandAction::RetryTurn)
            && (claude_thread || antigravity_thread)
        {
            // 用户要求仅在支持原生空输入续跑的 Codex 实例开放原位重试；Claude 与 Antigravity 不支持该接口。
            return Err(ApiError::new(409, "当前实例不支持原位重试").into());
        }
        let requested = payload["backend"].as_str().map(str::to_owned);
        if requested
            .as_deref()
            .is_some_and(|backend| !instances::TYPES.iter().any(|kind| kind.id == backend))
        {
            return Err(ApiError::new(400, "会话后端无效").into());
        }
        if requested
            .as_deref()
            .is_some_and(|backend| !matches!(backend, "codex" | "claude" | "antigravity"))
        {
            // 新类型可先注册检测和设置，但必须提供执行适配器后才能派发，不能默认落到 Codex。
            return Err(ApiError::new(409, "该会话类型的执行接入尚未支持").into());
        }
        // 用户要求创建后类型固定；以已保存会话身份路由，不能由页面改写。
        if thread_id.is_some()
            && let Some(backend) = requested.as_deref()
        {
            let expected_backend = if claude_thread {
                "claude"
            } else if antigravity_thread {
                "antigravity"
            } else {
                "codex"
            };
            if backend != expected_backend {
                return Err(ApiError::new(409, "已创建的会话不能切换运行类型").into());
            }
        }
        // 用户要求每个实例独立控制；已有会话的实例来自保存身份，客户端不能通过参数改投另一个环境。
        if let Some(id) = &instance_id {
            let expected = if let Some(tid) = thread_id.as_deref() {
                if claude_thread {
                    self.engines.claude().instance_id(tid).await?
                } else if antigravity_thread {
                    self.engines.antigravity().instance_id(tid).await?
                } else {
                    "codex:local".into()
                }
            } else {
                id.clone()
            };
            if *id != expected {
                return Err(ApiError::new(409, "已创建的会话不能切换运行实例").into());
            }
            if requested.as_deref() == Some("codex") && id != "codex:local" {
                return Err(ApiError::new(409, "该 Codex 实例的执行接入尚未支持").into());
            }
        }
        // Antigravity 与 Claude 子代理只允许只读动作：在附件落盘与路径映射之前拦截写请求，避免产生临时文件或返回 409。
        if let Some(id) = thread_id.as_deref()
            && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_preflight())
        {
            if antigravity_thread && antigravity::Antigravity::is_subagent_id(id) {
                return Err(ApiError::new(
                    403,
                    "Antigravity 子代理仅支持只读查看，请返回主会话操作",
                )
                .into());
            }
            if claude_thread && claude::Claude::is_subagent_id(id) {
                return Err(
                    ApiError::new(403, "Claude 子代理仅支持只读查看，请返回主会话操作").into(),
                );
            }
        }
        Ok(BackendTarget {
            instance_id,
            thread_id,
            claude_thread,
            antigravity_thread,
            requested,
        })
    }

    /// 统一解析暂存原图引用与文件/文件夹附件，并按目标实例环境映射路径。
    async fn stage_backend_attachments(
        &self,
        action_kind: &HarnessAction,
        target: &BackendTarget,
        payload: &mut Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<()> {
        let accepts_attachments = matches!(
            action_kind,
            HarnessAction::Command(
                CommandAction::Send
                    | CommandAction::Create
                    | CommandAction::SetGoal
                    | CommandAction::Queue(QueueAction::Edit)
            )
        );
        let is_claude_target =
            target.claude_thread || target.requested.as_deref() == Some("claude");
        let is_claude_goal_action = is_claude_target
            && (matches!(
                action_kind,
                HarnessAction::Command(CommandAction::SetGoal | CommandAction::UpdateGoal)
            ) || payload["goalMode"] == true);
        if is_claude_goal_action
            && (payload["images"].as_array().is_some_and(|v| !v.is_empty())
                || payload["files"].as_array().is_some_and(|v| !v.is_empty()))
        {
            return Err(ApiError::new(
                400,
                "Claude 原生目标需要 1–4000 个字符，暂不支持附件、Skill 路径或保留控制词",
            )
            .into());
        }
        if desktop_images::has_refs(payload) {
            let _stage = send_timing::stage("attachmentsStageMs");
            // 用户要求全实例与全端统一暂存架构：桌面与远程设备均可提交归属自身的暂存原图引用，
            // 在此按 device.id 隔离校验并解析为 localPath（不修改磁盘原图），再由 Codex/Claude/Antigravity 出站层无感适配。
            if !accepts_attachments {
                return Err(ApiError::new(400, "当前操作不接受图片附件").into());
            }
            desktop_images::resolve(self.state_dir.clone(), payload, authorization).await?;
        }
        if payload.get("files").is_some() {
            let _stage = send_timing::stage("attachmentsStageMs");
            if !accepts_attachments {
                return Err(ApiError::new(400, "当前操作不接受文件和文件夹附件").into());
            }
            let paths = input_files::stage(self.state_dir.clone(), payload, authorization).await?;
            if target.claude_thread || target.requested.as_deref() == Some("claude") {
                let config = if !target.claude_thread {
                    match &target.instance_id {
                        Some(id) => Some(self.claude_instance_config(id).await?),
                        None => Some(self.claude_default_config().await?),
                    }
                } else {
                    None
                };
                let target_paths = self
                    .engines
                    .claude()
                    .local_input_paths(target.thread_id.as_deref(), config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Claude 环境，消息尚未发送：{error}"),
                        )
                    })?;
                // Claude 原生 CLI 当前仍通过正文接收目标 WSL 路径；Codex 走下方结构化 mention。
                input_files::replace_paths(
                    payload,
                    target_paths.iter().map(PathBuf::from).collect(),
                )?;
                input_files::append_paths(payload, target_paths);
            } else if target.antigravity_thread
                || target.requested.as_deref() == Some("antigravity")
            {
                let config = if !target.antigravity_thread {
                    match &target.instance_id {
                        Some(id) => Some(self.antigravity_instance_config(id).await?),
                        None => Some(self.antigravity_default_config().await?),
                    }
                } else {
                    None
                };
                let target_paths = self
                    .engines
                    .antigravity()
                    .local_input_paths(target.thread_id.as_deref(), config, paths)
                    .await
                    .map_err(|error| {
                        ApiError::new(
                            409,
                            format!("附件无法映射到目标 Antigravity 环境，消息尚未发送：{error}"),
                        )
                    })?;
                // Antigravity ACP 协议中通过正文携带映射后的文件路径，保持纯 ACP 协议边界。
                input_files::replace_paths(
                    payload,
                    target_paths.iter().map(PathBuf::from).collect(),
                )?;
                input_files::append_paths(payload, target_paths);
            } else {
                input_files::replace_paths(payload, paths)?;
            }
        }
        Ok(())
    }

    fn is_readonly_remote_device(&self, authorization: &HarnessAuthorization) -> bool {
        authorization.device.key_id != desktop::DEVICE_KEY_ID && self.auth.is_read_only()
    }

    fn readonly_catalog_guard(
        &self,
        action_kind: &HarnessAction,
        target: &BackendTarget,
        authorization: &HarnessAuthorization,
    ) -> Option<Value> {
        if !matches!(
            action_kind,
            HarnessAction::Read(ReadAction::Models | ReadAction::Skills)
        ) || !self.is_readonly_remote_device(authorization)
        {
            return None;
        }
        if target.claude_thread || target.requested.as_deref() == Some("claude") {
            // 只读设备不启动可能加载 Hooks / MCP 的目录探测 CLI；模型和 Skill 共用此边界。
            return Some(json!({
                "ok": true,
                "backend": "claude",
                "readOnly": true,
                "data": [],
                "defaultModel": "",
                "defaultReasoningEffort": ""
            }));
        }
        if target.antigravity_thread || target.requested.as_deref() == Some("antigravity") {
            // 只读设备不启动新的 ACP 探测进程；与 Claude 保持一致的安全边界。
            return Some(json!({
                "ok": true,
                "backend": "antigravity",
                "readOnly": true,
                "data": [],
                "defaultModel": "",
                "defaultReasoningEffort": ""
            }));
        }
        None
    }

    /// 读取单会话实时指标与费用增强快照（支持 Codex 主/侧边会话、Claude 与 Antigravity）。
    async fn handle_session_metrics_read(
        &self,
        target: &BackendTarget,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = target
            .thread_id
            .as_deref()
            .ok_or_else(|| ApiError::new(400, "缺少会话 ID"))?;
        authorization.check().await?;
        let mut metrics = if target.claude_thread {
            self.engines.claude().session_metrics(id).await?
        } else if target.antigravity_thread {
            self.engines.antigravity().session_metrics(id).await?
        } else if let Some(mut side) = self.engines.codex().side_session_metrics(&id).await {
            let live = self
                .engines
                .codex()
                .session_live_turn(id)
                .await
                .map(|(turn, _)| turn);
            let side_turn = side["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let primary_turn = live.clone().or_else(|| side_turn.clone());
            let fallback_turn =
                side_turn.filter(|prev| primary_turn.as_deref() != Some(prev.as_str()));
            if let Some(turn) = primary_turn
                && let Some(home) = self.engines.codex().live_codex_home_dir().await
            {
                let filters = self.engines.codex().side_session_timing_filters(&id).await;
                let directory = self.state_dir.clone();
                let thread = id.to_owned();
                let owner = turn.clone();
                if let Ok(session_timing) = tokio::task::spawn_blocking(move || {
                    let (allowed, excluded, excluded_from_avg) = match &filters {
                        Some((a, e, ea)) => (Some(a), Some(e), Some(ea)),
                        None => (None, None, None),
                    };
                    crate::codex_request_timing::read_session(
                        &directory,
                        &home,
                        &thread,
                        &owner,
                        fallback_turn.as_deref(),
                        None,
                        allowed,
                        excluded,
                        excluded_from_avg,
                    )
                })
                .await
                {
                    if let Some(timing) = session_timing.current {
                        if side["turnId"] != turn {
                            side = json!({"source": "codex-side", "turnId": turn});
                        }
                        timing.apply(&mut side);
                        session_timing.session_avg.apply(&mut side);
                    } else if side.is_object() {
                        // 新轮尚未产出首笔完成请求时，补齐上一轮快照自身的速度与模型耗时，
                        // 避免前端误将无速度的上一轮覆写进来导致底栏速度闪失与弹窗分裂。
                        if let Some(prev_timing) = session_timing.fallback {
                            prev_timing.apply(&mut side);
                        }
                        session_timing.session_avg.apply(&mut side);
                    }
                }
            }
            side
        } else {
            Box::pin(self.codex_session_metrics_fallback(id.to_owned())).await
        };
        if !target.claude_thread && !target.antigravity_thread {
            self.engines
                .codex()
                .apply_generation_metrics(id, &mut metrics)
                .await;
        }
        let metrics = session_metrics::with_cache_expiry(metrics, id);
        let metrics = session_metrics_cost::enrich(metrics, &self.state_dir);
        let backend = if target.claude_thread {
            "claude"
        } else if target.antigravity_thread {
            "antigravity"
        } else {
            "codex"
        };
        Ok(json!({"ok":true,"threadId":id,"backend":backend,"metrics":metrics}))
    }

    /// 读取 Claude 或 Antigravity 官方订阅与额度快照（强制经对应原生 CLI）。
    async fn handle_claude_usage_read(
        &self,
        target: &BackendTarget,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 本地消费扫描只在用户展开额度详情时按需执行，不进入默认额度轮询或消息发送链路。
        let include_local = payload["includeLocal"] == true;
        let allow_probe = !self.is_readonly_remote_device(authorization);
        // 用户要求只能经会话所属 WSL 的 Claude 读取额度；已有会话始终使用保存的实例身份。
        let manual_refresh = payload["manualRefresh"] == true;
        // 方案 C（2026-12-09）：仅用户主动点击展开额度弹窗时携带 verifyAccount，超过 5 分钟才走一次 TUI 核对邮箱。
        let verify_account = payload["verifyAccount"] == true;
        if target.claude_thread {
            self.engines
                .claude()
                .session_subscription_usage_with_mode(
                    target.thread_id.as_deref().unwrap(),
                    allow_probe,
                    include_local,
                    manual_refresh,
                )
                .await
        } else if target.requested.as_deref() == Some("claude") {
            let config = if let Some(id) = &target.instance_id {
                self.claude_instance_config(id).await?
            } else {
                self.claude_default_config().await?
            };
            self.engines
                .claude()
                .subscription_usage_with_mode(config, allow_probe, include_local, manual_refresh)
                .await
        } else if target.antigravity_thread {
            // 用户要求 AGY 自动查询：所属实例后台 TUI 负责采集，服务端按账号合并 60 秒内的请求。
            self.engines
                .antigravity()
                .session_subscription_usage_for_request(
                    target.thread_id.as_deref().unwrap(),
                    allow_probe,
                    include_local,
                    manual_refresh,
                    payload["bootstrapGroup"].as_str(),
                    verify_account,
                )
                .await
                .map_err(antigravity::api_error)
        } else if target.requested.as_deref() == Some("antigravity") {
            let config = if let Some(id) = &target.instance_id {
                self.antigravity_instance_config(id).await?
            } else {
                self.antigravity_default_config().await?
            };
            self.engines
                .antigravity()
                .subscription_usage_for_request(
                    config,
                    allow_probe,
                    include_local,
                    manual_refresh,
                    payload["bootstrapGroup"].as_str(),
                    verify_account,
                )
                .await
                .map_err(antigravity::api_error)
        } else {
            Err(ApiError::new(400, "额度读取仅支持 Claude 或 Antigravity 实例").into())
        }
    }

    /// 读取 Antigravity 官方账号与统计信息（通过官方 CLI 的 ACP 协议）。
    async fn handle_antigravity_usage_read(
        &self,
        target: &BackendTarget,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let allow_probe = !self.is_readonly_remote_device(authorization);
        // 用户要求 Antigravity 必须通过官方 CLI 的 ACP 协议获取账号与统计信息，不绕过 CLI。
        if target.antigravity_thread {
            self.engines
                .antigravity()
                .session_account_usage(target.thread_id.as_deref().unwrap(), allow_probe)
                .await
                .map_err(antigravity::api_error)
        } else if target.requested.as_deref() == Some("antigravity") {
            let config = if let Some(id) = &target.instance_id {
                self.antigravity_instance_config(id).await?
            } else {
                self.antigravity_default_config().await?
            };
            self.engines
                .antigravity()
                .account_usage(config, allow_probe)
                .await
                .map_err(antigravity::api_error)
        } else {
            Err(ApiError::new(400, "Antigravity 账号与统计读取仅支持 Antigravity 实例").into())
        }
    }

    /// 已有 Antigravity 会话的读写路由。
    async fn dispatch_antigravity_thread(
        &self,
        action_kind: &HarnessAction,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        send_timing::set_backend("antigravity");
        send_timing::set_thread_id(id);
        let _backend_stage = send_timing::stage("backendTotalMs");
        // Antigravity 子代理只复用只读查看页；任何发送、停止、审批、删除或设置写入都不能改投其主会话。
        if antigravity::Antigravity::is_subagent_id(id)
            && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
        {
            return Err(
                ApiError::new(403, "Antigravity 子代理仅支持只读查看，请返回主会话操作").into(),
            );
        }
        execution::Scope::new(
            self.engines.codex().audit.clone(),
            action_kind.as_str(),
            payload,
            Some(authorization),
        )
        .recorded(async {
            execution::transport(
                "antigravity-acp-stdio",
                action_kind.as_str(),
                *action_kind == HarnessAction::Command(CommandAction::Send),
            );
            match action_kind {
                HarnessAction::Read(ReadAction::Thread) => {
                    self.engines
                        .antigravity()
                        .detail_authorized(id, Some(authorization))
                        .await
                }
                HarnessAction::Read(ReadAction::History) => {
                    self.engines
                        .antigravity()
                        .history_authorized(payload, Some(authorization))
                        .await
                }
                HarnessAction::Read(ReadAction::WorkspaceContext) => {
                    let parent = antigravity::subagents::parse_id(id).map(|(p, _)| p);
                    let c = self
                        .engines
                        .antigravity()
                        .conversation(parent.as_deref().unwrap_or(id))
                        .await?;
                    Ok(workspace::build_local_session_workspace_context(
                        id,
                        "antigravity",
                        &c.config.instance_id(),
                        &c.cwd,
                        &c.linux_cwd,
                        c.config.is_local(),
                        &c.config.distribution,
                        &c.config.user,
                        Some(&c.project_id),
                    ))
                }
                HarnessAction::Read(ReadAction::Models) => {
                    self.engines
                        .antigravity()
                        .session_models(
                            id,
                            payload["includeAvailable"] == true,
                            payload["forceReload"] == true,
                        )
                        .await
                }
                HarnessAction::Read(ReadAction::Skills) => {
                    let antigravity = self.engines.antigravity();
                    let force = payload["forceReload"] == true;
                    extension_store::resolve_session_skills(
                        "antigravity",
                        antigravity::Antigravity::is_subagent_id(id),
                        || async move {
                            let (config, cwd) = antigravity.conversation_config_and_cwd(id).await?;
                            antigravity.skills_in(config, &cwd, force).await
                        },
                    )
                    .await
                }
                HarnessAction::Read(ReadAction::Queue) => {
                    self.engines.antigravity().queue(id).await
                }
                HarnessAction::Read(ReadAction::QueueEdit) => {
                    self.engines.antigravity().queue_edit_state(payload).await
                }
                HarnessAction::Read(ReadAction::SendState) => {
                    self.engines.antigravity().queue_send_state(payload).await
                }
                HarnessAction::Read(ReadAction::RelatedThreads) => {
                    self.engines.antigravity().related_threads(id).await
                }
                HarnessAction::Read(ReadAction::SidePresence) => {
                    self.engines
                        .antigravity()
                        .side_presence(payload, authorization)
                        .await
                }
                HarnessAction::Read(ReadAction::BackgroundTasks) => {
                    self.engines.antigravity().live_background_tasks(id).await
                }
                HarnessAction::Read(ReadAction::BackgroundTaskDetail) => {
                    self.engines
                        .antigravity()
                        .background_task_detail(id, payload["taskId"].as_str())
                        .await
                }
                HarnessAction::Read(ReadAction::BackgroundTaskRecords) => {
                    self.engines.antigravity().task_records(id, None).await
                }
                HarnessAction::Command(CommandAction::StopBackgroundTask) => {
                    Err(ApiError::new(409, "AGY 后台命令为只读展示，不支持单任务停止").into())
                }
                HarnessAction::Command(cmd) => {
                    self.engines
                        .antigravity()
                        .command_action(*cmd, payload, authorization)
                        .await
                }
                HarnessAction::Read(_) => {
                    Err(ApiError::new(409, "此只读操作不适用于 Antigravity 会话").into())
                }
                HarnessAction::Other(_) => {
                    self.engines
                        .antigravity()
                        .command(action_kind.as_str(), payload, authorization)
                        .await
                }
            }
        })
        .await
        .map_err(antigravity::api_error)
    }

    /// 新建或实例级 Antigravity 动作路由（models / skills / create / warmSession）。
    async fn dispatch_antigravity_requested(
        &self,
        action_kind: &HarnessAction,
        instance_id: Option<&str>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let spec = RequestedBackendSpec {
            backend: "antigravity",
            backend_label: "Antigravity",
            transport_name: "antigravity-acp-stdio",
            instance_id_of: antigravity::acp::EnvConfig::instance_id,
            map_err: antigravity::api_error,
        };
        let req = RequestedActionContext {
            action_kind,
            instance_id,
            payload,
            authorization,
        };
        self.run_requested_backend_action(
            spec,
            req,
            async {
                match instance_id {
                    Some(id) => self.antigravity_instance_config(id).await,
                    None => self.antigravity_default_config().await,
                }
            },
            |selected_config, cwd| async move {
                match action_kind {
                    HarnessAction::Read(ReadAction::Models) => {
                        self.engines
                            .antigravity()
                            .models_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.engines
                            .antigravity()
                            .skills_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        self.engines
                            .antigravity()
                            .create_in(selected_config, payload, &cwd, authorization)
                            .await
                    }
                    HarnessAction::Command(CommandAction::WarmSession) => {
                        self.engines
                            .antigravity()
                            .warm_target_in(selected_config, &cwd, payload, authorization)
                            .await
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Antigravity 会话").into()),
                }
            },
        )
        .await
    }

    /// 已有 Claude 会话的读写路由。
    async fn dispatch_claude_thread(
        &self,
        action_kind: &HarnessAction,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        send_timing::set_backend("claude");
        send_timing::set_thread_id(id);
        let _backend_stage = send_timing::stage("backendTotalMs");
        // Claude 子代理只复用现有查看页；任何发送、停止、审批或设置写入都不能改投其主会话。
        if claude::Claude::is_subagent_id(id)
            && !matches!(action_kind, HarnessAction::Read(r) if r.allowed_for_subagent_backend())
        {
            return Err(ApiError::new(403, "Claude 子代理仅支持只读查看，请返回主会话操作").into());
        }
        execution::Scope::new(
            self.engines.codex().audit.clone(),
            action_kind.as_str(),
            payload,
            Some(authorization),
        )
        .recorded(async {
            execution::transport(
                "claude-wsl-stdio",
                action_kind.as_str(),
                *action_kind == HarnessAction::Command(CommandAction::Send),
            );
            match action_kind {
                HarnessAction::Read(ReadAction::Thread) => {
                    self.engines
                        .claude()
                        .detail_authorized(id, Some(authorization))
                        .await
                }
                HarnessAction::Read(ReadAction::History) => {
                    self.engines
                        .claude()
                        .history_authorized(payload, Some(authorization))
                        .await
                }
                HarnessAction::Read(ReadAction::WorkspaceContext) => {
                    let parent = claude::Claude::subagent_parent_id(id);
                    let c = self
                        .engines
                        .claude()
                        .conversation(parent.as_deref().unwrap_or(id))
                        .await?;
                    Ok(workspace::build_local_session_workspace_context(
                        id,
                        "claude",
                        &c.config.instance_id(),
                        &c.cwd,
                        &c.linux_cwd,
                        c.config.is_local(),
                        &c.config.distribution,
                        &c.config.user,
                        Some(&c.project_id),
                    ))
                }
                HarnessAction::Read(ReadAction::Models) => {
                    self.engines
                        .claude()
                        .session_models(
                            id,
                            payload["includeAvailable"] == true,
                            payload["forceReload"] == true,
                        )
                        .await
                }
                HarnessAction::Read(ReadAction::Skills) => {
                    let claude = self.engines.claude();
                    let force = payload["forceReload"] == true;
                    extension_store::resolve_session_skills(
                        "claude",
                        claude::Claude::is_subagent_id(id),
                        || async move {
                            let conversation = claude.conversation(id).await?;
                            claude
                                .skills_in(conversation.config, &conversation.cwd, force)
                                .await
                        },
                    )
                    .await
                }
                HarnessAction::Read(ReadAction::Queue) => self.engines.claude().queue(id).await,
                HarnessAction::Read(ReadAction::QueueEdit) => {
                    self.engines.claude().queue_edit_state(payload).await
                }
                HarnessAction::Read(ReadAction::SendState) => {
                    self.engines.claude().queue_send_state(payload).await
                }
                HarnessAction::Read(ReadAction::RelatedThreads) => {
                    self.engines.claude().related_threads(id).await
                }
                HarnessAction::Read(
                    ReadAction::BackgroundTaskRecords
                    | ReadAction::BackgroundTaskDetail
                    | ReadAction::BackgroundTasks,
                ) => {
                    self.engines
                        .claude()
                        .background_tasks(action_kind.as_str(), payload, authorization)
                        .await
                }
                HarnessAction::Command(cmd) => {
                    self.engines
                        .claude()
                        .command_action(*cmd, payload, authorization)
                        .await
                }
                HarnessAction::Read(_) => {
                    Err(ApiError::new(409, "此只读操作不适用于 Claude 会话").into())
                }
                HarnessAction::Other(_) => {
                    self.engines
                        .claude()
                        .command(action_kind.as_str(), payload, authorization)
                        .await
                }
            }
        })
        .await
        .map_err(claude::api_error)
    }

    /// 新建或实例级 Claude 动作路由（projectTrust / models / skills / create / warmSession）。
    async fn dispatch_claude_requested(
        &self,
        action_kind: &HarnessAction,
        instance_id: Option<&str>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let spec = RequestedBackendSpec {
            backend: "claude",
            backend_label: "Claude",
            transport_name: "claude-wsl-stdio",
            instance_id_of: claude::WslConfig::instance_id,
            map_err: claude::api_error,
        };
        let req = RequestedActionContext {
            action_kind,
            instance_id,
            payload,
            authorization,
        };
        self.run_requested_backend_action(
            spec,
            req,
            async {
                match instance_id {
                    Some(id) => self.claude_instance_config(id).await,
                    None => self.claude_default_config().await,
                }
            },
            |selected_config, cwd| async move {
                match action_kind {
                    HarnessAction::Read(ReadAction::ProjectTrust) => {
                        self.engines
                            .claude()
                            .project_trust(selected_config, &cwd, None, None)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Models) => {
                        self.engines
                            .claude()
                            .models_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Read(ReadAction::Skills) => {
                        self.engines
                            .claude()
                            .skills_in(selected_config, &cwd, payload["forceReload"] == true)
                            .await
                    }
                    HarnessAction::Command(CommandAction::Create) => {
                        self.engines
                            .claude()
                            .create_in(selected_config, payload, &cwd, authorization)
                            .await
                    }
                    HarnessAction::Command(CommandAction::WarmSession) => {
                        self.engines
                            .claude()
                            .warm_target_in(&selected_config, authorization)
                            .await
                    }
                    _ => Err(ApiError::new(400, "此操作需要已创建的 Claude 会话").into()),
                }
            },
        )
        .await
    }

    async fn run_requested_backend_action<C, FConfig, FBody, FutBody>(
        &self,
        spec: RequestedBackendSpec<C>,
        req: RequestedActionContext<'_>,
        load_config: FConfig,
        dispatch: FBody,
    ) -> anyhow::Result<Value>
    where
        FConfig: std::future::Future<Output = anyhow::Result<C>>,
        FBody: FnOnce(C, String) -> FutBody,
        FutBody: std::future::Future<Output = anyhow::Result<Value>>,
    {
        send_timing::set_backend(spec.backend);
        let is_warm = *req.action_kind == HarnessAction::Command(CommandAction::WarmSession);
        let Some(selected_config) = self
            .resolve_requested_instance_config(is_warm, req.authorization, load_config)
            .await?
        else {
            return Ok(crate::session_warm::WarmOutcome::skipped(
                crate::session_warm::WarmSkipReason::Unavailable,
            )
            .into_json(None, req.instance_id));
        };
        send_timing::set_instance_id(&(spec.instance_id_of)(&selected_config));
        let cwd = self
            .resolve_requested_project_cwd(
                req.payload,
                spec.backend_label,
                is_warm,
                req.authorization,
            )
            .await?;
        let _backend_stage = send_timing::stage("backendTotalMs");
        execution::Scope::new(
            self.engines.codex().audit.clone(),
            req.action_kind.as_str(),
            req.payload,
            Some(req.authorization),
        )
        .recorded(async {
            execution::transport(
                spec.transport_name,
                req.action_kind.as_str(),
                *req.action_kind == HarnessAction::Command(CommandAction::Send),
            );
            dispatch(selected_config, cwd).await
        })
        .await
        .map_err(spec.map_err)
    }

    async fn resolve_requested_instance_config<T, Fut>(
        &self,
        is_warm: bool,
        authorization: &HarnessAuthorization,
        loader: Fut,
    ) -> anyhow::Result<Option<T>>
    where
        Fut: std::future::Future<Output = anyhow::Result<T>>,
    {
        let _stage = send_timing::stage("resolveProjectMs");
        match loader.await {
            Ok(cfg) => Ok(Some(cfg)),
            Err(_) if is_warm => {
                authorization.check().await?;
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }

    async fn resolve_requested_project_cwd(
        &self,
        payload: &Value,
        backend_label: &str,
        is_warm: bool,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<String> {
        if is_warm {
            Ok(self
                .resolve_local_project_cwd(payload, backend_label, authorization)
                .await
                .unwrap_or_default())
        } else {
            self.resolve_local_project_cwd(payload, backend_label, authorization)
                .await
        }
    }

    async fn resolve_local_project_cwd(
        &self,
        payload: &Value,
        backend_label: &str,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<String> {
        let _stage = send_timing::stage("resolveProjectMs");
        let Some(project_id) = payload["projectId"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(String::new());
        };
        let context = self
            .call_codex_backend(
                "workspaceContext",
                json!({"projectId":project_id}),
                authorization,
            )
            .await?;
        let context = native_result(context)?;
        anyhow::ensure!(
            context["hostId"] == "local" && context["projectId"] == project_id,
            "{backend_label} 仅支持已确认的本机项目"
        );
        Ok(context["cwd"]
            .as_str()
            .context("项目工作目录不可用")?
            .to_owned())
    }
}
