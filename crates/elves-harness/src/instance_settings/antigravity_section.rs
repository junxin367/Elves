use serde_json::{Value, json};

use super::api_config;
use super::catalog_visibility::{
    decorate_model_visibility, hidden_model_ids, parse_disable_auto_update_pref,
    persistent_sides_enabled, preferences, save_preferences_patch, validate_hidden_model_selection,
};
use super::compaction_and_context::{
    antigravity_auto_compact_row, antigravity_auto_compact_version_gate,
    antigravity_context_window_row, compaction_model_row, parse_compaction_model,
    parse_compaction_model_enabled, parse_compaction_model_mode, try_save_compaction_preference,
    unsupported_compaction_prompt_row, unsupported_prompt_cache_ttl_row,
    validate_auto_compact_percent, validate_context_window,
};
use super::native_config::model_catalog;
use super::runtime;
use crate::permissions::{self, ConfigFile};
use crate::{ApiError, HarnessAuthorization, WebState};

#[cfg(test)]
pub(super) fn parse_semver(text: &str) -> Option<(u64, u64, u64)> {
    runtime::parse_semver_tuple(text)
}

async fn antigravity_version(
    config: &crate::antigravity::acp::EnvConfig,
    force: bool,
) -> Result<((u64, u64, u64), String), String> {
    runtime::probe_antigravity_version(config, force).await
}

