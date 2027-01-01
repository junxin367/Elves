use std::path::Path;

use serde_json::{Value, json};

use super::antigravity_section::antigravity_settings;
use super::api_config;
use super::catalog_visibility::{
    decorate_claude_model_visibility_for_mode, decorate_model_visibility, hidden_model_ids,
    persistent_sides_enabled, preferences, save_preferences_patch, ultra_enabled,
    validate_hidden_model_selection,
};
use super::compaction_and_context::{
    claude_auto_compact_row, claude_context_window_row, claude_prompt_cache_ttl_row,
    clear_codex_static_auto_compact, codex_auto_compact_row, codex_context_window_row,
    compaction_model_row, parse_compaction_model, parse_compaction_model_enabled,
    parse_compaction_model_mode, try_save_compaction_preference, unsupported_compaction_prompt_row,
    unsupported_prompt_cache_ttl_row, validate_auto_compact_percent,
};
use super::native_config::{
    claude_mcp, decorate_claude_skill_inventory, extension_view, general_view, model_catalog,
    native_document, save_native, settings_capabilities, updated_claude_skill_override,
};
use super::{options, runtime};
use crate::permissions::{self, ConfigFile};
use crate::{ApiError, Device, HarnessAuthorization, WebState};

struct CodexClaudeMetadata {
    capabilities: Value,
    native_features: Value,
    capability_error: String,
    catalog: Option<Value>,
    probed_runtime: Option<runtime::ProbedRuntime>,
}

struct SettingsRequestContext<'a> {
    instance: &'a str,
    section: &'a str,
    operation: &'a str,
    write: bool,
    can_configure_desktop_api: bool,
    allow_account_probe: bool,
    authorization: HarnessAuthorization,
}

async fn parse_settings_request<'a>(
    state: &WebState,
    device: Device,
    payload: &'a Value,
    read_only_channel: bool,
) -> Result<SettingsRequestContext<'a>, ApiError> {
    let instance = payload["instanceId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 160)
        .ok_or_else(|| ApiError::new(400, "请选择会话实例"))?;
    let section = payload["section"].as_str().unwrap_or("general");
    if !["general", "skills", "mcp", "hooks"].contains(&section) {
        return Err(ApiError::new(400, "实例设置分类无效"));
    }
    let operation = payload["operation"].as_str().unwrap_or("read");
    let write = match operation {
        "read" => false,
        "save" | "resetMemories" | "checkUpdate" | "upgrade" | "install" | "login" | "logout" => {
            true
        }
        _ => return Err(ApiError::new(400, "实例设置操作无效")),
    };
    if write && read_only_channel {
        return Err(ApiError::new(400, "只读通道不支持修改实例设置"));
    }
    if write && state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let can_configure_desktop_api = api_config::desktop_api_writable(state, &device);
    // 用户要求统一收口宿主机运维与账号交互边界（P0-4）：常规受控配置读写保持跨端共享，
    // 宿主机 CLI 安装（install）、二进制升级（upgrade）及终端账号登录/登出（login/logout）统一仅限 Elves 本机客户端执行。
    if matches!(operation, "install" | "upgrade" | "login" | "logout") && !can_configure_desktop_api
    {
        return Err(ApiError::new(
            403,
            "实例安装、升级与账号登录操作仅可在 Elves 本机客户端执行",
        ));
    }
    let allow_account_probe =
        !write && (device.key_id == crate::desktop::DEVICE_KEY_ID || !state.settings.read_only);
    let authorization = state.authorization(device, write.then_some("setInstanceSettings"));
    if write {
        // 必须在任何环境探测、安装脚本、升级或停服操作前完成动态访问策略与设备授权核验，
        // 防止运行期切换为只读或设备撤销后绕过鉴权执行本机脚本。
        authorization
            .check()
            .await
            .map_err(crate::authorization_error)?;
    }
    Ok(SettingsRequestContext {
        instance,
        section,
        operation,
        write,
        can_configure_desktop_api,
        allow_account_probe,
        authorization,
    })
}

pub(super) async fn settings_inner(
    state: &WebState,
    device: Device,
    payload: Value,
    read_only_channel: bool,
) -> Result<Value, ApiError> {
    let req = parse_settings_request(state, device, &payload, read_only_channel).await?;
    let mut force_reload = payload["forceReload"] == true;
    let mut environments =
        crate::preferences::detect(&state.controller.state_dir, force_reload).await;
    let mut target = permissions::config_target(&environments, req.instance)?;
    let mut environment = resolve_environment_for_instance(&environments, req.instance)?;
    let install_result_json = if req.operation == "install" {
        Some(
            handle_install_operation(
                state,
                req.instance,
                req.section,
                &mut force_reload,
                &mut environments,
                &mut target,
                &mut environment,
                &req.authorization,
            )
            .await?,
        )
    } else {
        None
    };
    if !target.installed {
        return build_uninstalled_settings_response(
            state,
            &target,
            &environment,
            req.instance,
            req.section,
            req.operation,
            install_result_json,
            &req.authorization,
        )
        .await;
    }
    if matches!(req.operation, "login" | "logout") {
        return handle_account_session_operation(
            state,
            &target,
            &environment,
            req.instance,
            req.section,
            req.operation,
            req.can_configure_desktop_api,
            &payload,
            &req.authorization,
        )
        .await;
    }
    if target.backend == "antigravity" {
        return handle_antigravity_operation(
            state,
            &target,
            &environment,
            req.instance,
            req.section,
            req.operation,
            req.can_configure_desktop_api,
            req.allow_account_probe,
            &payload,
            &req.authorization,
            install_result_json,
            force_reload,
        )
        .await;
    }
    execute_codex_claude_settings(
        state,
        &req,
        &target,
        &environment,
        &payload,
        install_result_json,
        force_reload,
    )
    .await
}

