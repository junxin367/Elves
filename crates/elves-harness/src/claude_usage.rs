//! Claude 订阅额度与多端统一账号档案：只经对应 WSL 内的原生 CLI 读取，不读取凭据或自行请求额度接口。
use super::{Claude, WslConfig};
#[cfg(test)]
use crate::account_profile::time_zone_from_probe;
use anyhow::Context;
use elves_core::now_ms;
use serde_json::{Value, json};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

// 用户要求打开 Claude 会话时编辑区底部额度能立即显示，同时数据要及时刷新（2026-11-15 调整，原为统一缓存 72 小时）：
// - 只保留同一账号最后一份完整 5h/7d 快照；读取失败或部分响应不覆盖、不延长原采集时间；
// - 距上次读取超过 60 秒（与网页 claudeUsageRefreshMs 一致）即重新经原生 CLI 读取：已有保留结果时先返回并在后台刷新，
//   响应带 refreshing 让网页提前复查；没有可显示结果时等待本次读取。
// - 瞬时失败（query_failed / incomplete）与 AGY 对齐按 15 秒短退避自动重试，用户手动展开超过 5 秒即可重试；
//   仅 unauthenticated / unsupported 保持 60 秒退避。
// - 账号邮箱与订阅版本标签作为多端统一的持久化业务数据保存（不因重启或超过 72 小时自动清空），
//   仅在显式退出、换号、切 API 模式或实例配置变化时失效；会话/目录/额度链路自然触发更新，24 小时无自然更新时后台定期复核。
const USAGE_REFRESH: Duration = crate::cache::QUOTA_REFRESH;
const FAILURE_RETRY: Duration = crate::cache::QUOTA_FAILURE_RETRY;
const MANUAL_FAILURE_RETRY: Duration = crate::cache::QUOTA_MANUAL_FAILURE_RETRY;
const PROFILE_REVALIDATE_MS: u64 = crate::cache::ACCOUNT_PROFILE_REVALIDATE_MS;
const PROFILE_PROBE_RETRY: Duration = Duration::from_secs(600);
#[cfg(test)]
const USAGE_RETENTION_MS: u64 = crate::cache::QUOTA_PROFILE_MAX_AGE_MS;
const QUERY_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_CONTROL_FRAME: usize = 512 * 1024;

#[derive(Clone)]
pub(super) struct AccountProfile {
    config: WslConfig,
    pub scope: String,
    pub email: Option<String>,
    pub subscription_type: Option<String>,
    pub updated_at: u64,
    pub signed_out: bool,
}

impl AccountProfile {
    fn display_pair(&self) -> (Option<String>, Option<String>) {
        if self.signed_out {
            return (None, None);
        }
        (
            self.email.clone(),
            self.subscription_type
                .as_deref()
                .map(format_subscription_label),
        )
    }

    fn needs_revalidate(&self) -> bool {
        if self.signed_out {
            return false;
        }
        let now = now_ms();
        self.email.is_none()
            || self.subscription_type.is_none()
            || self.updated_at == 0
            || self.updated_at > now + 30_000
            || now.saturating_sub(self.updated_at) >= PROFILE_REVALIDATE_MS
    }
}

fn format_subscription_label(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "max" => "Max".to_owned(),
        "pro" => "Pro".to_owned(),
        "team" => "Team".to_owned(),
        "enterprise" => "Enterprise".to_owned(),
        "free" => "Free".to_owned(),
        _ => {
            let trimmed = raw.trim();
            let mut chars = trimmed.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        }
    }
}

/// 用户要求（CLAUDE-001，2026-12-06）：底栏没有额度时必须能查清原因，而前台按 12-01 的约定继续静默。
/// 产品规范要求把异常详情写入后台诊断日志，此前只有 CLI 调用失败（`claude.quota_query_failed`）会写，
/// “CLI 明确不提供额度”与“CLI 返回了订阅却没有完整窗口”两种成功返回都不留痕，无法区分。
/// 这里只提取判断所需的形状：不含邮箱、百分比、重置时间，也不含原始 CLI 返回。
fn quota_state_diagnostic(value: &Value, account_email_known: bool, local: bool) -> Value {
    let limits = &value["rate_limits"];
    let has_window = |key: &str| {
        limits[key]
            .get("used_percentage")
            .or_else(|| limits[key].get("utilization"))
            .and_then(Value::as_f64)
            .is_some()
    };
    json!({
        "rateLimitsAvailable": value["rate_limits_available"],
        "subscriptionType": crate::account_profile::sanitize_subscription_type(value["subscription_type"].as_str()),
        "rateLimits": if limits.is_null() { "null" } else if limits.is_object() { "object" } else { "other" },
        "hasFiveHour": has_window("five_hour"),
        "hasSevenDay": has_window("seven_day"),
        "accountEmailKnown": account_email_known,
        "local": local,
    })
}

/// 每个实例同一种状态只记录一次（状态或形状变化才再记），恢复完整额度后清除，下次再出现会重新记录；
/// 否则 60 秒一次的自动刷新会把同一条日志写满。
fn log_quota_state_change(instance: &str, query_error: &Value, diagnostic: &Value) {
    static LAST: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    let last = LAST.get_or_init(Default::default);
    let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let event = match query_error["kind"].as_str() {
        Some("unsupported") => "claude.quota_unsupported",
        Some("incomplete") => "claude.quota_incomplete",
        // 没有成功返回的状态（查询失败）已由调用处记录；成功且完整时清除，使下次异常重新留痕。
        _ => {
            last.remove(instance);
            return;
        }
    };
    let signature = format!("{event}:{diagnostic}");
    if last.get(instance) == Some(&signature) {
        return;
    }
    last.insert(instance.to_owned(), signature);
    let mut detail = diagnostic.clone();
    detail["instanceId"] = json!(instance);
    let _ = crate::diagnostic_log::append_diagnostic_log(event, detail);
}

fn account_scope_from_value(account: &Value) -> (Option<String>, Option<String>) {
    let email = normalize_account_email(account["email"].as_str()).map(|s| s.to_lowercase());
    let scope = email.as_ref().map(|e| {
        elves_core::sha256_hex(
            &json!([
                e,
                account["organizationUuid"].as_str(),
                account["organizationId"].as_str(),
                account["organization"].as_str(),
                account["apiKeySource"].as_str()
            ])
            .to_string(),
        )
    });
    (email, scope)
}

pub(super) struct CachedUsage {
    config: WslConfig,
    // 最近一次 CLI 读取（成功或失败）的完成时间：60 秒内复用，也作为失败退避。
    checked: Instant,
    // 最近一次读到有效额度的原始响应；失败不覆盖，按其 observedAtMs 长期保留并按 60 秒后台刷新。
    retained: Option<Value>,
}

pub(super) struct CachedLocalUsage {
    config: WslConfig,
    // 最近一次本地扫描（成功或失败）的完成时间：60 秒内不重复扫描日志。
    checked: Instant,
    windows: Value,
    // 同一窗口最近一次成功的统计及其采集时间（毫秒），保留 72 小时供普通读取附带。
    retained: Option<(u64, Value)>,
}

fn claude_account_scope_key(profile: &AccountProfile) -> String {
    if !profile.scope.trim().is_empty() {
        profile.scope.clone()
    } else if let Some(email) = profile.email.as_deref().filter(|s| !s.trim().is_empty()) {
        format!("claude:email:{}", email.to_lowercase())
    } else {
        "claude:default".to_owned()
    }
}

fn claude_profile_to_record(
    instance_id: &str,
    profile: &AccountProfile,
) -> crate::account_profile::AccountProfileRecord {
    let account_scope = claude_account_scope_key(profile);
    let (email, plan) = profile.display_pair();
    crate::account_profile::AccountProfileRecord::build_observed(
        crate::account_profile::ObservedAccountProfile {
            backend: "claude",
            instance_id,
            account_scope,
            email,
            plan,
            subscription_type: profile.subscription_type.clone(),
            signed_out: profile.signed_out,
            observed_at: profile.updated_at,
            rpc_verified_at: profile.updated_at,
            metadata: json!({
                "config": profile.config,
                "scope": profile.scope,
            }),
        },
    )
}