struct AntigravityProbe {
    catalog: Option<Value>,
    version_result: Option<Result<((u64, u64, u64), String), String>>,
    version_tuple: Option<Result<(u64, u64, u64), String>>,
    catalog_unauthenticated: bool,
    capability_error: String,
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn antigravity_settings(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    section: &str,
    write: bool,
    can_configure_desktop_api: bool,
    allow_account_probe: bool,
    payload: &Value,
    authorization: &HarnessAuthorization,
    upgrade_result: Option<Value>,
    install_result: Option<Value>,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let gemini_root = target
        .antigravity_root
        .as_deref()
        .ok_or_else(|| ApiError::new(404, "无法确认该 Antigravity 实例的配置目录"))?;
    let directory = &state.controller.state_dir;
    let probe = probe_antigravity_catalog_and_version(
        state,
        target,
        instance,
        section,
        authorization,
        force_reload,
    )
    .await?;

    // OPT-036：读取已启用实例的钩子页时（非只读访问），先在独占写锁下按需完成首次受管钩子自动安装/升级。
    let auto_reconcile_hooks = !write
        && section == "hooks"
        && !state.settings.read_only
        && target.installed
        && state
            .controller
            .engines
            .shared_settings()
            .enabled_instance_ids_with_prefix("antigravity:")
            .await
            .iter()
            .any(|id| id == instance);
    // 按目标实例作用域隔离读写锁：与 permissions / mcp 共用同一把实例锁，只读共享、写独占且跨实例互不阻塞。
    let _serial = permissions::config_lock_for(instance, write || auto_reconcile_hooks).await;
    let mut updated = false;

    if auto_reconcile_hooks {
        let is_local = target
            .antigravity_config
            .as_ref()
            .is_none_or(|c| c.is_local());
        let hook_target = crate::managed_hooks::AntigravityHookTarget {
            instance_id: instance,
            is_local,
            distribution: &environment.distribution,
            user: &environment.user,
            gemini_root,
            user_home_root: target.antigravity_home_root.as_deref(),
            instance_home_display: (!target.home.is_empty()).then_some(target.home.as_str()),
        };
        if matches!(
            crate::managed_hooks::reconcile_antigravity_managed_hooks(directory, &hook_target),
            Ok(crate::managed_hooks::ReconcileHooksOutcome::InstalledOrUpdated)
        ) {
            state
                .controller
                .engines
                .antigravity()
                .on_hooks_settings_changed(instance)
                .await;
        }
    }

    if write {
        apply_antigravity_write(
            state,
            target,
            environment,
            gemini_root,
            instance,
            section,
            payload,
            probe.catalog.as_ref(),
            probe.version_tuple.as_ref(),
            authorization,
        )
        .await?;
        updated = true;
    }

    let (preference, preference_revision) = preferences(directory)?;
    let (values, revision, path_display, inventory, extra_settings) =
        build_antigravity_section_view(
            target,
            gemini_root,
            directory,
            instance,
            section,
            state.settings.read_only,
            &preference,
            probe.catalog.as_ref(),
            probe.version_tuple.as_ref(),
        )?;

    drop(_serial);
    authorization
        .check()
        .await
        .map_err(crate::authorization_error)?;
    let (settings_epoch, instance_revision) = state
        .controller
        .engines
        .shared_settings()
        .instance_version();
    let side_supported = probe
        .catalog
        .as_ref()
        .and_then(|c| c["nativeCapabilities"]["side"].as_bool())
        .or(match target.antigravity_config.as_ref() {
            Some(cfg) => {
                state
                    .controller
                    .engines
                    .antigravity()
                    .cached_side_support(cfg)
                    .await
            }
            None => None,
        });
    let mut response = json!({
        "ok": true,
        "instanceId": instance,
        "backend": "antigravity",
        "settingsEpoch": settings_epoch,
        "instanceRevision": instance_revision,
        "path": path_display,
        "revision": revision,
        "preferenceRevision": preference_revision,
        "settings": values,
        "capabilities": {
            "sideThreads": side_supported,
        },
        "capabilityError": probe.capability_error,
        "extraSettings": extra_settings,
        "readOnly": state.settings.read_only,
        "readOnlyReason": "",
        "updated": updated,
    });
    if let Some(cat) = probe.catalog {
        let decorated = decorate_model_visibility(directory, instance, cat)?;
        response["models"] = decorated["data"].clone();
    } else if target.installed && section == "general" {
        response["models"] = json!([]);
    }
    if let Some(inv) = inventory {
        response["inventory"] = inv;
    }
    if section == "general" {
        populate_antigravity_general_runtime(
            &mut response,
            state,
            target,
            environment,
            instance,
            &preference["instances"][instance],
            &probe.version_result,
            &probe.version_tuple,
            probe.catalog_unauthenticated,
            can_configure_desktop_api,
            allow_account_probe,
            force_reload,
            upgrade_result,
            install_result,
        )
        .await;
    }
    Ok(response)
}

async fn probe_antigravity_catalog_and_version(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
    authorization: &HarnessAuthorization,
    force_reload: bool,
) -> Result<AntigravityProbe, ApiError> {
    let model_settings = target.installed && section == "general";
    let mut capability_error = String::new();
    let (catalog_result, version_result) = tokio::join!(
        async {
            if model_settings {
                Some(model_catalog(state, instance, authorization, force_reload).await)
            } else {
                None
            }
        },
        async {
            if target.installed && section == "general" {
                match target.antigravity_config.as_ref() {
                    Some(config) => Some(antigravity_version(config, force_reload).await),
                    None => Some(Err("未找到当前 Antigravity CLI 可执行路径".to_owned())),
                }
            } else {
                None
            }
        }
    );
    let version_tuple: Option<Result<(u64, u64, u64), String>> = version_result
        .as_ref()
        .map(|res| res.as_ref().map(|(tuple, _)| *tuple).map_err(Clone::clone));
    let mut catalog_unauthenticated = false;
    let catalog = match catalog_result {
        Some(Ok(value)) => Some(value),
        Some(Err(failure)) if failure.is_device_auth() => return Err(failure),
        Some(Err(failure)) if section == "general" => {
            if failure.is_backend_auth_required() {
                catalog_unauthenticated = true;
            }
            capability_error =
                format!("无法读取当前 Antigravity 实例模型目录：{}", failure.message);
            None
        }
        Some(Err(failure)) => return Err(failure),
        None => None,
    };
    Ok(AntigravityProbe {
        catalog,
        version_result,
        version_tuple,
        catalog_unauthenticated,
        capability_error,
    })
}

#[allow(clippy::too_many_arguments)]
async fn apply_antigravity_write(
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    gemini_root: &std::path::Path,
    instance: &str,
    section: &str,
    payload: &Value,
    catalog: Option<&Value>,
    version_tuple: Option<&Result<(u64, u64, u64), String>>,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let changes = payload["settings"]
        .as_object()
        .filter(|changes| !changes.is_empty())
        .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
    match section {
        "general" => {
            save_antigravity_general_or_models_change(
                state,
                target,
                instance,
                section,
                changes,
                payload,
                catalog,
                version_tuple,
                authorization,
            )
            .await?;
        }
        "mcp" => {
            if changes.len() != 1 || !changes.contains_key("server") {
                return Err(ApiError::new(400, "只允许切换已有 Antigravity MCP 服务"));
            }
            crate::antigravity::local_store::update_mcp_server_enabled(
                gemini_root,
                payload["expectedRevision"].as_str().unwrap_or(""),
                &changes["server"],
                authorization,
            )
            .await?;
        }
        "hooks" => {
            if changes.len() != 1 || !changes.contains_key("hook") {
                return Err(ApiError::new(400, "只允许操作单个 Antigravity 钩子条目"));
            }
            let hook_change = &changes["hook"];
            let expected_rev = payload["expectedRevision"].as_str().unwrap_or("");
            if let Some(action) = hook_change["action"].as_str() {
                let hook_id = hook_change["id"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.len() <= 200)
                    .ok_or_else(|| ApiError::new(400, "请选择当前实例的受管钩子"))?;
                let is_local = target
                    .antigravity_config
                    .as_ref()
                    .is_none_or(|c| c.is_local());
                let hook_target = crate::managed_hooks::AntigravityHookTarget {
                    instance_id: instance,
                    is_local,
                    distribution: &environment.distribution,
                    user: &environment.user,
                    gemini_root,
                    user_home_root: target.antigravity_home_root.as_deref(),
                    instance_home_display: (!target.home.is_empty())
                        .then_some(target.home.as_str()),
                };
                crate::managed_hooks::apply_antigravity_managed_hook_action(
                    &state.controller.state_dir,
                    &hook_target,
                    expected_rev,
                    hook_id,
                    action,
                    authorization,
                )
                .await?;
            } else {
                let is_local = target
                    .antigravity_config
                    .as_ref()
                    .is_none_or(|c| c.is_local());
                let wsl_write_target = (!is_local)
                    .then_some((environment.distribution.as_str(), environment.user.as_str()));
                crate::antigravity::local_store::update_hook_enabled(
                    gemini_root,
                    expected_rev,
                    hook_change,
                    wsl_write_target,
                    authorization,
                )
                .await?;
            }
            state
                .controller
                .engines
                .antigravity()
                .on_hooks_settings_changed(instance)
                .await;
        }
        "skills" => {
            return Err(ApiError::new(
                400,
                "Antigravity Skills 按用户目录自动发现，暂不支持单独开关",
            ));
        }
        _ => return Err(ApiError::new(400, "不支持的 Antigravity 设置分类")),
    }
    if changes.contains_key("contextWindow") || changes.contains_key("autoCompactPercent") {
        // 保存 Antigravity 上下文大小或自动压缩阈值后，立即刷新已打开会话的上下文圆圈，
        // 并关闭该实例空闲中的 agy acp 进程，使下一轮直接以新的 AGY_CLI_AUTO_COMPACT_OVERRIDE 启动。
        state
            .controller
            .engines
            .antigravity()
            .on_context_settings_changed(instance)
            .await;
    }
    state
        .controller
        .engines
        .shared_settings()
        .instance_settings_changed(&state.controller, instance, &payload["settings"]);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn save_antigravity_general_or_models_change(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
    changes: &serde_json::Map<String, Value>,
    payload: &Value,
    catalog: Option<&Value>,
    version_tuple: Option<&Result<(u64, u64, u64), String>>,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    let directory = &state.controller.state_dir;
    let expected_pref = payload["expectedPreferenceRevision"].as_str().unwrap_or("");
    if changes.contains_key("hiddenModelIds") {
        if changes.len() != 1 || !changes["hiddenModelIds"].is_array() {
            return Err(ApiError::new(
                400,
                "模型显示设置仅支持单独修改当前 Antigravity 实例的隐藏名单",
            ));
        }
        let ids = hidden_model_ids(&changes["hiddenModelIds"])?;
        let (preference, _) = preferences(directory)?;
        let previous = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
        validate_hidden_model_selection(&ids, &previous, catalog)?;
        let value = json!(ids);
        return save_preferences_patch(
            directory,
            instance,
            &[("hiddenModelIds", &value)],
            Some(expected_pref),
            true,
            authorization,
        )
        .await;
    }
    if changes.contains_key("contextWindow") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "上下文大小需要单独保存"));
        }
        let version = version_tuple
            .ok_or_else(|| ApiError::new(409, "当前 Antigravity 实例不支持上下文大小"))?;
        let (blocked, reason) = antigravity_auto_compact_version_gate(version, "上下文大小");
        if blocked {
            return Err(ApiError::new(
                409,
                reason.unwrap_or_else(|| "当前 Antigravity 实例不支持上下文大小".into()),
            ));
        }
        validate_context_window("antigravity", &changes["contextWindow"])?;
        return save_preferences_patch(
            directory,
            instance,
            &[("contextWindow", &changes["contextWindow"])],
            Some(expected_pref),
            true,
            authorization,
        )
        .await;
    }
    if changes.contains_key("autoCompactPercent") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "自动压缩阈值需要单独保存"));
        }
        let version = version_tuple
            .ok_or_else(|| ApiError::new(409, "当前 Antigravity 实例不支持自动压缩阈值"))?;
        let (blocked, reason) = antigravity_auto_compact_version_gate(version, "自动压缩阈值");
        if blocked {
            return Err(ApiError::new(
                409,
                reason.unwrap_or_else(|| "当前 Antigravity 实例不支持自动压缩阈值".into()),
            ));
        }
        validate_auto_compact_percent("antigravity", &changes["autoCompactPercent"])?;
        return save_preferences_patch(
            directory,
            instance,
            &[("autoCompactPercent", &changes["autoCompactPercent"])],
            Some(expected_pref),
            true,
            authorization,
        )
        .await;
    }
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
        return Ok(());
    }
    if changes.contains_key("disableAutoUpdate") {
        if section != "general" || changes.len() != 1 {
            return Err(ApiError::new(400, "禁用自动升级开关需要单独保存"));
        }
        let disabled = changes["disableAutoUpdate"]
            .as_bool()
            .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
        // 用户要求（2026-12-06）：Antigravity 禁用自动升级持久化到实例偏好，调度层跳过启动/空闲自动 agy update。
        let value = json!(disabled);
        return save_preferences_patch(
            directory,
            instance,
            &[("disableAutoUpdate", &value)],
            Some(expected_pref),
            true,
            authorization,
        )
        .await;
    }
    if changes.contains_key("persistentSideThreads") {
        if section != "general"
            || changes.len() != 1
            || !changes["persistentSideThreads"].is_boolean()
        {
            return Err(ApiError::new(400, "持久侧边开关需要单独保存布尔值"));
        }
        if changes["persistentSideThreads"] == true {
            let side_supported = catalog
                .and_then(|c| c["nativeCapabilities"]["side"].as_bool())
                .or(match target.antigravity_config.as_ref() {
                    Some(cfg) => {
                        state
                            .controller
                            .engines
                            .antigravity()
                            .cached_side_support(cfg)
                            .await
                    }
                    None => None,
                });
            if side_supported == Some(false) {
                return Err(ApiError::new(
                    409,
                    "当前 Antigravity CLI 版本不支持侧边会话（需要 ACP session/fork 与 systemPrompt.append 能力），请先升级 agy CLI 后再开启",
                ));
            }
        }
        // 用户要求（2026-12-07）：Antigravity 持久侧边会话开关与 Codex 共享同一实例偏好键 `persistentSideThreads`（默认关闭）。
        return save_preferences_patch(
            directory,
            instance,
            &[("persistentSideThreads", &changes["persistentSideThreads"])],
            Some(expected_pref),
            true,
            authorization,
        )
        .await;
    }
    Err(ApiError::new(400, "不支持的 Antigravity 实例设置"))
}