async fn execute_codex_claude_settings(
    state: &WebState,
    req: &SettingsRequestContext<'_>,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    payload: &Value,
    install_result_json: Option<Value>,
    mut force_reload: bool,
) -> Result<Value, ApiError> {
    let instance = req.instance;
    let section = req.section;
    let operation = req.operation;
    let authorization = &req.authorization;
    let adapter_read_only = target.backend == "codex" && instance != "codex:local";
    if req.write && adapter_read_only {
        return Err(ApiError::new(
            409,
            "该 Codex 实例的独立执行适配器尚未接入，原生配置仅供查看",
        ));
    }
    if target.backend == "codex"
        && instance != "codex:local"
        && ["skills", "hooks"].contains(&section)
    {
        return Err(ApiError::new(
            409,
            "该 Codex 实例的独立执行适配器尚未接入，未改投本机实例",
        ));
    }
    // OPT-046：外层 settings 分发在 handle_codex_claude_update_operation / probe_codex_claude_metadata
    // 及触碰 target.path（WSL UNC 9P）前统一执行唤醒策略门控：
    // save / checkUpdate / upgrade 走 AllowWake(UserConfigSave)；
    // read（含默认首屏 general 与 mcp/skills/hooks）仅在显式 forceReload/manualRefresh/allowWake 时唤醒，
    // 其余被动切页严格保持 RequireRunning 零唤醒，杜绝前置探测或 9P 读盘架空 claude_mcp 门控。
    let read_wake_policy = settings_wake_policy(
        matches!(operation, "save" | "checkUpdate" | "upgrade"),
        force_reload,
        payload,
    );
    guard_settings_wsl_path(&target.path, read_wake_policy, "实例配置").await?;
    let (update_check_json, upgrade_result_json) = handle_codex_claude_update_operation(
        state,
        target,
        environment,
        instance,
        section,
        operation,
        &mut force_reload,
        authorization,
    )
    .await?;
    // 模型默认值已并入 general（会话实例），读取和保存共用当前实例及同一原生配置版本。
    let model_settings = target.installed && section == "general" && !adapter_read_only;
    let directory = &state.controller.state_dir;
    let mut updated = false;
    if operation == "resetMemories" {
        if target.backend != "codex" || section != "general" || instance != "codex:local" {
            return Err(ApiError::new(400, "当前实例不支持删除 Codex 记忆"));
        }
        // 通过独立 Codex CLI app-server 的 memory/reset 清空本地记忆，不桥接 Codex App；
        // 纯外部 RPC 调用不修改配置文件，严禁占用配置写锁临界区。
        state
            .controller
            .engines
            .codex()
            .reset_memories(authorization)
            .await
            .map_err(crate::authorization_error)?;
        updated = true;
    }
    let mut metadata = probe_codex_claude_metadata(
        state,
        target,
        environment,
        instance,
        section,
        adapter_read_only,
        model_settings,
        force_reload,
        authorization,
    )
    .await?;

    // 按目标实例作用域隔离配置写锁：仅包裹配置文件与偏好写入，不阻塞其他实例与本机 Skills/MCP；
    // 纯外部 RPC 探测（resetMemories / 刷新 model_catalog / connection_view）一律移出写锁临界区。
    if operation == "save" {
        let _write_serial = permissions::config_lock_for(instance, true).await;
        let (text, revision) = permissions::read_file_with_policy(&target.path, read_wake_policy)?;
        let document = native_document(&target.backend, &text)?;
        apply_codex_claude_save(
            state,
            target,
            directory,
            instance,
            section,
            &text,
            &revision,
            &document,
            payload,
            &metadata.capabilities,
            &metadata.native_features,
            metadata.catalog.as_ref(),
            authorization,
        )
        .await?;
        updated = true;
    }
    if updated
        && model_settings
        && metadata.catalog.is_some()
        && payload["settings"].get("ultraReasoningEnabled").is_some()
    {
        metadata.catalog = Some(model_catalog(state, instance, authorization, true).await?);
    }

    // 写锁已释放：以按实例隔离的共享读锁读取一致的配置文件与偏好快照并拼装视图，读完即刻放锁。
    let (mut response, document, preference_entry) = {
        let _read_serial = permissions::config_lock_for(instance, false).await;
        let (text, revision) = permissions::read_file_with_policy(&target.path, read_wake_policy)?;
        let document = native_document(&target.backend, &text)?;
        let (response, preference_entry) = build_codex_claude_response_locked(
            state,
            target,
            directory,
            instance,
            section,
            &document,
            &revision,
            &metadata.capabilities,
            &metadata.native_features,
            &metadata.capability_error,
            metadata.catalog,
            adapter_read_only,
            model_settings,
            updated,
        )?;
        (response, document, preference_entry)
    };
    if target.installed && section == "general" {
        response["connection"] = api_config::connection_view(
            state,
            instance,
            target,
            &document,
            &preference_entry,
            req.can_configure_desktop_api,
            adapter_read_only,
            req.allow_account_probe,
            force_reload,
            false,
        )
        .await;
    }
    if let Some(probed) = metadata.probed_runtime {
        response["runtime"] =
            runtime::build_runtime_view(state, target, environment, instance, probed, 0).await;
    }
    if let Some(check) = update_check_json {
        response["updateCheck"] = check;
    }
    if let Some(upgrade) = upgrade_result_json {
        response["upgradeResult"] = upgrade;
    }
    if let Some(install) = install_result_json {
        response["installResult"] = install;
    }
    if ["skills", "mcp", "hooks"].contains(&section) {
        let inventory_wake_policy = settings_wake_policy(
            matches!(operation, "save" | "checkUpdate" | "upgrade"),
            force_reload,
            payload,
        );
        response["inventory"] = load_codex_claude_extension_inventory(
            state,
            target,
            instance,
            section,
            &document,
            authorization,
            inventory_wake_policy,
        )
        .await?;
    }
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    Ok(response)
}