fn claude_profile_from_record(
    record: &crate::account_profile::AccountProfileRecord,
    cfg: &WslConfig,
) -> Option<AccountProfile> {
    if record.backend != "claude" {
        return None;
    }
    let stored_cfg: WslConfig =
        serde_json::from_value(record.metadata.get("config")?.clone()).ok()?;
    if stored_cfg != *cfg {
        return None;
    }
    let scope = record.metadata["scope"]
        .as_str()
        .map(str::to_owned)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| record.account_scope.clone());
    Some(AccountProfile {
        config: stored_cfg,
        scope,
        email: record.email.clone(),
        subscription_type: record.subscription_type.clone(),
        updated_at: record.observed_at,
        signed_out: record.is_signed_out(),
    })
}

impl Claude {
    /// 切换至 API 模式：停用当前活跃账号（在 SQLite 中降为 `inactive` 完整保留账号档案与历史 5h/7d 额度，不丢失数据），
    /// 并释放当前内存槽位，确保 API 模式下不误回显旧账号或旧额度。
    pub async fn deactivate_for_api_mode(&self, instance_id: &str, config: Option<&WslConfig>) {
        let gate = crate::keyed_locks::keyed_lock(
            &self.locks,
            &format!("claude-account-profile:{instance_id}"),
        )
        .await;
        let _guard = gate.lock().await;
        let removed_mem = self
            .account_profiles
            .lock()
            .await
            .remove(instance_id)
            .is_some();
        self.subscription_usage_cache
            .lock()
            .await
            .remove(instance_id);
        self.local_usage_cache.lock().await.remove(instance_id);
        if let Some(cfg) = config {
            let binding = crate::quota_snapshot::binding("claude", cfg);
            self.quota_snapshots.unbind_memory(&binding);
        }
        let dir = self.directory.clone();
        let inst = instance_id.to_owned();
        let switched = tokio::task::spawn_blocking(move || {
            crate::account_profile::deactivate_account_for_api(&dir, &inst, "claude")
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false);
        if (removed_mem || switched)
            && let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
        {
            controller
                .engines
                .shared_settings()
                .instance_auth_changed(&controller, instance_id);
        }
    }

    /// 统计指定 Claude 实例当前处于运行中的会话数（用于退出登录前防误中断门控）。
    pub(crate) async fn active_session_count(&self, instance_id: &str) -> usize {
        let saved_active = self
            .saved
            .read_snapshot()
            .values()
            .filter(|c| c.config.instance_id() == instance_id && c.active())
            .count();
        if saved_active > 0 {
            return saved_active;
        }
        let live_ids: Vec<String> = {
            let processes = self.processes.lock().await;
            processes
                .iter()
                .filter(|(_, p)| {
                    !p.stateless_reader && p.channel.live.load(std::sync::atomic::Ordering::Acquire)
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        if live_ids.is_empty() {
            return 0;
        }
        let snapshot = self.saved.read_snapshot();
        live_ids
            .iter()
            .filter(|id| {
                snapshot
                    .get(id.as_str())
                    .is_some_and(|c| c.config.instance_id() == instance_id && c.active())
            })
            .count()
    }

    /// 构造目标本机或 WSL Claude 实例的无窗口官方 `claude auth logout` 命令。
    pub(crate) fn build_logout_command(
        config: &WslConfig,
    ) -> anyhow::Result<tokio::process::Command> {
        crate::instances::validate_instance_env_config(config)?;
        if config.is_local() {
            let mut command = crate::process::hidden_tokio_command(&config.executable);
            crate::claude::strip_claude_parent_session_env(&mut command);
            command
                .current_dir(Self::local_home_dir()?)
                .env("DISABLE_AUTOUPDATER", "1")
                .args(["auth", "logout"])
                .kill_on_drop(true);
            return Ok(command);
        }
        let mut command = Self::wsl(config)?;
        let script = format!(
            "{}DISABLE_AUTOUPDATER=1 exec \"$@\"",
            crate::claude::claude_wsl_unset_env_prefix()
        );
        command.args([
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            &script,
            "--",
            &config.executable,
            "auth",
            "logout",
        ]);
        Ok(command)
    }

    /// 通过目标本机或 WSL 实例原生无窗口 `claude auth logout` 退出当前 Claude 账号登录，
    /// 同步清空额度/模型目录缓存、将当前活跃账号标为 `signed_out` 并广播设置刷新。
    pub(crate) async fn logout_cli_account(
        self: &Arc<Self>,
        config: &WslConfig,
        authorization: &crate::HarnessAuthorization,
    ) -> Result<(), crate::ApiError> {
        crate::instances::validate_instance_env_config(config)
            .map_err(|err| crate::ApiError::new(400, format!("Claude 实例配置无效：{err}")))?;
        let instance = config.instance_id();
        let gate =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("claude-logout:{instance}")).await;
        let _guard = gate.lock().await;
        if self.active_session_count(&instance).await > 0 {
            return Err(crate::ApiError::new(
                409,
                "当前实例存在运行中的会话，请先停止后再退出登录",
            ));
        }
        let command = Self::build_logout_command(config).map_err(|err| {
            crate::ApiError::new(500, format!("无法构造 claude auth logout 命令：{err:#}"))
        })?;
        let (ok, output) = crate::instance_settings::runtime::run_command_with_output(
            command,
            "claude auth logout",
            authorization,
        )
        .await?;
        if !ok {
            let detail = crate::instance_settings::runtime::summarize_error_line(
                &output,
                "claude auth logout 执行失败",
            );
            return Err(crate::ApiError::new(502, format!("退出登录失败：{detail}")));
        }
        self.clear_account_profile_probe_cooldown(&instance).await;
        self.subscription_usage_cache.lock().await.remove(&instance);
        self.local_usage_cache.lock().await.remove(&instance);
        self.sdk_catalogs
            .lock()
            .await
            .retain(|key, _| !key.starts_with(&format!("{instance}:")));
        self.invalidate_models_cache(&instance).await;
        self.save_account_profile(config, None, None, None, true)
            .await;
        if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade) {
            controller
                .engines
                .shared_settings()
                .instance_auth_changed(&controller, &instance);
        }
        Ok(())
    }

    async fn load_account_profile(&self, config: &WslConfig) -> Option<AccountProfile> {
        let instance = config.instance_id();
        if let Some(cached) = self
            .account_profiles
            .lock()
            .await
            .get(&instance)
            .filter(|entry| entry.config == *config)
            .cloned()
        {
            return Some(cached);
        }
        let dir = self.directory.clone();
        let inst_read = instance.clone();
        let cfg = config.clone();
        let (is_api_mode, stored) = tokio::task::spawn_blocking(move || {
            let conn = crate::account_profile::read_connection(&dir, &inst_read)
                .ok()
                .flatten();
            if conn.as_ref().is_some_and(|c| c.active_mode == "api") {
                return (true, None);
            }
            let active = crate::account_profile::read_active_account(&dir, &inst_read)
                .ok()
                .flatten()
                .and_then(|record| claude_profile_from_record(&record, &cfg));
            (false, active)
        })
        .await
        .unwrap_or((false, None));
        if is_api_mode {
            return None;
        }
        if let Some(profile) = stored {
            self.account_profiles
                .lock()
                .await
                .insert(instance, profile.clone());
            return Some(profile);
        }
        None
    }

    async fn save_account_profile(
        &self,
        config: &WslConfig,
        scope: Option<&str>,
        email: Option<String>,
        subscription_type: Option<String>,
        signed_out: bool,
    ) -> AccountProfile {
        let instance = config.instance_id();
        let gate = crate::keyed_locks::keyed_lock(
            &self.locks,
            &format!("claude-account-profile:{instance}"),
        )
        .await;
        let _guard = gate.lock().await;
        let previous = self.load_account_profile(config).await;
        let previous_display = previous.as_ref().map(AccountProfile::display_pair);
        let normalized_email = email
            .as_deref()
            .and_then(|raw| normalize_account_email(Some(raw)))
            .map(|s| s.to_lowercase());
        let normalized_tier =
            crate::account_profile::sanitize_subscription_type(subscription_type.as_deref());
        let next = if signed_out {
            if let Some(prev) = previous.as_ref()
                && !prev.scope.is_empty()
            {
                let binding = crate::quota_snapshot::binding("claude", config);
                self.quota_snapshots.clear_scope(&binding, &prev.scope);
            }
            AccountProfile {
                config: config.clone(),
                scope: String::new(),
                email: None,
                subscription_type: None,
                updated_at: now_ms(),
                signed_out: true,
            }
        } else {
            let prev = previous.as_ref().filter(|p| !p.signed_out);
            let incoming_scope = scope.map(str::trim).filter(|s| !s.is_empty());
            let next_scope = incoming_scope
                .map(str::to_owned)
                .or_else(|| prev.map(|p| p.scope.clone()))
                .unwrap_or_default();
            let switched = prev.is_some_and(|p| {
                (!p.scope.is_empty() && !next_scope.is_empty() && p.scope != next_scope)
                    || (p.email.is_some()
                        && normalized_email.is_some()
                        && p.email != normalized_email)
            });
            // 多账号切回恢复：如果目标账号在 account_profiles 表里已有历史 inactive 档案，恢复该账号自己的版本标签。
            let stored_target = if switched || prev.is_none() {
                let dir_lookup = self.directory.clone();
                let inst_lookup = instance.clone();
                let scope_lookup = next_scope.clone();
                let email_lookup = normalized_email.clone();
                let cfg_lookup = config.clone();
                tokio::task::spawn_blocking(move || {
                    if !scope_lookup.is_empty()
                        && let Ok(Some(record)) = crate::account_profile::find_account_by_scope(
                            &dir_lookup,
                            &inst_lookup,
                            &scope_lookup,
                        )
                        && !record.is_signed_out()
                        && let Some(profile) = claude_profile_from_record(&record, &cfg_lookup)
                    {
                        return Some(profile);
                    }
                    if let Some(mail) = email_lookup
                        && let Ok(all) =
                            crate::account_profile::list_account_profiles(&dir_lookup, &inst_lookup)
                    {
                        return all
                            .into_iter()
                            .find(|r| {
                                !r.is_signed_out() && r.email.as_deref() == Some(mail.as_str())
                            })
                            .and_then(|r| claude_profile_from_record(&r, &cfg_lookup));
                    }
                    None
                })
                .await
                .ok()
                .flatten()
            } else {
                None
            };
            let next_email = normalized_email.or_else(|| {
                if switched {
                    stored_target.as_ref().and_then(|p| p.email.clone())
                } else {
                    prev.and_then(|p| p.email.clone())
                }
            });
            let next_tier = normalized_tier.or_else(|| {
                if switched {
                    stored_target
                        .as_ref()
                        .and_then(|p| p.subscription_type.clone())
                } else {
                    prev.and_then(|p| p.subscription_type.clone())
                }
            });
            AccountProfile {
                config: config.clone(),
                scope: next_scope,
                email: next_email,
                subscription_type: next_tier,
                updated_at: now_ms(),
                signed_out: false,
            }
        };
        let write_dir = self.directory.clone();
        let write_inst = instance.clone();
        let write_copy = next.clone();
        let write_cfg = config.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if write_copy.signed_out {
                let _ = crate::account_profile::mark_active_account_signed_out(
                    &write_dir,
                    &write_inst,
                    "claude",
                    json!({"config": write_cfg}),
                );
            } else {
                let record = claude_profile_to_record(&write_inst, &write_copy);
                let _ = crate::account_profile::upsert_active_account(&write_dir, record);
            }
        })
        .await;
        let next_display = next.display_pair();
        self.account_profiles
            .lock()
            .await
            .insert(instance.clone(), next.clone());
        // 账号邮箱或版本标签发生实质变化时通知多端设置页原地刷新。
        if previous_display != Some(next_display)
            && let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
        {
            controller
                .engines
                .shared_settings()
                .instance_auth_changed(&controller, &instance);
        }
        next
    }