#[allow(clippy::too_many_arguments)]
fn build_antigravity_section_view(
    target: &ConfigFile,
    gemini_root: &std::path::Path,
    directory: &std::path::Path,
    instance: &str,
    section: &str,
    read_only: bool,
    preference: &Value,
    catalog: Option<&Value>,
    version_tuple: Option<&Result<(u64, u64, u64), String>>,
) -> Result<(Value, String, String, Option<Value>, Vec<Value>), ApiError> {
    let mut extra_settings = Vec::new();
    let (values, revision, path_display, inventory) = match section {
        "general" => {
            let (_, rev) = permissions::read_file(&target.path)?;
            let hidden = hidden_model_ids(&preference["instances"][instance]["hiddenModelIds"])?;
            let mut map = json!({
                "hiddenModelIds": hidden,
            });
            if section == "general" && target.installed {
                let version = version_tuple
                    .cloned()
                    .unwrap_or_else(|| Err("未检测到 Antigravity CLI 版本".to_owned()));
                let disable_auto_update = parse_disable_auto_update_pref(
                    &preference["instances"][instance]["disableAutoUpdate"],
                )?;
                let persistent_sides = persistent_sides_enabled(directory, instance)?;
                let (context_value, context_row) = antigravity_context_window_row(
                    &preference["instances"][instance]["contextWindow"],
                    &version,
                )?;
                let (value, row) = antigravity_auto_compact_row(
                    &preference["instances"][instance]["autoCompactPercent"],
                    &version,
                )?;
                let comp_enabled = parse_compaction_model_enabled(
                    &preference["instances"][instance]["compactionModelEnabled"],
                )?;
                let comp_model =
                    parse_compaction_model(&preference["instances"][instance]["compactionModel"])?;
                let comp_mode = parse_compaction_model_mode(
                    &preference["instances"][instance]["compactionModelMode"],
                )?;
                // 缓存与压缩 5 项顺序统一：上下文大小 → 自动压缩阈值 → 缓存时间 → 手动压缩模型 → 压缩提示词。
                map["disableAutoUpdate"] = json!(disable_auto_update);
                map["persistentSideThreads"] = json!(persistent_sides);
                map["contextWindow"] = context_value;
                map["autoCompactPercent"] = value;
                map["promptCacheTtl"] = Value::Null;
                map["compactionModelEnabled"] = json!(comp_enabled);
                map["compactionModel"] = json!(comp_model.as_deref().unwrap_or("session"));
                map["compactionModelMode"] = json!(comp_mode.as_str());
                map["compactionPrompt"] = Value::Null;
                extra_settings.push(context_row);
                extra_settings.push(row);
                extra_settings.push(unsupported_prompt_cache_ttl_row(""));
                extra_settings.push(compaction_model_row(
                    catalog,
                    comp_enabled,
                    comp_model.as_deref(),
                    comp_mode,
                    false,
                    None,
                ));
                extra_settings.push(unsupported_compaction_prompt_row(""));
            }
            (map, rev, target.display.clone(), None)
        }
        "skills" => {
            let (_, rev) = permissions::read_file(&target.path)?;
            let inv = crate::antigravity::local_store::scan_local_skills(
                gemini_root,
                target.antigravity_home_root.as_deref(),
            )?;
            (
                json!({}),
                rev,
                format!(
                    "{}/antigravity/skills",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        "mcp" => {
            let (inv, rev) = crate::antigravity::local_store::read_mcp_inventory(gemini_root)?;
            (
                json!({}),
                rev,
                format!(
                    "{}/config/mcp_config.json",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        "hooks" => {
            let is_local = target
                .antigravity_config
                .as_ref()
                .is_none_or(|c| c.is_local());
            let (inv, rev) = crate::antigravity::local_store::read_hooks_inventory_with_managed(
                gemini_root,
                is_local,
                read_only,
            )?;
            (
                json!({}),
                rev,
                format!(
                    "{}/config/hooks.json",
                    target
                        .display
                        .trim_end_matches("/config/config.json")
                        .trim_end_matches(['/', '\\'])
                ),
                Some(inv),
            )
        }
        _ => return Err(ApiError::new(400, "实例设置分类无效")),
    };
    Ok((values, revision, path_display, inventory, extra_settings))
}

#[allow(clippy::too_many_arguments)]
async fn populate_antigravity_general_runtime(
    response: &mut Value,
    state: &WebState,
    target: &ConfigFile,
    environment: &crate::preferences::Environment,
    instance: &str,
    preference_entry: &Value,
    version_result: &Option<Result<((u64, u64, u64), String), String>>,
    version_tuple: &Option<Result<(u64, u64, u64), String>>,
    catalog_unauthenticated: bool,
    can_configure_desktop_api: bool,
    allow_account_probe: bool,
    force_reload: bool,
    upgrade_result: Option<Value>,
    install_result: Option<Value>,
) {
    if target.installed {
        // 若本次请求刚经 ACP 模型目录探测明确确认 401 未登录，不再在同一请求内重复触发后台额度/TUI 重探
        // （即使本机残留旧 app_storage.json 也不再白拉起后台 TUI）。
        let allow_post_catalog_probe = allow_account_probe && !catalog_unauthenticated;
        let force_account_reprobe = force_reload && !catalog_unauthenticated;
        let agy_cli_supports_1_5_28 = match version_tuple {
            Some(Ok(ver)) => *ver >= crate::antigravity::AGY_1_5_28_MIN_VERSION,
            _ => state
                .controller
                .engines
                .antigravity()
                .cached_cli_supports_1_5_28(instance)
                .await
                .unwrap_or(false),
        };
        response["connection"] = api_config::connection_view(
            state,
            instance,
            target,
            &json!({}),
            preference_entry,
            can_configure_desktop_api,
            false,
            allow_post_catalog_probe,
            force_account_reprobe,
            agy_cli_supports_1_5_28,
        )
        .await;
    }
    let (probed_version, version_error) = match version_result {
        Some(Ok((_, display))) => (Some(display.clone()), String::new()),
        Some(Err(err)) => (None, err.clone()),
        None => (None, String::new()),
    };
    let probed = runtime::ProbedRuntime {
        path: if target.installed {
            target
                .antigravity_config
                .as_ref()
                .map(|c| c.executable.clone())
                .unwrap_or_default()
        } else {
            String::new()
        },
        version: probed_version,
        version_error,
    };
    let active_sessions = if target.installed {
        state
            .controller
            .engines
            .antigravity()
            .active_session_count(instance)
            .await
    } else {
        0
    };
    response["runtime"] = runtime::build_runtime_view(
        state,
        target,
        environment,
        instance,
        probed,
        active_sessions,
    )
    .await;
    if let Some(upgrade) = upgrade_result {
        response["upgradeResult"] = upgrade;
    }
    if let Some(install) = install_result {
        response["installResult"] = install;
    }
}