fn resolve_environment_for_instance(
    envs: &[crate::preferences::Environment],
    instance: &str,
) -> Result<crate::preferences::Environment, ApiError> {
    crate::instances::catalog(envs)
        .into_iter()
        .find(|item| item.id == instance)
        .and_then(|item| {
            envs.iter()
                .find(|env| env.id == item.environment_id && env.error.is_none())
                .cloned()
        })
        .ok_or_else(|| ApiError::new(404, "无法确认该实例的环境信息"))
}

#[allow(clippy::too_many_arguments)]
async fn handle_install_operation(
    state: &WebState,
    instance: &str,
    section: &str,
    force_reload: &mut bool,
    environments: &mut Vec<crate::preferences::Environment>,
    target: &mut ConfigFile,
    environment: &mut crate::preferences::Environment,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if section != "general" {
        return Err(ApiError::new(400, "安装实例仅在会话实例常规页支持"));
    }
    if !environment.distribution.is_empty() {
        return Err(ApiError::new(400, "一键安装仅支持本机默认实例"));
    }
    let exec =
        runtime::execute_local_install(state, &target.backend, instance, authorization).await?;
    if exec.installed {
        *force_reload = true;
        *environments = crate::preferences::detect(&state.controller.state_dir, true).await;
        *target = permissions::config_target(environments, instance)?;
        *environment = resolve_environment_for_instance(environments, instance)?;
        state
            .controller
            .engines
            .shared_settings()
            .instance_changed(&state.controller, instance);
    }
    Ok(json!({
        "ok": exec.ok,
        "installed": exec.installed,
        "version": exec.version,
        "path": exec.path,
        "message": exec.message,
        "output": exec.output,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn build_uninstalled_settings_response(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    operation: &str,
    install_result_json: Option<Value>,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if section != "general" {
        return Err(ApiError::new(
            409,
            "该实例尚未安装，请先在「会话实例」页完成安装",
        ));
    }
    if matches!(
        operation,
        "save" | "resetMemories" | "checkUpdate" | "upgrade" | "login" | "logout"
    ) {
        return Err(ApiError::new(409, "该实例尚未安装，请先安装后再进行此操作"));
    }
    // 未安装实例仅返回运行时与安装视图，跳过读取/解析可能损坏或残留的原生配置文件，避免阻断一键安装。
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let (settings_epoch, instance_revision) = state
        .controller
        .engines
        .shared_settings()
        .instance_version();
    let runtime_view = runtime::build_runtime_view(
        state,
        target,
        environment,
        instance,
        runtime::ProbedRuntime {
            path: String::new(),
            version: None,
            version_error: String::new(),
        },
        0,
    )
    .await;
    let empty_settings = match target.backend.as_str() {
        "codex" => json!({
            "todo": Value::Null,
            "memories": Value::Null,
            "multiAgent": Value::Null,
            "goals": Value::Null,
        }),
        "claude" => json!({
            "awaySummaryEnabled": Value::Null,
            "promptSuggestionEnabled": Value::Null,
        }),
        _ => json!({}),
    };
    let mut response = json!({
        "ok": true,
        "instanceId": instance,
        "backend": target.backend,
        "settingsEpoch": settings_epoch,
        "instanceRevision": instance_revision,
        "path": target.display,
        "revision": "",
        "preferenceRevision": "",
        "settings": empty_settings,
        "capabilities": {},
        "capabilityError": "",
        "extraSettings": [],
        "readOnly": state.settings.read_only,
        "readOnlyReason": "",
        "updated": false,
        "runtime": runtime_view,
    });
    if let Some(install) = install_result_json {
        response["installResult"] = install;
    }
    Ok(response)
}

#[allow(clippy::too_many_arguments)]
async fn handle_account_session_operation(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    operation: &str,
    can_configure_desktop_api: bool,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if operation == "login" {
        if section != "general" {
            return Err(ApiError::new(400, "账号登录仅在会话实例常规页支持"));
        }
        if !can_configure_desktop_api {
            return Err(ApiError::new(403, "账号登录仅限 Elves 本机客户端使用"));
        }
        let confirm_onboarding = match payload.get("confirmOnboarding") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(value)) => *value,
            Some(_) => return Err(ApiError::new(400, "confirmOnboarding 参数无效")),
        };
        return api_config::launch_instance_login(
            state,
            target,
            environment,
            instance,
            confirm_onboarding,
            authorization,
        )
        .await;
    }
    if section != "general" {
        return Err(ApiError::new(400, "退出登录仅在会话实例常规页支持"));
    }
    if !can_configure_desktop_api {
        return Err(ApiError::new(403, "退出登录仅限 Elves 本机客户端使用"));
    }
    if !target.installed {
        return Err(ApiError::new(409, "当前实例尚未安装"));
    }
    api_config::logout_instance_account(state, target, environment, instance, authorization).await
}

#[allow(clippy::too_many_arguments)]
async fn execute_general_manual_upgrade(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    force_reload: &mut bool,
    authorization: &HarnessAuthorization,
) -> Result<Value, ApiError> {
    if section != "general" {
        return Err(ApiError::new(400, "手动升级仅在实例常规页支持"));
    }
    let exec = runtime::execute_manual_upgrade(state, target, environment, instance, authorization)
        .await?;
    if exec.upgraded || (exec.ok && !exec.up_to_date) {
        *force_reload = true;
        state
            .controller
            .engines
            .shared_settings()
            .instance_changed(&state.controller, instance);
    }
    Ok(json!({
        "ok": exec.ok,
        "previousVersion": exec.previous_version,
        "currentVersion": exec.current_version,
        "upgraded": exec.upgraded,
        "upToDate": exec.up_to_date,
        "message": exec.message,
        "output": exec.output,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn handle_antigravity_operation(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    operation: &str,
    can_configure_desktop_api: bool,
    allow_account_probe: bool,
    payload: &Value,
    authorization: &HarnessAuthorization,
    install_result_json: Option<Value>,
    mut force_reload: bool,
) -> Result<Value, ApiError> {
    let upgrade_result = match operation {
        "read" | "save" | "install" => None,
        "checkUpdate" => {
            return Err(ApiError::new(
                400,
                "Antigravity 仅支持通过「检查并升级」直接经官方 agy update 检查并更新",
            ));
        }
        "upgrade" => Some(
            execute_general_manual_upgrade(
                state,
                target,
                environment,
                instance,
                section,
                &mut force_reload,
                authorization,
            )
            .await?,
        ),
        _ => return Err(ApiError::new(400, "Antigravity 实例不支持此操作")),
    };
    antigravity_settings(
        state,
        target,
        environment,
        instance,
        section,
        operation == "save",
        can_configure_desktop_api,
        allow_account_probe,
        payload,
        authorization,
        upgrade_result,
        install_result_json,
        force_reload,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn handle_codex_claude_update_operation(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    operation: &str,
    force_reload: &mut bool,
    authorization: &HarnessAuthorization,
) -> Result<(Option<Value>, Option<Value>), ApiError> {
    let mut update_check_json: Option<Value> = None;
    let mut upgrade_result_json: Option<Value> = None;
    if operation == "checkUpdate" {
        if section != "general" {
            return Err(ApiError::new(400, "检查更新仅在实例常规页支持"));
        }
        if target.backend != "codex" {
            return Err(ApiError::new(
                400,
                "该实例需通过「检查并升级」直接经官方 CLI 检查并更新",
            ));
        }
        let fallback_exec = environment
            .executables
            .get("codex")
            .map(String::as_str)
            .unwrap_or("");
        let probed = runtime::probe_local_codex_runtime(fallback_exec, true).await;
        let (latest, has_update, checked_at_ms) = runtime::check_codex_update(
            instance,
            &probed.path,
            probed.version.as_deref(),
            authorization,
        )
        .await?;
        update_check_json = Some(json!({
            "latestVersion": latest,
            "hasUpdate": has_update,
            "checkedAtMs": checked_at_ms,
        }));
    } else if operation == "upgrade" {
        upgrade_result_json = Some(
            execute_general_manual_upgrade(
                state,
                target,
                environment,
                instance,
                section,
                force_reload,
                authorization,
            )
            .await?,
        );
    }
    Ok((update_check_json, upgrade_result_json))
}

#[allow(clippy::too_many_arguments)]
async fn probe_codex_claude_metadata(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    adapter_read_only: bool,
    model_settings: bool,
    force_reload: bool,
    authorization: &HarnessAuthorization,
) -> Result<CodexClaudeMetadata, ApiError> {
    // 用户要求设置操作减少等待：能力、目录与版本探测独立并行准备，普通读取/非模型保存复用缓存。
    // 只有用户明确重新读取或刚升级/安装成功时强制刷新；未安装实例跳过能力与模型目录探测，避免无意义报错。
    let ((capabilities, native_features, mut capability_error), catalog_result, probed_runtime) = tokio::join!(
        async {
            if target.installed {
                settings_capabilities(state, target, instance, section, force_reload).await
            } else {
                (json!({}), json!({}), String::new())
            }
        },
        async {
            if model_settings {
                Some(model_catalog(state, instance, authorization, force_reload).await)
            } else {
                None
            }
        },
        async {
            if section != "general" {
                return None;
            }
            if !target.installed {
                return Some(runtime::ProbedRuntime {
                    path: String::new(),
                    version: None,
                    version_error: String::new(),
                });
            }
            match target.backend.as_str() {
                "codex" if !adapter_read_only => {
                    let fallback_exec = environment
                        .executables
                        .get("codex")
                        .map(String::as_str)
                        .unwrap_or("");
                    Some(runtime::probe_local_codex_runtime(fallback_exec, force_reload).await)
                }
                "codex" => Some(runtime::ProbedRuntime {
                    path: environment
                        .executables
                        .get("codex")
                        .cloned()
                        .unwrap_or_default(),
                    version: None,
                    version_error: String::new(),
                }),
                "claude" => match target.claude_config.as_ref() {
                    Some(config) => match runtime::probe_claude_version(config, force_reload).await
                    {
                        Ok(version) => Some(runtime::ProbedRuntime {
                            path: config.executable.clone(),
                            version: Some(version),
                            version_error: String::new(),
                        }),
                        Err(err) => Some(runtime::ProbedRuntime {
                            path: config.executable.clone(),
                            version: None,
                            version_error: err,
                        }),
                    },
                    None => Some(runtime::ProbedRuntime {
                        path: String::new(),
                        version: None,
                        version_error: "未检测到 Claude CLI 可执行文件".into(),
                    }),
                },
                _ => None,
            }
        }
    );
    let catalog = match catalog_result {
        Some(result) => match result {
            Ok(value) => Some(value),
            Err(failure) if section == "general" => {
                // 合并后模型目录读取失败不能阻断已支持的其他设置；写模型前仍须确认同一实例的目录。
                if !capability_error.is_empty() {
                    capability_error.push(' ');
                }
                capability_error
                    .push_str(&format!("无法读取当前实例模型目录：{}", failure.message));
                None
            }
            Err(failure) => return Err(failure),
        },
        None => None,
    };
    Ok(CodexClaudeMetadata {
        capabilities,
        native_features,
        capability_error,
        catalog,
        probed_runtime,
    })
}

#[allow(clippy::too_many_arguments)]
async fn apply_codex_claude_save(
    state: &WebState,
    target: &ConfigFile,
    directory: &Path,
    instance: &str,
    section: &str,
    text: &str,
    revision: &str,
    document: &Value,
    payload: &Value,
    capabilities: &Value,
    native_features: &Value,
    catalog: Option<&Value>,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let changes = payload["settings"]
        .as_object()
        .filter(|changes| !changes.is_empty())
        .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
    options::validate_changes(
        &target.backend,
        section,
        &payload["settings"],
        if target.backend == "codex" {
            native_features
        } else {
            &capabilities["extraSettings"]
        },
    )?;
    if changes.contains_key("skill") {
        save_instance_skill_change(
            state,
            target,
            instance,
            section,
            text,
            revision,
            document,
            changes,
            payload,
            authorization,
        )
        .await?;
    } else if !save_codex_claude_special_change(
        state,
        target,
        directory,
        instance,
        section,
        text,
        revision,
        document,
        changes,
        payload,
        catalog,
        authorization,
    )
    .await?
    {
        if changes.contains_key("promptSuggestionEnabled")
            && capabilities["promptSuggestions"] != true
        {
            return Err(ApiError::new(409, "当前 Claude CLI 尚未确认支持输入建议"));
        }
        save_native(target, text, revision, payload, authorization).await?;
    }
    if changes.contains_key("ultraReasoningEnabled")
        || changes.contains_key("persistentSideThreads")
        || changes.contains_key("autoCompactPercent") && target.backend == "codex"
        || changes.contains_key("compactionModelEnabled")
        || changes.contains_key("compactionModel")
        || changes.contains_key("compactionModelMode")
        || changes.contains_key("hiddenModelIds")
    {
        state
            .controller
            .engines
            .shared_settings()
            .instance_settings_changed(&state.controller, instance, &payload["settings"]);
    }
    Ok(())
}

/// 处理实例偏好与 Codex 专项开关（隐藏模型、Remote Compaction V2、WebSocket、持久侧边、Ultra、手动压缩模型与自动压缩阈值）。
/// 返回 `Ok(true)` 表示已处理，返回 `Ok(false)` 交由常规 `save_native` 处理。
#[allow(clippy::too_many_arguments)]
async fn save_codex_claude_special_change(
    state: &WebState,
    target: &ConfigFile,
    directory: &Path,
    instance: &str,
    section: &str,
    text: &str,
    revision: &str,
    document: &Value,
    changes: &serde_json::Map<String, Value>,
    payload: &Value,
    catalog: Option<&Value>,
    authorization: &HarnessAuthorization,
) -> Result<bool, ApiError> {
    let expected_pref = payload["expectedPreferenceRevision"].as_str().unwrap_or("");
    if changes.contains_key("hiddenModelIds") {
        // 用户要求所有会话实例统一支持显示模型；写入只保存在 Elves 实例偏好，不修改 Codex/Claude 原生配置文件。
        if section != "general" || changes.len() != 1 || !changes["hiddenModelIds"].is_array() {
            return Err(ApiError::new(
                400,
                "模型显示设置仅支持单独修改当前实例的隐藏名单",
            ));
        }
        let ids = hidden_model_ids(&changes["hiddenModelIds"])?;
        let (preference, _) = preferences(directory)?;
        let previous = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
        validate_hidden_model_selection(&ids, &previous, catalog)?;
        let value = json!(ids);
        save_preferences_patch(
            directory,
            instance,
            &[("hiddenModelIds", &value)],
            Some(expected_pref),
            true,
            authorization,
        )
        .await?;
        return Ok(true);
    }
    if changes.contains_key("remoteCompactionV2") && target.backend == "codex" {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "Remote Compaction V2 开关需要单独保存"));
        }
        let enabled = changes["remoteCompactionV2"]
            .as_bool()
            .ok_or_else(|| ApiError::new(400, "Remote Compaction V2 开关必须为布尔值"))?;
        if payload["expectedRevision"] != revision {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        let updated_text = api_config::apply_codex_remote_compaction_v2(text, enabled)?;
        permissions::save_settings_file(
            target,
            &updated_text,
            &payload["settings"],
            revision,
            authorization,
        )
        .await?;
        return Ok(true);
    }
    if changes.contains_key("responsesWebsocketEnabled") && target.backend == "codex" {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "WebSocket 开关需要单独保存"));
        }
        let enabled = changes["responsesWebsocketEnabled"]
            .as_bool()
            .ok_or_else(|| ApiError::new(400, "WebSocket 开关必须为布尔值"))?;
        if payload["expectedRevision"] != revision {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        let updated_text = api_config::apply_codex_websocket_enabled(text, enabled)?;
        permissions::save_settings_file(
            target,
            &updated_text,
            &payload["settings"],
            revision,
            authorization,
        )
        .await?;
        let codex_home = target.path.parent().unwrap_or(Path::new(""));
        let _ = elves_core::relay_config::sync_instance_model_catalog_websockets_in_home(
            codex_home, enabled,
        );
        return Ok(true);
    }
    if changes.contains_key("persistentSideThreads") {
        if section != "general"
            || target.backend != "codex"
            || changes.len() != 1
            || !changes["persistentSideThreads"].is_boolean()
        {
            return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
        }
        if changes["persistentSideThreads"] == true {
            state
                .controller
                .engines
                .codex()
                .require_persistent_sides()
                .await
                .map_err(crate::authorization_error)?;
        }
        save_preferences_patch(
            directory,
            instance,
            &[("persistentSideThreads", &changes["persistentSideThreads"])],
            Some(expected_pref),
            true,
            authorization,
        )
        .await?;
        return Ok(true);
    }
    if changes.contains_key("ultraReasoningEnabled") {
        if section != "general" || target.backend != "codex" || changes.len() != 1 {
            return Err(ApiError::new(400, "Ultra 开关需要单独保存"));
        }
        let value = &changes["ultraReasoningEnabled"];
        if !value.is_boolean() {
            return Err(ApiError::new(400, "Ultra 开关必须为布尔值"));
        }
        save_preferences_patch(
            directory,
            instance,
            &[("ultraReasoningEnabled", value)],
            Some(expected_pref),
            true,
            authorization,
        )
        .await?;
        return Ok(true);
    }
    save_compaction_preference_change(
        target,
        directory,
        instance,
        section,
        text,
        revision,
        document,
        changes,
        payload,
        catalog,
        expected_pref,
        authorization,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn save_compaction_preference_change(
    target: &ConfigFile,
    directory: &Path,
    instance: &str,
    section: &str,
    text: &str,
    revision: &str,
    document: &Value,
    changes: &serde_json::Map<String, Value>,
    payload: &Value,
    catalog: Option<&Value>,
    expected_pref: &str,
    authorization: &HarnessAuthorization,
) -> Result<bool, ApiError> {
    if try_save_compaction_preference(
        directory,
        instance,
        section,
        changes,
        catalog,
        expected_pref,
        authorization,
    )
    .await?
    {
        return Ok(true);
    }
    if changes.contains_key("autoCompactPercent") && target.backend == "codex" {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
        }
        validate_auto_compact_percent("codex", &changes["autoCompactPercent"])?;
        let (_, current_pref_revision) = preferences(directory)?;
        if current_pref_revision != expected_pref {
            return Err(ApiError::new(409, "实例偏好已变化，请重新读取后再保存"));
        }
        let has_static_limit = !document["model_auto_compact_token_limit"].is_null();
        if has_static_limit {
            if payload["expectedRevision"] != revision {
                return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
            }
            // 清理原生 config.toml 旧静态 model_auto_compact_token_limit，避免与百分比动态换算冲突。
            let cleared = clear_codex_static_auto_compact(text)?;
            permissions::save_settings_file(
                target,
                &cleared,
                &json!({"model_auto_compact_token_limit": null}),
                revision,
                authorization,
            )
            .await?;
        }
        save_preferences_patch(
            directory,
            instance,
            &[("autoCompactPercent", &changes["autoCompactPercent"])],
            Some(expected_pref),
            true,
            authorization,
        )
        .await?;
        return Ok(true);
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
async fn save_instance_skill_change(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
    text: &str,
    revision: &str,
    document: &Value,
    changes: &serde_json::Map<String, Value>,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    if target.backend == "claude" {
        if section != "skills" || changes.len() != 1 {
            return Err(ApiError::new(400, "Claude Skill 开关需要单独保存"));
        }
        if payload["expectedRevision"] != revision {
            return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
        }
        let native = state
            .controller
            .call_authorized(
                "skills",
                json!({"instanceId":instance,"forceReload":true}),
                authorization,
            )
            .await
            .map_err(crate::authorization_error)?;
        let mut native = crate::native_result(native)?;
        decorate_claude_skill_inventory(&mut native, document)?;
        let change = &changes["skill"];
        let row = native["data"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["id"] == change["id"]))
            .ok_or_else(|| ApiError::new(409, "Claude Skill 已不在当前实例中，请重新读取"))?;
        if row["canToggle"] != true {
            return Err(ApiError::new(403, "该 Claude Skill 由插件或原生策略管理"));
        }
        let updated = updated_claude_skill_override(text, change)?;
        permissions::save_settings_file(
            target,
            &updated,
            &payload["settings"],
            revision,
            authorization,
        )
        .await?;
        state
            .controller
            .engines
            .shared_settings()
            .instance_settings_changed(&state.controller, instance, &payload["settings"]);
        return Ok(());
    }
    if section != "skills"
        || target.backend != "codex"
        || instance != "codex:local"
        || changes.len() != 1
    {
        return Err(ApiError::new(400, "该实例尚不支持原生技能启停"));
    }
    if payload["expectedRevision"] != revision {
        return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
    }
    state
        .controller
        .engines
        .codex()
        .settings_skills(&target.home, Some(&changes["skill"]), authorization)
        .await
        .map_err(crate::authorization_error)?;
    state
        .controller
        .engines
        .shared_settings()
        .instance_settings_changed(&state.controller, instance, &payload["settings"]);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn build_codex_claude_cache_and_compaction_rows(
    target: &ConfigFile,
    document: &Value,
    preference_entry: &Value,
    catalog: Option<&Value>,
    adapter_read_only: bool,
    values: &mut Value,
    extra_settings: Vec<Value>,
) -> Result<Vec<Value>, ApiError> {
    let (
        (context_value, context_row),
        (compact_value, compact_row),
        (cache_ttl_value, cache_ttl_row),
    ) = if target.backend == "codex" {
        let ctx = codex_context_window_row(document, adapter_read_only);
        let cmp =
            codex_auto_compact_row(&preference_entry["autoCompactPercent"], adapter_read_only)?;
        let ttl = (Value::Null, unsupported_prompt_cache_ttl_row(""));
        (ctx, cmp, ttl)
    } else {
        (
            claude_context_window_row(document),
            claude_auto_compact_row(document),
            claude_prompt_cache_ttl_row(document),
        )
    };
    let comp_enabled = parse_compaction_model_enabled(&preference_entry["compactionModelEnabled"])?;
    let comp_model = parse_compaction_model(&preference_entry["compactionModel"])?;
    let comp_mode = parse_compaction_model_mode(&preference_entry["compactionModelMode"])?;
    values["contextWindow"] = context_value;
    values["autoCompactPercent"] = compact_value;
    values["promptCacheTtl"] = cache_ttl_value;
    values["compactionModelEnabled"] = json!(comp_enabled);
    values["compactionModel"] = json!(comp_model.as_deref().unwrap_or("session"));
    values["compactionModelMode"] = json!(comp_mode.as_str());
    let compaction_model_row = compaction_model_row(
        catalog,
        comp_enabled,
        comp_model.as_deref(),
        comp_mode,
        adapter_read_only,
        adapter_read_only
            .then(|| "该 Codex 实例的独立执行适配器尚未接入，手动压缩模型仅供查看。".to_owned()),
    );
    let (mut cache_rows, other_rows): (Vec<Value>, Vec<Value>) = extra_settings
        .into_iter()
        .partition(|row| row["group"] == "缓存与压缩");
    // 缓存与压缩 5 项顺序统一：上下文大小 → 自动压缩阈值 → 缓存时间 → 手动压缩模型 → 压缩提示词；Codex 末尾追加第 6 项 Remote Compaction V2。
    let mut ordered_cache = vec![
        context_row,
        compact_row,
        cache_ttl_row,
        compaction_model_row,
    ];
    ordered_cache.append(&mut cache_rows);
    if target.backend == "codex" {
        let (rc_value, rc_row) =
            api_config::codex_remote_compaction_v2_row(document, adapter_read_only);
        values["remoteCompactionV2"] = rc_value;
        ordered_cache.push(rc_row);
    } else if target.backend == "claude" {
        // 用户要求 Claude 的「压缩提示词」改为不支持，右侧展示纯文字「不支持」且不保留冗余描述。
        values["compactionPrompt"] = Value::Null;
        ordered_cache.push(unsupported_compaction_prompt_row(""));
    }
    ordered_cache.extend(other_rows);
    Ok(ordered_cache)
}

#[allow(clippy::too_many_arguments)]
fn build_codex_claude_response_locked(
    state: &WebState,
    target: &ConfigFile,
    directory: &Path,
    instance: &str,
    section: &str,
    document: &Value,
    revision: &str,
    capabilities: &Value,
    native_features: &Value,
    capability_error: &str,
    catalog: Option<Value>,
    adapter_read_only: bool,
    model_settings: bool,
    updated: bool,
) -> Result<(Value, Value), ApiError> {
    let (preference, preference_revision) = preferences(directory)?;
    let preference_entry = preference["instances"][instance].clone();
    let mut values = match section {
        "general" => general_view(&target.backend, document)?,
        _ => json!({}),
    };
    if target.backend == "codex" && section == "general" {
        values["persistentSideThreads"] = json!(persistent_sides_enabled(directory, instance)?);
    }
    if section == "general" && model_settings {
        values["ultraReasoningEnabled"] = json!(ultra_enabled(directory, instance)?);
    }
    if model_settings {
        values["hiddenModelIds"] = json!(hidden_model_ids(&preference_entry["hiddenModelIds"])?);
    }
    let mut extra_settings = if target.installed {
        options::append_view(
            &target.backend,
            section,
            document,
            &mut values,
            if target.backend == "codex" {
                native_features
            } else {
                &capabilities["extraSettings"]
            },
        )
    } else {
        Vec::new()
    };
    if section == "general" && target.installed {
        extra_settings = build_codex_claude_cache_and_compaction_rows(
            target,
            document,
            &preference_entry,
            catalog.as_ref(),
            adapter_read_only,
            &mut values,
            extra_settings,
        )?;
    }
    let websocket_view = if target.installed && target.backend == "codex" && section == "general" {
        let view = api_config::codex_websocket_view(document, adapter_read_only);
        values["responsesWebsocketEnabled"] = view["enabled"].clone();
        Some(view)
    } else {
        None
    };
    let (settings_epoch, instance_revision) = state
        .controller
        .engines
        .shared_settings()
        .instance_version();
    let mut response = json!({
        "ok":true,"instanceId":instance,"backend":target.backend,
        "settingsEpoch":settings_epoch,"instanceRevision":instance_revision,
        "path":target.display,"revision":revision,"preferenceRevision":preference_revision,
        "settings":values,"capabilities":capabilities,"capabilityError":capability_error,
        "extraSettings":extra_settings,
        "readOnly":state.settings.read_only||adapter_read_only,
        "readOnlyReason":if adapter_read_only {
            "该 Codex 实例的独立执行适配器尚未接入，原生配置仅供查看。"
        } else {""},
        "updated":updated
    });
    if let Some(ws) = websocket_view {
        response["websocket"] = ws;
    }
    if let Some(mut catalog) = catalog {
        // 统一按同一锁视角下的当前原生配置与实例偏好叠加可见性标记，保证 settings.hiddenModelIds 与 models 一致。
        if target.backend == "claude" {
            let is_api_mode = api_config::is_claude_api_mode(document);
            catalog = decorate_claude_model_visibility_for_mode(
                directory,
                instance,
                catalog,
                is_api_mode,
            )?;
        } else if target.backend == "codex" {
            catalog = decorate_model_visibility(directory, instance, catalog)?;
        }
        response["models"] = catalog["data"].clone();
    }
    Ok((response, preference_entry))
}

async fn load_codex_claude_extension_inventory(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
    document: &Value,
    authorization: &HarnessAuthorization,
    claude_mcp_wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Value, ApiError> {
    let mut inventory = extension_view(section, &target.backend, document)?;
    if target.backend == "codex" && ["skills", "hooks"].contains(&section) {
        if instance != "codex:local" {
            return Err(ApiError::new(
                409,
                "该 Codex 实例的独立执行适配器尚未接入，未改投本机实例",
            ));
        }
        let native = if section == "skills" {
            state
                .controller
                .engines
                .codex()
                .settings_skills(&target.home, None, authorization)
                .await
        } else {
            state
                .controller
                .engines
                .codex()
                .settings_hooks(&target.home)
                .await
        }
        .map_err(crate::authorization_error)?;
        inventory["data"] = native["data"].clone();
        inventory["message"] = native["message"].clone();
    } else if target.backend == "claude" && section == "skills" {
        let native = state
            .controller
            .call_authorized(
                "skills",
                json!({"instanceId":instance,"forceReload":true}),
                authorization,
            )
            .await
            .map_err(crate::authorization_error)?;
        let mut native = crate::native_result(native)?;
        decorate_claude_skill_inventory(&mut native, document)?;
        inventory["data"] = native["data"].clone();
        inventory["message"] = json!(if state.settings.read_only {
            "只读访问不会启动 Claude Skill 探测，请在该实例的原生 CLI 中查看。"
        } else {
            "由所选实例的 Claude CLI 返回；开关保存到该实例的 skillOverrides。"
        });
    } else if target.backend == "claude" && section == "mcp" {
        let claude_config = target
            .claude_config
            .as_ref()
            .ok_or_else(|| ApiError::new(409, "未检测到 Claude 实例运行配置"))?;
        inventory = claude_mcp(state, claude_config, authorization, claude_mcp_wake_policy).await?;
    }
    Ok(inventory)
}

fn claude_mcp_wake_policy(force_reload: bool, payload: &Value) -> crate::wsl_gateway::WakePolicy {
    if force_reload || payload["manualRefresh"] == true || payload["allowWake"] == true {
        crate::wsl_gateway::WakePolicy::AllowWake(crate::wsl_gateway::WakeReason::UserManualRefresh)
    } else {
        crate::wsl_gateway::WakePolicy::RequireRunning
    }
}

pub(super) fn settings_wake_policy(
    write_like: bool,
    force_reload: bool,
    payload: &Value,
) -> crate::wsl_gateway::WakePolicy {
    if write_like {
        crate::wsl_gateway::WakePolicy::AllowWake(crate::wsl_gateway::WakeReason::UserConfigSave)
    } else {
        claude_mcp_wake_policy(force_reload, payload)
    }
}

pub(super) async fn guard_settings_wsl_path(
    path: &std::path::Path,
    wake_policy: crate::wsl_gateway::WakePolicy,
    label: &str,
) -> Result<(), ApiError> {
    crate::wsl_gateway::guard_wsl_unc_path(path, wake_policy)
        .await
        .map_err(|stopped| {
            ApiError::new(
                503,
                format!(
                    "WSL 发行版 {} 当前已停止，暂不自动唤醒以读取{label}",
                    stopped.distro
                ),
            )
            .with_error_code("WSL_STOPPED")
        })
}

#[cfg(all(test, windows))]
mod opt046_must4_tests {
    use super::*;

    #[tokio::test]
    async fn opt046_must4_claude_mcp_wake_policy_and_stopped_gate() {
        use crate::wsl_gateway::{WakePolicy, WakeReason};
        assert_eq!(
            claude_mcp_wake_policy(false, &json!({})),
            WakePolicy::RequireRunning
        );
        assert_eq!(
            settings_wake_policy(true, false, &json!({})),
            WakePolicy::AllowWake(WakeReason::UserConfigSave)
        );
        for (force, payload) in [
            (true, json!({})),
            (false, json!({"manualRefresh": true})),
            (false, json!({"allowWake": true})),
        ] {
            assert_eq!(
                claude_mcp_wake_policy(force, &payload),
                WakePolicy::AllowWake(WakeReason::UserManualRefresh)
            );
        }

        let distro = "opt046-must4-claude-mcp";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let dir = tempfile::tempdir().unwrap();
        let wsl_env = crate::preferences::test_wsl_environment(distro);
        crate::preferences::fixture_environments(dir.path(), vec![wsl_env]).await;
        let controller = crate::HarnessController::new(dir.path().to_path_buf()).unwrap();
        let dev = controller
            .auth
            .attach_test_desktop_device("must4-desktop")
            .await;
        let auth = controller.authorization(dev.clone(), None);
        let web = WebState {
            desktop: true,
            controller,
            settings: crate::RemoteAccessSettings::default(),
        };
        let cfg = crate::claude::WslConfig {
            distribution: distro.into(),
            user: "elves-test".into(),
            executable: "/usr/local/bin/claude".into(),
        };
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        // 1) 从外层真实分发入口 settings_inner 发起默认首屏 general 与 mcp 的被动只读（forceReload=false）：
        //    必须在进入 probe_codex_claude_metadata 或触碰 target.path（9P）前即被 RequireRunning 拦住返 503。
        for (backend, section) in [
            ("claude", "general"),
            ("claude", "mcp"),
            ("antigravity", "mcp"),
        ] {
            let err = settings_inner(
                &web,
                dev.clone(),
                json!({
                    "instanceId": crate::instances::id(backend, distro, "elves-test"),
                    "section": section,
                    "operation": "read",
                    "forceReload": false
                }),
                false,
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.status_code(),
                503,
                "{backend}/{section} 停机只读须返 503"
            );
            assert_eq!(err.error_code(), Some("WSL_STOPPED"));
        }
        let b_after_outer =
            crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        assert!(
            b_after_outer >= b0 + 3,
            "外层 settings_inner 读取停机 WSL Claude(general/mcp) 与 AGY(mcp) 设置前均须命中 RequireRunning 门控"
        );
        // 2) 内层 claude_mcp 在 RequireRunning 下同样零唤醒返回 503。
        let err = claude_mcp(&web, &cfg, &auth, WakePolicy::RequireRunning)
            .await
            .unwrap_err();
        assert_eq!(err.status_code(), 503);
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 4);

        // 3) R2-MUST-4：AGY operation="upgrade" 在停机 WSL 下须走 AllowWake，绝不因 RequireRunning 返 503 吞掉 upgradeResult。
        let w_pre_upg = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let upg_res = settings_inner(
            &web,
            dev,
            json!({
                "instanceId": crate::instances::id("antigravity", distro, "elves-test"),
                "section": "general",
                "operation": "upgrade",
                "forceReload": false
            }),
            false,
        )
        .await;
        match &upg_res {
            Ok(body) => assert!(
                body["upgradeResult"].is_object(),
                "AGY upgrade 成功响应必须保留 upgradeResult"
            ),
            Err(err) => assert_ne!(
                err.error_code(),
                Some("WSL_STOPPED"),
                "AGY operation=upgrade 不得被 RequireRunning 返 WSL_STOPPED 吞掉 upgradeResult：{}",
                err.message
            ),
        }
        assert!(
            crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro)
                >= w_pre_upg + 2,
            "AGY upgrade 在 agy_update 与 antigravity_settings 门控均须经 AllowWake 记账"
        );
    }
}