    /// 触发式更新：会话或模型目录启动拿到原生 `initialize` 响应后，顺带更新持久化账号邮箱；
    /// 若该账号尚缺版本标签或已超 24 小时复核周期且未处于退避期，后台触发一次原生 `get_usage` 补齐。
    pub(super) async fn observe_native_account_init(
        self: &Arc<Self>,
        config: &WslConfig,
        initialization: &Value,
    ) {
        let (email, scope) = account_scope_from_value(&initialization["account"]);
        let Some(email) = email else {
            return;
        };
        let profile = self
            .save_account_profile(config, scope.as_deref(), Some(email), None, false)
            .await;
        if profile.needs_revalidate()
            && self.controller.get().is_some()
            && crate::instances::validate_instance_env_config(config).is_ok()
        {
            self.spawn_account_profile_refresh(config, false).await;
        }
    }

    async fn spawn_account_profile_refresh(
        self: &Arc<Self>,
        config: &WslConfig,
        signed_out_retry: bool,
    ) {
        if !config.is_local()
            && crate::wsl_gateway::check_wsl_wake(
                &config.distribution,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .is_err()
        {
            return;
        }
        let instance = config.instance_id();
        let cooldown = if signed_out_retry {
            PROFILE_PROBE_RETRY
        } else {
            USAGE_REFRESH
        };
        let in_cooldown = self
            .subscription_usage_cache
            .lock()
            .await
            .get(&instance)
            .is_some_and(|entry| entry.config == *config && entry.checked.elapsed() < cooldown);
        if in_cooldown {
            return;
        }
        let lock =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("subscription-usage:{instance}"))
                .await;
        if lock.try_lock().is_err() {
            return;
        }
        let claude = Arc::clone(self);
        let cfg = config.clone();
        tokio::spawn(async move {
            let _ = claude.read_account_usage(&cfg, None, false, false).await;
        });
    }

    /// 只读返回该 WSL Claude 实例已持久化的官方账号邮箱与订阅类型；不启动 CLI，也不读取任何凭据文件。
    pub async fn cached_account_profile(
        &self,
        config: &WslConfig,
    ) -> (Option<String>, Option<String>) {
        if let Some(profile) = self.load_account_profile(config).await {
            let pair = profile.display_pair();
            if pair.0.is_some() || pair.1.is_some() || profile.signed_out {
                return pair;
            }
        }
        let instance = config.instance_id();
        let cache = self.subscription_usage_cache.lock().await;
        let Some(entry) = cache.get(&instance).filter(|entry| entry.config == *config) else {
            return (None, None);
        };
        let Some(usage) = entry
            .retained
            .as_ref()
            .and_then(|response| response.get("usage"))
            .filter(|usage| usage.is_object())
        else {
            return (None, None);
        };
        let email = usage["accountEmail"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        let plan = usage["subscriptionType"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(format_subscription_label);
        (email, plan)
    }

    /// 清除该实例的订阅/账号探测冷却记录，用于终端登录触发或手动强刷后立即复核登录态。
    pub async fn clear_account_profile_probe_cooldown(&self, instance_id: &str) {
        self.subscription_usage_cache
            .lock()
            .await
            .remove(instance_id);
    }

    /// 会话实例设置页入口（仅在确认当前非 API 模式时调用）：
    /// 立即返回跨重启持久化的账号与版本标签；若此前刚从 API 模式切回账号模式，自动重新激活上次留存的账号档案，
    /// 当允许探测且数据为空或距上次核对超过 24 小时时，后台触发所属 WSL 原生 Claude CLI 补齐并自动刷新多端设置页。
    pub async fn account_profile_for_settings(
        self: &Arc<Self>,
        config: &WslConfig,
        allow_probe: bool,
    ) -> (Option<String>, Option<String>) {
        self.account_profile_for_settings_with_options(config, allow_probe, false)
            .await
    }

    /// 支持在用户手动强刷或终端登录后跳过登出冷却期立即触发一次原生 CLI 账号复核。
    pub async fn account_profile_for_settings_with_options(
        self: &Arc<Self>,
        config: &WslConfig,
        allow_probe: bool,
        force_reprobe: bool,
    ) -> (Option<String>, Option<String>) {
        let mut profile = self.load_account_profile(config).await;
        if profile.is_none() {
            // 与 deactivate_for_api_mode / save_account_profile 共用同一实例账号锁并二次检查，
            // 防止多只读请求并发恢复或与后台 refresh 交错覆盖新账号快照。
            let instance = config.instance_id();
            let lock = crate::keyed_locks::keyed_lock(
                &self.locks,
                &format!("claude-account-profile:{instance}"),
            )
            .await;
            let _guard = lock.lock().await;
            profile = self.load_account_profile(config).await;
            if profile.is_none() {
                // 若此前处于 API 模式而现在原生配置已切回账号模式，自动从 account_profiles 恢复上一次留存的账号档案。
                let dir = self.directory.clone();
                let cfg = config.clone();
                let inst_for_db = instance.clone();
                let restored = tokio::task::spawn_blocking(move || {
                    let conn = crate::account_profile::read_connection(&dir, &inst_for_db)
                        .ok()
                        .flatten()?;
                    if conn.active_mode != "api" {
                        return None;
                    }
                    let last = crate::account_profile::read_last_account(&dir, &inst_for_db)
                        .ok()
                        .flatten()
                        .filter(|r| !r.is_signed_out())?;
                    let restored_profile = claude_profile_from_record(&last, &cfg)?;
                    let mut reactivated = last;
                    reactivated.last_used_at = now_ms();
                    let _ = crate::account_profile::upsert_active_account(&dir, reactivated);
                    Some(restored_profile)
                })
                .await
                .ok()
                .flatten();
                if let Some(restored_profile) = restored {
                    self.account_profiles
                        .lock()
                        .await
                        .insert(instance, restored_profile.clone());
                    profile = Some(restored_profile);
                }
            }
        }
        let pair = self.cached_account_profile(config).await;
        if !allow_probe || crate::instances::validate_instance_env_config(config).is_err() {
            return pair;
        }
        let signed_out = profile.as_ref().is_some_and(|p| p.signed_out);
        let missing = pair.0.is_none() || pair.1.is_none();
        let overdue = profile
            .as_ref()
            .is_some_and(AccountProfile::needs_revalidate);
        if force_reprobe && (signed_out || missing || overdue) {
            if !config.is_local() {
                let _ = crate::wsl_gateway::check_wsl_wake(
                    &config.distribution,
                    crate::wsl_gateway::WakePolicy::AllowWake(
                        crate::wsl_gateway::WakeReason::UserManualRefresh,
                    ),
                )
                .await;
            }
            self.clear_account_profile_probe_cooldown(&config.instance_id())
                .await;
            let lock = crate::keyed_locks::keyed_lock(
                &self.locks,
                &format!("subscription-usage:{}", config.instance_id()),
            )
            .await;
            if lock.try_lock().is_ok() {
                let claude = Arc::clone(self);
                let cfg = config.clone();
                tokio::spawn(async move {
                    let _ = claude.read_account_usage(&cfg, None, true, true).await;
                });
            }
        } else if signed_out {
            // 已标记退出时按 10 分钟退避复核，支持用户在终端重登录后直接打开设置页自愈。
            self.spawn_account_profile_refresh(config, true).await;
        } else if missing || overdue {
            self.spawn_account_profile_refresh(config, false).await;
        }
        pair
    }

    pub async fn session_subscription_usage_with_mode(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
    ) -> anyhow::Result<Value> {
        let conversation = self.conversation(id).await?;
        self.subscription_usage_with_mode(
            conversation.config,
            allow_probe,
            include_local,
            manual_refresh,
        )
        .await
    }

    #[cfg(test)]
    pub async fn subscription_usage(
        self: &Arc<Self>,
        config: WslConfig,
        allow_probe: bool,
        include_local: bool,
    ) -> anyhow::Result<Value> {
        self.subscription_usage_with_mode(config, allow_probe, include_local, false)
            .await
    }

    pub async fn subscription_usage_with_mode(
        self: &Arc<Self>,
        config: WslConfig,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
    ) -> anyhow::Result<Value> {
        crate::instances::validate_instance_env_config(&config)?;
        let mut response = self
            .account_usage(&config, allow_probe, include_local, manual_refresh)
            .await?;
        if response["usage"].is_object() {
            let scope = response["accountScope"].as_str().map(str::to_owned);
            let fallback_email = response["usage"]["accountEmail"].clone();
            let fallback_tier = response["usage"]["subscriptionType"].clone();
            if let Some(s) = &scope {
                response["usage"]["accountScope"] = json!(s);
            }
            // 账号百分比经原生 CLI；金额、Token、预测仅覆盖对应 WSL 的本地数值账本。
            // 用户要求弹窗缓存优先：普通轮询也附带已有新鲜详情，只有显式展开才允许扫描日志或更新价格；
            // 只要 5h 或 7d 任一窗口未过重置时间即允许扫描活跃窗口明细，不因单次失败（historical=true）或 5h 过期而冻结 7d 统计。
            let metrics = if include_local
                && crate::quota_snapshot::has_active_window(&response["usage"], now_ms())
            {
                self.local_usage(&config, &response["usage"], allow_probe, true)
                    .await
            } else {
                self.cached_local_usage(&config, &response["usage"])
                    .await
                    .unwrap_or(Value::Null)
            };
            for key in ["fiveHour", "sevenDay"] {
                if response["usage"][key].is_object() && metrics[key].is_object() {
                    response["usage"][key]["metrics"] = metrics[key].clone();
                }
            }
            if let Some(scope) = scope {
                let b = crate::quota_snapshot::binding("claude", &config);
                response["usage"] = if metrics.is_object() {
                    self.quota_snapshots
                        .publish(&b, &scope, &response["usage"], true)
                } else {
                    self.quota_snapshots.get(&b, &scope)
                };
                if response["usage"].is_object() {
                    if response["usage"]["accountEmail"].is_null() && fallback_email.is_string() {
                        response["usage"]["accountEmail"] = fallback_email;
                    }
                    if response["usage"]["subscriptionType"].is_null() && fallback_tier.is_string()
                    {
                        response["usage"]["subscriptionType"] = fallback_tier;
                    }
                }
                if !self.quota_snapshots.matches(&b, &scope) {
                    response["invalidate"] = json!(true);
                }
            }
        }
        let storage_error = self
            .quota_snapshots
            .error(&crate::quota_snapshot::binding("claude", &config));
        let failure = if response["queryError"].is_null() {
            &storage_error
        } else {
            &response["queryError"]
        };
        let refreshing = response["refreshing"] == true;
        let retry_after = if refreshing {
            None
        } else {
            self.subscription_usage_cache
                .lock()
                .await
                .get(&config.instance_id())
                .filter(|entry| entry.config == config)
                .and_then(|entry| {
                    crate::cache::retry_after_ms(entry.checked, claude_cache_cooldown(entry, false))
                })
        };
        response["cacheStatus"] = crate::cache::usage_status_with_retry(
            &response["usage"],
            failure,
            refreshing,
            retry_after,
        );
        Ok(response)
    }

    /// 汇总目标 WSL 发行版在 Claude 后端内的活跃状态与最近完成轮次时间戳（用于 OPT-046 决策 1A）。
    async fn claude_wsl_quota_activity(&self, distribution: &str) -> (bool, u64) {
        let mut has_active = false;
        let mut latest_updated_at = 0u64;
        {
            let snapshot = self.saved.read_snapshot();
            for conv in snapshot.values() {
                if conv.deleted
                    || conv.config.is_local()
                    || !conv.config.distribution.eq_ignore_ascii_case(distribution)
                {
                    continue;
                }
                if conv.active() {
                    has_active = true;
                }
                latest_updated_at = latest_updated_at.max(conv.updated_at);
            }
        }
        if !has_active {
            let live_ids: Vec<String> = {
                let processes = self.processes.lock().await;
                processes
                    .iter()
                    .filter(|(_, p)| {
                        !p.stateless_reader
                            && p.channel.live.load(std::sync::atomic::Ordering::Acquire)
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            };
            if !live_ids.is_empty() {
                let snapshot = self.saved.read_snapshot();
                has_active = live_ids.iter().any(|id| {
                    snapshot.get(id).is_some_and(|c| {
                        !c.deleted
                            && !c.config.is_local()
                            && c.config.distribution.eq_ignore_ascii_case(distribution)
                    })
                });
            }
        }
        (has_active, latest_updated_at)
    }

    /// 用户拍板（2026-12-28 OPT-046 决策 1A）：WSL 额度探测静默保眠与停机零唤醒门控（委托公共唯一实现）。
    async fn allow_wsl_quota_probe(
        &self,
        config: &WslConfig,
        interactive: bool,
        usage: &Value,
    ) -> bool {
        crate::preferences::allow_wsl_quota_probe_shared(
            &config.distribution,
            config.is_local(),
            interactive,
            usage,
            || self.claude_wsl_quota_activity(&config.distribution),
        )
        .await
    }

    async fn account_usage(
        self: &Arc<Self>,
        config: &WslConfig,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
    ) -> anyhow::Result<Value> {
        let instance = config.instance_id();
        let interactive = manual_refresh || include_local;
        if !config.is_local() && interactive {
            crate::wsl_gateway::record_foreground_activity(&config.distribution);
        }
        // 先查缓存且不持有实例锁：其他请求或后台刷新正在等待 CLI 时，打开会话仍能立即拿到保留结果。
        let (has_memory_entry, mut cached, refresh) = {
            let guard = self.subscription_usage_cache.lock().await;
            let entry = guard.get(&instance).filter(|e| e.config == *config);
            let (cached, refresh) = cached_usage(entry, config, allow_probe, manual_refresh);
            (entry.is_some(), cached, refresh)
        };
        if !has_memory_entry
            && let Some(profile) = self.load_account_profile(config).await
            && !profile.signed_out
            && !profile.scope.is_empty()
        {
            // 多端统一持久数据：重启后内存为空时，先立即恢复磁盘保存的账号、版本与完整额度，再在允许探测时后台刷新。
            let binding = crate::quota_snapshot::binding("claude", config);
            let mut persisted =
                self.quota_snapshots
                    .bind(&binding, &profile.scope, profile.email.is_some());
            if persisted.is_object() {
                if persisted["accountEmail"].is_null()
                    && let Some(email) = &profile.email
                {
                    persisted["accountEmail"] = json!(email);
                }
                if persisted["subscriptionType"].is_null()
                    && let Some(tier) = &profile.subscription_type
                {
                    persisted["subscriptionType"] = json!(tier);
                }
                let should_probe = allow_probe
                    && self
                        .allow_wsl_quota_probe(config, interactive, &persisted)
                        .await;
                if should_probe {
                    let lock = crate::keyed_locks::keyed_lock(
                        &self.locks,
                        &format!("subscription-usage:{instance}"),
                    )
                    .await;
                    if lock.try_lock().is_ok() {
                        let claude = Arc::clone(self);
                        let cfg = config.clone();
                        tokio::spawn(async move {
                            let _ = claude
                                .read_account_usage(&cfg, None, manual_refresh, interactive)
                                .await;
                        });
                    }
                }
                return Ok(json!({
                    "ok": true,
                    "backend": "claude",
                    "instanceId": instance,
                    "accountScope": profile.scope,
                    "usage": persisted,
                    "refreshing": should_probe
                }));
            }
        }
        if refresh {
            let lock = crate::keyed_locks::keyed_lock(
                &self.locks,
                &format!("subscription-usage:{instance}"),
            )
            .await;
            // 已有读取在途时不再排队后台任务；在途读取完成后网页复查即可拿到新结果。
            if lock.try_lock().is_ok() {
                let usage_snapshot = cached
                    .as_ref()
                    .map(|resp| &resp["usage"])
                    .unwrap_or(&Value::Null);
                if self
                    .allow_wsl_quota_probe(config, interactive, usage_snapshot)
                    .await
                {
                    let claude = Arc::clone(self);
                    let config = config.clone();
                    tokio::spawn(async move {
                        let _ = claude
                            .read_account_usage(&config, None, manual_refresh, interactive)
                            .await;
                    });
                } else if let Some(response) = cached.as_mut() {
                    response["refreshing"] = json!(false);
                }
            }
        } else if allow_probe && cached.is_some() {
            // 手动短重试触发的后台刷新仍在途时，自动复查即使尚在退避期内也继续返回 refreshing: true，
            // 由调用方据此省略 retryAfterMs，避免 5 秒自动复查提前结束刷新中状态。
            let lock = crate::keyed_locks::keyed_lock(
                &self.locks,
                &format!("subscription-usage:{instance}"),
            )
            .await;
            if lock.try_lock().is_err()
                && let Some(response) = cached.as_mut()
            {
                response["refreshing"] = json!(true);
            }
        }
        match cached {
            Some(response) => Ok(response),
            None => {
                if !self
                    .allow_wsl_quota_probe(config, interactive, &Value::Null)
                    .await
                {
                    return Ok(json!({
                        "ok": true,
                        "backend": "claude",
                        "instanceId": instance,
                        "usage": null,
                        "refreshing": false,
                    }));
                }
                // 重启后用同一个原生进程的 initialize 核对账号，一旦命中磁盘就先回显，get_usage 继续完成。
                let (tx, rx) = tokio::sync::oneshot::channel();
                let (claude, cfg) = (self.clone(), config.clone());
                let mut job = tokio::spawn(async move {
                    claude
                        .read_account_usage(&cfg, Some(tx), manual_refresh, interactive)
                        .await
                });
                tokio::select! {early=rx=>match early {Ok(v)=>Ok(v),Err(_)=>job.await?},done=&mut job=>done?}
            }
        }
    }

    async fn read_account_usage(
        &self,
        config: &WslConfig,
        early: Option<tokio::sync::oneshot::Sender<Value>>,
        manual_refresh: bool,
        allow_wake: bool,
    ) -> anyhow::Result<Value> {
        let instance = config.instance_id();
        let lock =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("subscription-usage:{instance}"))
                .await;
        let _guard = lock.lock().await;
        // 等锁期间其他请求或后台刷新可能刚完成读取：冷却期内（含失败退避/手动重试防抖）直接复用，不重复启动 CLI。
        if let (Some(response), false) = cached_usage(
            self.subscription_usage_cache.lock().await.get(&instance),
            config,
            true,
            manual_refresh,
        ) {
            return Ok(response);
        }
        let mut scope = None;
        let mut unavailable = false;
        let mut query_error = Value::Null;
        let mut observed_ok = false;
        let mut observed_email = None;
        let mut observed_tier = None;
        let mut state_diagnostic = Value::Null;
        crate::cache::load(crate::cache::Kind::ClaudeQuota);
        let wake_policy = if allow_wake || manual_refresh {
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserManualRefresh,
            )
        } else {
            crate::wsl_gateway::WakePolicy::RequireRunning
        };
        let usage = match native_usage(config, wake_policy, |account| {
            scope = Some(self.bind_quota_account(config, account, early));
        })
        .await
        {
            Ok((value, account_email)) => {
                observed_ok = true;
                observed_email = account_email.clone();
                observed_tier = crate::account_profile::sanitize_subscription_type(
                    value["subscription_type"].as_str(),
                );
                unavailable = value["rate_limits_available"] == false;
                state_diagnostic =
                    quota_state_diagnostic(&value, account_email.is_some(), config.is_local());
                if unavailable {
                    query_error = crate::cache::failure(
                        "unsupported",
                        "所属 Claude CLI 未提供当前授权的额度信息",
                    );
                }
                let mut usage =
                    normalize_usage_with_account(&value, now_ms(), account_email.as_deref());
                if usage.is_object() {
                    if config.is_local() {
                        // 本机 Windows Claude 直接使用宿主机有效时区展示重置时间；若环境中显式配置了合法 IANA TZ 则一并附带。
                        usage["hostLocal"] = json!(true);
                        if let Ok(tz) = std::env::var("TZ")
                            && crate::account_profile::valid_time_zone(&tz)
                        {
                            usage["timeZone"] = json!(tz.trim());
                        }
                    } else if let Some(time_zone) = native_time_zone(config).await {
                        // 用户要求网页账号弹层与原生 Claude 文本使用同一目标 WSL 时区；
                        // 时区探针与 Claude 使用相同的发行版、用户、Home 目录和登录启动路径。
                        usage["timeZone"] = json!(time_zone);
                    }
                }
                usage
            }
            // 旧 CLI、不适用的认证或读取失败均保持未知；不回退到凭据读取、HTTP 或第三方服务。
            Err(failure) => {
                crate::cache::failed(crate::cache::Kind::ClaudeQuota);
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "claude.quota_query_failed",
                    json!({ "instanceId": instance, "error": format!("{failure:#}") }),
                );
                query_error = crate::cache::failure("query_failed", format!("{failure:#}"));
                Value::Null
            }
        };
        if query_error.is_null() && !crate::quota_snapshot::complete(&usage) {
            query_error = crate::cache::failure(
                "incomplete",
                "所属 Claude CLI 没有返回同次完整的 5h / 7d 额度，已保留上次记录",
            );
        }
        // 只在 CLI 成功返回时记录“不提供/不完整”；调用失败已在上面的 Err 分支写 `claude.quota_query_failed`。
        if observed_ok {
            log_quota_state_change(&instance, &query_error, &state_diagnostic);
        }
        Ok(self
            .finalize_account_usage(
                config,
                scope,
                usage,
                unavailable,
                query_error,
                observed_ok,
                observed_email,
                observed_tier,
            )
            .await)
    }

    #[allow(clippy::too_many_arguments)]
    async fn finalize_account_usage(
        &self,
        config: &WslConfig,
        mut scope: Option<String>,
        usage: Value,
        unavailable: bool,
        query_error: Value,
        observed_ok: bool,
        observed_email: Option<String>,
        observed_tier: Option<String>,
    ) -> Value {
        let instance = config.instance_id();
        let binding = crate::quota_snapshot::binding("claude", config);
        if scope.is_none() {
            scope = self
                .subscription_usage_cache
                .lock()
                .await
                .get(&instance)
                .filter(|e| e.config == *config)
                .and_then(|e| {
                    e.retained.as_ref()?["accountScope"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                });
        }
        // 重启后首次后台刷新失败且内存缓存为空时，同步回退查询持久化账号档案以绑定已有 quota_snapshots，
        // 避免丢失磁盘完整快照并向前端写入 accountScope: null 触发误判换号清空底栏。
        let mut fallback_profile = None;
        if scope.is_none()
            && let Some(profile) = self.load_account_profile(config).await
            && !profile.signed_out
            && !profile.scope.is_empty()
        {
            self.quota_snapshots
                .bind(&binding, &profile.scope, profile.email.is_some());
            scope = Some(profile.scope.clone());
            fallback_profile = Some(profile);
        }
        let mut resolved_usage = if let Some(key) = scope.as_deref() {
            if unavailable {
                self.quota_snapshots.clear(&binding, key);
                Value::Null
            } else {
                self.quota_snapshots.publish(&binding, key, &usage, false)
            }
        } else {
            Value::Null
        };
        if resolved_usage.is_object()
            && (resolved_usage["accountEmail"].is_null()
                || resolved_usage["subscriptionType"].is_null())
        {
            // 连续失败时 scope 可能来自内存缓存而非本次回退；统一从持久化/内存账号档案补齐缺失的邮箱与等级，
            // 仅在同账号且未登出时生效，避免把旧账号信息串给新账号。
            let profile = match fallback_profile {
                Some(profile) => Some(profile),
                None => self.load_account_profile(config).await,
            };
            if let Some(profile) = profile
                && !profile.signed_out
                && !profile.scope.is_empty()
                && scope.as_deref() == Some(profile.scope.as_str())
            {
                if resolved_usage["accountEmail"].is_null()
                    && let Some(email) = &profile.email
                {
                    resolved_usage["accountEmail"] = json!(email);
                }
                if resolved_usage["subscriptionType"].is_null()
                    && let Some(tier) = &profile.subscription_type
                {
                    resolved_usage["subscriptionType"] = json!(tier);
                }
            }
        }
        let mut response = json!({
            "ok": true,
            "backend": "claude",
            "instanceId": &instance,
            "usage": resolved_usage,
            "invalidate": unavailable,
            "queryError": query_error,
        });
        // 仅在已确定 scope 或明确不支持/退出（unavailable）时写入 accountScope；
        // query_failed 且仍无法确定 scope 时省略该字段，避免向前端写入 accountScope: null 覆写已有状态。
        if let Some(key) = &scope {
            response["accountScope"] = json!(key);
        } else if unavailable {
            response["accountScope"] = Value::Null;
        }
        self.subscription_usage_cache.lock().await.insert(
            instance,
            CachedUsage {
                config: config.clone(),
                checked: Instant::now(),
                retained: Some(response.clone()),
            },
        );
        if observed_ok {
            if observed_email.is_none() && unavailable {
                self.save_account_profile(config, None, None, None, true)
                    .await;
            } else if observed_email.is_some() || observed_tier.is_some() {
                self.save_account_profile(
                    config,
                    scope.as_deref(),
                    observed_email,
                    observed_tier,
                    false,
                )
                .await;
            }
        }
        response
    }

    fn bind_quota_account(
        &self,
        config: &WslConfig,
        account: &Value,
        early: Option<tokio::sync::oneshot::Sender<Value>>,
    ) -> String {
        // 只取该 WSL CLI 自己确认的身份字段；未知身份不能恢复磁盘，不保存 CLI 的原始账号对象。
        let (email, scope) = account_scope_from_value(account);
        let scope = scope.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let cached = self.quota_snapshots.bind(
            &crate::quota_snapshot::binding("claude", config),
            &scope,
            email.is_some(),
        );
        if let Some(tx) = early
            && cached.is_object()
        {
            let _=tx.send(json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),"accountScope":scope,"usage":cached,"refreshing":true}));
        }
        scope
    }

    async fn local_usage(
        &self,
        config: &WslConfig,
        usage: &Value,
        allow_probe: bool,
        allow_wake: bool,
    ) -> Value {
        let instance = config.instance_id();
        let windows = local_windows(usage);
        let cache_key = metrics_scope(usage, &windows);
        if windows.as_array().is_none_or(Vec::is_empty) {
            return Value::Null;
        }
        let lock =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("subscription-local:{instance}"))
                .await;
        let _guard = lock.lock().await;
        // 60 秒内（含失败退避）不重复扫描日志，直接返回同窗口仍保留的统计；只读设备也只看保留结果。
        let recent = self
            .local_usage_cache
            .lock()
            .await
            .get(&instance)
            .is_some_and(|cached| {
                cached.config == *config
                    && cached.windows == cache_key
                    && cached.checked.elapsed() < USAGE_REFRESH
            });
        if recent || !allow_probe {
            return self
                .cached_local_usage(config, usage)
                .await
                .unwrap_or(Value::Null);
        }
        // 仅将仍未过重置时间的活跃窗口交给本地扫描，避免 5h 已过期但 7d 活跃时连带扫描过期窗口。
        let active_windows = active_local_windows(usage, now_ms());
        if active_windows.as_array().is_none_or(Vec::is_empty) {
            return self
                .cached_local_usage(config, usage)
                .await
                .unwrap_or(Value::Null);
        }
        // 公开价格表由 public_prices.rs 统一下载与缓存（24 小时刷新，失败沿用旧表并 5 分钟后重试）。
        let prices = crate::public_prices::load(&self.directory).await;
        let wake_policy = if allow_wake {
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserManualRefresh,
            )
        } else {
            crate::wsl_gateway::WakePolicy::RequireRunning
        };
        let metrics = match local_metrics(config, active_windows, &prices, wake_policy).await {
            Ok(value) => value,
            Err(failure) if crate::wsl_worker::is_cold_passive_skipped_anyhow(&failure) => {
                // OPT-046（S-03 / Helium S-06）：空闲满 60s 后 Sidecar 归零冷态，后台自动额度统计静默沿用保留缓存，
                // 不刷错误日志，也不刷新 `checked` 冷却时间戳以免用户立即唤醒后被错误跳过。
                return self
                    .cached_local_usage(config, usage)
                    .await
                    .unwrap_or(Value::Null);
            }
            Err(failure) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "claude.local_usage_stats_failed",
                    json!({ "instanceId": instance, "error": format!("{failure:#}") }),
                );
                Value::Null
            }
        };
        // 失败只让详情显示未知；不清空原生额度，不阻断会话或反复启动扫描，也不覆盖同窗口已保留的统计。
        let succeeded = ["fiveHour", "sevenDay"]
            .iter()
            .any(|key| metrics[*key].is_object());
        let mut cache = self.local_usage_cache.lock().await;
        let previous = cache
            .get(&instance)
            .filter(|cached| cached.config == *config && cached.windows == cache_key)
            .and_then(|cached| cached.retained.clone());
        let retained_previous = previous
            .as_ref()
            .filter(|(collected, _)| crate::cache::within_quota_retention(Some(*collected)))
            .and_then(|(collected, old)| {
                filter_retained_local_metrics(old).map(|filtered| (*collected, filtered))
            });
        let merged_metrics = if succeeded {
            // 当 5h 过期仅重扫 7d 时，将新结果并入仍在留存期内的同 cache_key 保留对象，避免擦除旧 5h 记录，
            // 同时逐窗口校验 observedAtMs 留存期，绝不为超 72h 的旧窗口无限续命。
            let mut merged = retained_previous
                .as_ref()
                .map(|(_, old)| old.clone())
                .unwrap_or_else(|| json!({}));
            if let (Some(dst), Some(src)) = (merged.as_object_mut(), metrics.as_object()) {
                for (k, v) in src {
                    if v.is_object() {
                        dst.insert(k.clone(), v.clone());
                    }
                }
            }
            merged
        } else {
            Value::Null
        };
        let retained = if succeeded {
            Some((now_ms(), merged_metrics.clone()))
        } else {
            retained_previous
        };
        cache.insert(
            instance,
            CachedLocalUsage {
                config: config.clone(),
                checked: Instant::now(),
                windows: cache_key,
                retained: retained.clone(),
            },
        );
        if succeeded {
            merged_metrics
        } else {
            retained.map_or(Value::Null, |(_, metrics)| metrics)
        }
    }

    async fn cached_local_usage(&self, config: &WslConfig, usage: &Value) -> Option<Value> {
        let cache = self.local_usage_cache.lock().await;
        let cached = cache.get(&config.instance_id())?;
        let (collected, metrics) = cached.retained.as_ref()?;
        if cached.config != *config
            || cached.windows != metrics_scope(usage, &local_windows(usage))
            || !crate::cache::within_quota_retention(Some(*collected))
        {
            return None;
        }
        // 逐窗口复核 observedAtMs 留存期，避免 7d 刷新抬高外层 collected 后把已超 72h 的旧 5h 续命。
        filter_retained_local_metrics(metrics)
    }
}

fn filter_retained_local_metrics(metrics: &Value) -> Option<Value> {
    let map = metrics.as_object()?;
    let filtered: serde_json::Map<String, Value> = map
        .iter()
        .filter(|(_, v)| {
            v.is_object()
                && v["observedAtMs"]
                    .as_u64()
                    .is_none_or(|at| crate::cache::within_quota_retention(Some(at)))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    (!filtered.is_empty()).then_some(Value::Object(filtered))
}

fn claude_cache_cooldown(cached: &CachedUsage, manual_refresh: bool) -> Duration {
    let error_kind = cached
        .retained
        .as_ref()
        .and_then(|r| r["queryError"]["kind"].as_str());
    let Some(kind) = error_kind else {
        // 用户要求 5h/7d 窗口到期后立即强制更新数据；若上游短暂延迟仍返回旧周期快照，
        // 与 AGY 对齐将冷却缩短为 15 秒（手动展开 5 秒），避免进度条长时间滞后。
        if cached
            .retained
            .as_ref()
            .is_some_and(|r| crate::quota_snapshot::usage_has_expired_window(&r["usage"], now_ms()))
        {
            return if manual_refresh {
                MANUAL_FAILURE_RETRY
            } else {
                FAILURE_RETRY
            };
        }
        return USAGE_REFRESH;
    };
    if manual_refresh {
        return MANUAL_FAILURE_RETRY;
    }
    // 与 AGY quota_cache_cooldown 对齐：仅未登录/不支持走 60 秒自动退避，
    // query_failed 与 incomplete 均按 15 秒短退避重试，失败 5 秒后手动展开允许立即重试。
    if matches!(kind, "unauthenticated" | "unsupported") {
        USAGE_REFRESH
    } else {
        FAILURE_RETRY
    }
}

/// 用缓存回答额度读取，返回（响应，是否需要后台刷新）；响应为 None 表示没有可显示结果，须等待本次 CLI 读取。
fn cached_usage(
    cached: Option<&CachedUsage>,
    config: &WslConfig,
    allow_probe: bool,
    manual_refresh: bool,
) -> (Option<Value>, bool) {
    let cached = cached.filter(|cached| cached.config == *config);
    let now = now_ms();
    let recent = cached.is_some_and(|cached| {
        let elapsed = cached.checked.elapsed();
        let error_kind = cached
            .retained
            .as_ref()
            .and_then(|r| r["queryError"]["kind"].as_str());
        let hard_backoff = matches!(error_kind, Some("unauthenticated" | "unsupported"));
        if !hard_backoff
            && cached.retained.as_ref().is_some_and(|r| {
                crate::quota_snapshot::usage_requires_immediate_reset_refresh(
                    &r["usage"],
                    elapsed,
                    now,
                )
            })
        {
            return false;
        }
        elapsed < claude_cache_cooldown(cached, manual_refresh)
    });
    let retained = cached
        .and_then(|cached| cached.retained.as_ref())
        .filter(|response| {
            response["usage"].is_object()
                || recent
                    && (response.get("accountScope").is_some()
                        || response["queryError"].is_object())
        });
    match retained {
        // 超过刷新周期：先返回保留结果供底部立即显示，后台经 CLI 刷新，网页据 refreshing 提前复查。
        Some(response) if allow_probe && !recent => {
            let mut response = response.clone();
            response["refreshing"] = json!(true);
            (Some(response), true)
        }
        Some(response) => {
            crate::cache::hit(crate::cache::Kind::ClaudeQuota);
            (Some(response.clone()), false)
        }
        // 只读设备只看保留结果，不能因此启动可能加载用户配置的 CLI；刷新周期内的失败按退避返回未知。
        None if !allow_probe || recent => (
            Some(
                json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),"usage":null}),
            ),
            false,
        ),
        None => (None, false),
    }
}

fn local_windows(usage: &Value) -> Value {
    json!(
        [("fiveHour", 5 * 60 * 60 * 1000u64), ("sevenDay", 7 * 24 * 60 * 60 * 1000u64)]
            .into_iter()
            .filter(|(key, _)| !usage[*key]["resetsAt"].is_null())
            .map(|(key, duration)| json!({"key":key,"durationMs":duration,"resetsAt":usage[key]["resetsAt"]}))
            .collect::<Vec<_>>()
    )
}

fn active_local_windows(usage: &Value, now: u64) -> Value {
    json!(
        [("fiveHour", 5 * 60 * 60 * 1000u64), ("sevenDay", 7 * 24 * 60 * 60 * 1000u64)]
            .into_iter()
            .filter(|(key, _)| crate::quota_snapshot::window_active(&usage[*key], now))
            .map(|(key, duration)| json!({"key":key,"durationMs":duration,"resetsAt":usage[key]["resetsAt"]}))
            .collect::<Vec<_>>()
    )
}

fn metrics_scope(usage: &Value, windows: &Value) -> Value {
    // 两个账号哪怕重置时间完全相同，也不能共用本地统计或把迟到详情写回新账号。
    usage["accountScope"]
        .as_str()
        .map(|s| json!([s, windows]))
        .unwrap_or_else(|| windows.clone())
}

/// `claude_usage_stats.py` 体积已逼近 Windows `CreateProcessW` 32,767 字符上限：
/// 经 `crate::wsl_python::CachedScript` 短 `-c` 引导与 `stdin` 首行 Base64 传输，防止后续演进越线触发 WinError 206。
static CLAUDE_USAGE_STATS_SCRIPT: crate::wsl_python::CachedScript =
    crate::wsl_python::CachedScript::new(
        "claude_usage_stats.py",
        include_str!("claude_usage_stats.py"),
    );

async fn local_metrics(
    config: &WslConfig,
    windows: Value,
    prices: &Value,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> anyhow::Result<Value> {
    if config.is_local() {
        let prices_owned = prices.clone();
        let now = now_ms();
        return tokio::time::timeout(
            Duration::from_secs(16),
            tokio::task::spawn_blocking(move || {
                super::local::usage_stats::collect(now, &windows, &prices_owned)
            }),
        )
        .await??;
    }
    let request_bytes = serde_json::to_vec(&json!({
        "nowMs": now_ms(),
        "windows": windows,
        "prices": prices,
    }))?;
    // OPT-046（D-01）：手动刷新额度（AllowWake）用 ActiveForeground；后台 60s 自动探测（RequireRunning）
    // 经 background_readonly_lease，在空闲满 60s 后自动降级 PassivePiggyback 且绝不重置 5 分钟保眠时钟。
    let lease = match wake_policy {
        crate::wsl_gateway::WakePolicy::AllowWake(_) => {
            crate::wsl_sidecar::LeaseKind::ActiveForeground
        }
        crate::wsl_gateway::WakePolicy::RequireRunning => {
            crate::wsl_worker::background_readonly_lease(&config.distribution)
        }
    };
    let output = match crate::wsl_worker::run_pooled_script_with_lease(
        &crate::wsl_worker::PooledScriptRequest {
            distribution: &config.distribution,
            user: &config.user,
            cd: Some("~"),
            login_shell: true,
            script: &CLAUDE_USAGE_STATS_SCRIPT,
            script_args: &[],
            stdin_bytes: &request_bytes,
            timeout: Duration::from_secs(16),
            max_stdout_bytes: 64 * 1024,
            max_stderr_bytes: 4 * 1024,
            logger: None,
        },
        lease,
        wake_policy,
    )
    .await
    {
        Ok(output) => output,
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            anyhow::bail!("本地额度采集响应过大");
        }
        Err(err) => return Err(err.into()),
    };
    let status = output.status;
    anyhow::ensure!(
        status.success(),
        "本地额度采集未完成（{status}）：{}",
        crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout)
    );
    let value = parse_local_metrics_stdout(&output.stdout)?;
    anyhow::ensure!(value.is_object(), "本地额度采集响应无效");
    Ok(value)
}

const LOCAL_METRICS_SENTINEL: &str = "__ELVES_CLAUDE_USAGE_STATS__";

/// 按哨兵前缀解析 WSL Python 额度账本输出，免疫登录 Shell `.profile` / 无换行横幅及非 UTF-8 噪声；
/// 兼容直接输出纯 JSON 的旧测试夹具。
fn parse_local_metrics_stdout(bytes: &[u8]) -> anyhow::Result<Value> {
    let text = String::from_utf8_lossy(bytes);
    let parsed: Value = if let Some((_, after)) = text.rsplit_once(LOCAL_METRICS_SENTINEL) {
        let line = after.lines().next().unwrap_or("").trim();
        serde_json::from_str(line).context("本地额度采集哨兵 JSON 解析失败")?
    } else {
        serde_json::from_str(text.trim()).context("本地额度采集 JSON 解析失败")?
    };
    if !parsed.is_object() {
        anyhow::bail!("本地额度采集输出不是 JSON 对象");
    }
    Ok(parsed)
}

async fn native_usage(
    config: &WslConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
    on_identity: impl FnOnce(&Value),
) -> anyhow::Result<(Value, Option<String>)> {
    if !config.is_local() {
        crate::wsl_gateway::check_wsl_wake(&config.distribution, wake_policy).await?;
    }
    // 用户要求所有官方额度读取经过目标本机或所属 WSL 的原生 Claude CLI：仅初始化与 get_usage，不发送 user 帧、不恢复任务。
    // 此专用元数据进程固定在目标用户 Home 目录、不持久化会话、仅在本进程关闭 Hooks/MCP，原实例设置保持原样。
    let mut command = Claude::cli_command(config, None)?;
    command.args([
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--strict-mcp-config",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ]);
    enum QuotaChild {
        Wsl(crate::wsl_gateway::SupervisedWslChild),
        Local(tokio::process::Child),
    }

    let is_wsl = !config.is_local();
    let wsl_token = is_wsl.then(crate::wsl_gateway::next_wsl_token);
    if let Some(ref token) = wsl_token {
        crate::wsl_gateway::inject_wsl_token_env(&mut command, token);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(!is_wsl);
    let child = command.spawn().context("无法启动 Claude 额度读取进程")?;
    let mut managed = match wsl_token {
        Some(token) => QuotaChild::Wsl(crate::wsl_gateway::SupervisedWslChild::from_spawned(
            child,
            Some(crate::wsl_gateway::WslTarget::new(
                &config.distribution,
                Some(&config.user),
            )),
            token,
        )),
        None => QuotaChild::Local(child),
    };
    let (mut writer, mut reader) = match &mut managed {
        QuotaChild::Wsl(sup) => {
            let w = sup.take_stdin().context("Claude stdin 不可用")?;
            let r = BufReader::new(sup.take_stdout().context("Claude stdout 不可用")?);
            (w, r)
        }
        QuotaChild::Local(local) => {
            let w = local.stdin.take().context("Claude stdin 不可用")?;
            let r = BufReader::new(local.stdout.take().context("Claude stdout 不可用")?);
            (w, r)
        }
    };
    let outcome = tokio::time::timeout(QUERY_TIMEOUT, async {
        let initialization = control(
            &mut reader,
            &mut writer,
            "quota-initialize",
            json!({"subtype":"initialize"}),
        )
        .await?;
        // 用户要求弹窗显示已登录账号；邮箱只来自对应 WSL Claude CLI 的 initialize.account.email。
        let account_email = normalize_account_email(initialization["account"]["email"].as_str());
        on_identity(&initialization["account"]);
        // 原生 get_usage 支持跳过行为分析；额度读取不得扫描近七天的全部会话正文。
        let usage = control(
            &mut reader,
            &mut writer,
            "quota-read",
            json!({"subtype":"get_usage","skip_behaviors":true}),
        )
        .await?;
        Ok::<_, anyhow::Error>((usage, account_email))
    })
    .await;
    drop(writer);
    drop(reader);
    match managed {
        QuotaChild::Wsl(sup) => {
            let _ = sup.graceful_shutdown().await;
        }
        QuotaChild::Local(mut local) => {
            if tokio::time::timeout(Duration::from_secs(2), local.wait())
                .await
                .is_err()
            {
                let _ = local.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(2), local.wait()).await;
            }
        }
    }
    outcome.context("Claude 额度读取超时")?
}

async fn native_time_zone(config: &WslConfig) -> Option<String> {
    // 复用 OPT-046 决策 1A 跨后端共享的 15 分钟 WSL 时区内存缓存（RequireRunning 零唤醒）。
    crate::preferences::wsl_time_zone_cached(&config.distribution, &config.user).await
}

async fn control(
    reader: &mut (impl AsyncBufRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    id: &str,
    request: Value,
) -> anyhow::Result<Value> {
    let mut bytes =
        serde_json::to_vec(&json!({"type":"control_request","request_id":id,"request":request}))?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await?;
    for _ in 0..64 {
        let mut line = Vec::new();
        let size = tokio::io::AsyncReadExt::take(&mut *reader, (MAX_CONTROL_FRAME + 1) as u64)
            .read_until(b'\n', &mut line)
            .await?;
        anyhow::ensure!(
            size > 0 && size <= MAX_CONTROL_FRAME && line.ends_with(b"\n"),
            "Claude 额度控制响应不完整或过大"
        );
        let frame: Value = serde_json::from_slice(&line)?;
        if frame["type"] != "control_response" || frame["response"]["request_id"] != id {
            continue;
        }
        anyhow::ensure!(
            frame["response"]["subtype"] == "success",
            "Claude 未提供额度读取能力"
        );
        return Ok(frame["response"]["response"].clone());
    }
    anyhow::bail!("Claude 未返回对应额度控制响应")
}

fn normalize_account_email(value: Option<&str>) -> Option<String> {
    let email = value?.trim();
    if email.is_empty()
        || email.len() > 320
        || email.matches('@').count() != 1
        || email
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return None;
    }
    Some(email.to_owned())
}

#[cfg(test)]
fn normalize_usage(value: &Value, observed_at: u64) -> Value {
    normalize_usage_with_account(value, observed_at, None)
}

fn normalize_usage_with_account(
    value: &Value,
    observed_at: u64,
    account_email: Option<&str>,
) -> Value {
    // 原生 CLI 负责判断账号订阅；API Key、Bedrock、Vertex 或缺少 profile scope 时不显示额度。
    if value["rate_limits_available"] != true {
        return Value::Null;
    }
    // 用户要求标题右侧展示真实等级：只透传所属 WSL Claude CLI 的原始类型，不推断套餐倍率或读取其他来源。
    // 64 字节仅限制等级字段；用户确认等级缺失时直接隐藏标签，不能丢掉 CLI 已返回的有效额度或填入示例等级。
    let subscription_type = value["subscription_type"]
        .as_str()
        .map(str::trim)
        .filter(|kind| {
            !kind.is_empty()
                && kind.len() <= 64
                && kind.as_bytes()[0].is_ascii_alphanumeric()
                && kind
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b" _+()./-".contains(&byte))
        });
    let mut result = json!({"source":"claude-native-usage","observedAtMs":observed_at,
        "subscriptionType":subscription_type});
    if let Some(account_email) = normalize_account_email(account_email) {
        // 用户要求只透传登录邮箱，不导出 initialize 中的 Token、组织内部字段或其他账号对象。
        result["accountEmail"] = json!(account_email);
    }
    let mut count = 0;
    for (native, field) in [("five_hour", "fiveHour"), ("seven_day", "sevenDay")] {
        let window = &value["rate_limits"][native];
        let Some(percent) = window
            .get("used_percentage")
            .or_else(|| window.get("utilization"))
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && (0.0..=100.0).contains(value))
        else {
            continue;
        };
        // get_usage 返回 ISO 时间；兼容 statusline 的 Unix 秒数。只放行时间字符，网页再校验并处理过期。
        let reset = match &window["resets_at"] {
            Value::String(value)
                if (20..=40).contains(&value.len())
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || b"-+:TZ.".contains(&byte)) =>
            {
                json!(value)
            }
            Value::Number(value) if value.as_f64().is_some_and(|n| n.is_finite() && n > 0.0) => {
                json!(value)
            }
            _ => Value::Null,
        };
        result[field] = json!({"usedPercentage":percent,"resetsAt":reset});
        count += 1;
    }
    if count == 0 { Value::Null } else { result }
}

#[cfg(test)]
#[path = "claude_usage/tests.rs"]
mod tests;
