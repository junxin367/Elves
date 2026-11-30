//! Claude 订阅额度与多端统一账号档案：只经对应 WSL 内的原生 CLI 读取，不读取凭据或自行请求额度接口。
use super::{Claude, WslConfig, now_ms};
use anyhow::Context;
use serde_json::{Value, json};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};

// 用户要求打开 Claude 会话时编辑区底部额度能立即显示，同时数据要及时刷新（2026-11-15 调整，原为统一缓存 72 小时）：
// - 只保留同一账号最后一份完整 5h/7d 快照；读取失败或部分响应不覆盖、不延长原采集时间；
// - 距上次读取超过 60 秒（与网页 claudeUsageRefreshMs 一致）即重新经原生 CLI 读取：已有保留结果时先返回并在后台刷新，
//   响应带 refreshing 让网页提前复查；没有可显示结果时等待本次读取。失败同样按 60 秒退避，不反复启动 CLI。
// - 账号邮箱与订阅版本标签作为多端统一的持久化业务数据保存（不因重启或超过 72 小时自动清空），
//   仅在显式退出、换号、切 API 模式或实例配置变化时失效；会话/目录/额度链路自然触发更新，24 小时无自然更新时后台定期复核。
const USAGE_REFRESH: Duration = crate::cache::QUOTA_REFRESH;
const PROFILE_REVALIDATE_MS: u64 = crate::cache::ACCOUNT_PROFILE_REVALIDATE_MS;
const PROFILE_PROBE_RETRY: Duration = Duration::from_secs(600);
const USAGE_RETENTION_MS: u64 = crate::cache::QUOTA_PROFILE_MAX_AGE_MS;
const QUERY_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_CONTROL_FRAME: usize = 512 * 1024;
const TIMEZONE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_TIMEZONE_PROBE_BYTES: usize = 16 * 1024;
const TIMEZONE_PROBE: &str = r#"printf '__CODEX_ELVES_TZ__%s\n' "${TZ-}"; printf '__CODEX_ELVES_DATE__%s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z %z' 2>/dev/null || true)"; printf '__CODEX_ELVES_LOCALTIME__%s\n' "$(readlink -f /etc/localtime 2>/dev/null || true)""#;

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

fn sanitize_subscription_type(raw: Option<&str>) -> Option<String> {
    let kind = raw?.trim();
    if !kind.is_empty()
        && kind.len() <= 64
        && kind.as_bytes()[0].is_ascii_alphanumeric()
        && kind
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" _+()./-".contains(&byte))
    {
        Some(kind.to_owned())
    } else {
        None
    }
}

fn account_scope_from_value(account: &Value) -> (Option<String>, Option<String>) {
    let email = normalize_account_email(account["email"].as_str()).map(|s| s.to_lowercase());
    let scope = email.as_ref().map(|e| {
        crate::hash(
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
    let profile_id = crate::account_profile::account_profile_id(instance_id, &account_scope);
    let (email, plan) = profile.display_pair();
    let now = now_ms();
    crate::account_profile::AccountProfileRecord {
        profile_id,
        backend: "claude".to_owned(),
        instance_id: instance_id.to_owned(),
        account_scope,
        email,
        plan,
        subscription_type: profile.subscription_type.clone(),
        status: if profile.signed_out {
            "signed_out".to_owned()
        } else {
            "active".to_owned()
        },
        observed_at: profile.updated_at,
        rpc_verified_at: profile.updated_at,
        last_used_at: now,
        metadata: json!({
            "config": profile.config,
            "scope": profile.scope,
        }),
    }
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
        let gate = self
            .lock(&format!("claude-account-profile:{instance_id}"))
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
            controller.shared_settings.instance_settings_changed(
                &controller,
                instance_id,
                &json!({}),
            );
        }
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
        let gate = self.lock(&format!("claude-account-profile:{instance}")).await;
        let _guard = gate.lock().await;
        let previous = self.load_account_profile(config).await;
        let previous_display = previous.as_ref().map(AccountProfile::display_pair);
        let normalized_email = email
            .as_deref()
            .and_then(|raw| normalize_account_email(Some(raw)))
            .map(|s| s.to_lowercase());
        let normalized_tier = sanitize_subscription_type(subscription_type.as_deref());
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
                            .find(|r| !r.is_signed_out() && r.email.as_deref() == Some(mail.as_str()))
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
            controller.shared_settings.instance_settings_changed(
                &controller,
                &instance,
                &json!({}),
            );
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
            && config.validate().is_ok()
        {
            self.spawn_account_profile_refresh(config, false).await;
        }
    }

    async fn spawn_account_profile_refresh(
        self: &Arc<Self>,
        config: &WslConfig,
        signed_out_retry: bool,
    ) {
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
        let lock = self.lock(&format!("subscription-usage:{instance}")).await;
        if lock.try_lock().is_err() {
            return;
        }
        let claude = Arc::clone(self);
        let cfg = config.clone();
        tokio::spawn(async move {
            let _ = claude.read_account_usage(&cfg, None).await;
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

    /// 会话实例设置页入口（仅在确认当前非 API 模式时调用）：
    /// 立即返回跨重启持久化的账号与版本标签；若此前刚从 API 模式切回账号模式，自动重新激活上次留存的账号档案，
    /// 当允许探测且数据为空或距上次核对超过 24 小时时，后台触发所属 WSL 原生 Claude CLI 补齐并自动刷新多端设置页。
    pub async fn account_profile_for_settings(
        self: &Arc<Self>,
        config: &WslConfig,
        allow_probe: bool,
    ) -> (Option<String>, Option<String>) {
        let mut profile = self.load_account_profile(config).await;
        if profile.is_none() {
            // 若此前处于 API 模式而现在原生配置已切回账号模式，自动从 account_profiles 恢复上一次留存的账号档案。
            let instance = config.instance_id();
            let dir = self.directory.clone();
            let cfg = config.clone();
            let restored = tokio::task::spawn_blocking(move || {
                let conn = crate::account_profile::read_connection(&dir, &instance)
                    .ok()
                    .flatten()?;
                if conn.active_mode != "api" {
                    return None;
                }
                let last = crate::account_profile::read_last_account(&dir, &instance)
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
                    .insert(config.instance_id(), restored_profile.clone());
                profile = Some(restored_profile);
            }
        }
        let pair = self.cached_account_profile(config).await;
        if !allow_probe || config.validate().is_err() {
            return pair;
        }
        let signed_out = profile.as_ref().is_some_and(|p| p.signed_out);
        let missing = pair.0.is_none() || pair.1.is_none();
        let overdue = profile
            .as_ref()
            .is_some_and(AccountProfile::needs_revalidate);
        if signed_out {
            // 已标记退出时按 10 分钟退避复核，支持用户在终端重登录后直接打开设置页自愈。
            self.spawn_account_profile_refresh(config, true).await;
        } else if missing || overdue {
            self.spawn_account_profile_refresh(config, false).await;
        }
        pair
    }

    pub async fn session_subscription_usage(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
        include_local: bool,
    ) -> anyhow::Result<Value> {
        let conversation = self.conversation(id).await?;
        self.subscription_usage(conversation.config, allow_probe, include_local)
            .await
    }

    pub async fn subscription_usage(
        self: &Arc<Self>,
        config: WslConfig,
        allow_probe: bool,
        include_local: bool,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        let mut response = self.account_usage(&config, allow_probe).await?;
        if response["usage"].is_object() {
            let scope = response["accountScope"].as_str().map(str::to_owned);
            if let Some(s) = &scope {
                response["usage"]["accountScope"] = json!(s);
            }
            // 账号百分比经原生 CLI；金额、Token、预测仅覆盖对应 WSL 的本地数值账本。
            // 用户要求弹窗缓存优先：普通轮询也附带已有新鲜详情，只有显式展开才允许扫描日志或更新价格。
            let metrics = if include_local
                && !crate::quota_snapshot::historical(&response["usage"], now_ms())
            {
                self.local_usage(&config, &response["usage"], allow_probe)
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
                if !self.quota_snapshots.matches(&b, &scope) {
                    response["invalidate"] = json!(true);
                }
            }
        }
        let storage_error = self.quota_snapshots.error(&crate::quota_snapshot::binding("claude", &config));
        let failure = if response["queryError"].is_null() { &storage_error } else { &response["queryError"] };
        response["cacheStatus"] = crate::cache::usage_status(&response["usage"], failure, response["refreshing"] == true);
        Ok(response)
    }

    async fn account_usage(
        self: &Arc<Self>,
        config: &WslConfig,
        allow_probe: bool,
    ) -> anyhow::Result<Value> {
        let instance = config.instance_id();
        // 先查缓存且不持有实例锁：其他请求或后台刷新正在等待 CLI 时，打开会话仍能立即拿到保留结果。
        let (has_memory_entry, cached, refresh) = {
            let guard = self.subscription_usage_cache.lock().await;
            let entry = guard.get(&instance).filter(|e| e.config == *config);
            let (cached, refresh) = cached_usage(entry, config, allow_probe);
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
                if allow_probe {
                    self.spawn_account_profile_refresh(config, false).await;
                }
                return Ok(json!({
                    "ok": true,
                    "backend": "claude",
                    "instanceId": instance,
                    "accountScope": profile.scope,
                    "usage": persisted,
                    "refreshing": allow_probe
                }));
            }
        }
        if refresh {
            let lock = self.lock(&format!("subscription-usage:{instance}")).await;
            // 已有读取在途时不再排队后台任务；在途读取完成后网页复查即可拿到新结果。
            if lock.try_lock().is_ok() {
                let claude = Arc::clone(self);
                let config = config.clone();
                tokio::spawn(async move {
                    let _ = claude.read_account_usage(&config, None).await;
                });
            }
        }
        match cached {
            Some(response) => Ok(response),
            None => {
                // 重启后用同一个原生进程的 initialize 核对账号，一旦命中磁盘就先回显，get_usage 继续完成。
                let (tx, rx) = tokio::sync::oneshot::channel();
                let (claude, cfg) = (self.clone(), config.clone());
                let mut job =
                    tokio::spawn(async move { claude.read_account_usage(&cfg, Some(tx)).await });
                tokio::select! {early=rx=>match early {Ok(v)=>Ok(v),Err(_)=>job.await?},done=&mut job=>done?}
            }
        }
    }

    async fn read_account_usage(
        &self,
        config: &WslConfig,
        early: Option<tokio::sync::oneshot::Sender<Value>>,
    ) -> anyhow::Result<Value> {
        let instance = config.instance_id();
        let lock = self.lock(&format!("subscription-usage:{instance}")).await;
        let _guard = lock.lock().await;
        // 等锁期间其他请求或后台刷新可能刚完成读取：60 秒内（含失败退避）直接复用，不重复启动 CLI。
        if let (Some(response), false) = cached_usage(
            self.subscription_usage_cache.lock().await.get(&instance),
            config,
            true,
        ) {
            return Ok(response);
        }
        let binding = crate::quota_snapshot::binding("claude", config);
        let mut scope = None;
        let mut unavailable = false;
        let mut query_error = Value::Null;
        let mut observed_ok = false;
        let mut observed_email = None;
        let mut observed_tier = None;
        crate::cache::load(crate::cache::Kind::ClaudeQuota);
        let usage = match native_usage(config, |account| {
            scope = Some(self.bind_quota_account(config, account, early));
        })
        .await
        {
            Ok((value, account_email)) => {
                observed_ok = true;
                observed_email = account_email.clone();
                observed_tier = sanitize_subscription_type(value["subscription_type"].as_str());
                unavailable = value["rate_limits_available"] == false;
                if unavailable { query_error = crate::cache::failure("unsupported", "所属 Claude CLI 未提供当前授权的额度信息"); }
                let mut usage =
                    normalize_usage_with_account(&value, now_ms(), account_email.as_deref());
                if usage.is_object()
                    && let Some(time_zone) = native_time_zone(config).await
                {
                    // 用户要求网页账号弹层与原生 Claude 文本使用同一目标 WSL 时区；
                    // 时区探针与 Claude 使用相同的发行版、用户、Home 目录和登录启动路径。
                    usage["timeZone"] = json!(time_zone);
                }
                usage
            }
            // 旧 CLI、不适用的认证或读取失败均保持未知；不回退到凭据读取、HTTP 或第三方服务。
            Err(failure) => {
                crate::cache::failed(crate::cache::Kind::ClaudeQuota);
                query_error = crate::cache::failure("query_failed", format!("{failure:#}"));
                Value::Null
            },
        };
        if query_error.is_null() && !crate::quota_snapshot::complete(&usage) {
            query_error = crate::cache::failure("incomplete", "所属 Claude CLI 没有返回同次完整的 5h / 7d 额度，已保留上次记录");
        }
        let (scope, response) = {
            let mut cache = self.subscription_usage_cache.lock().await;
            let scope = scope.or_else(|| {
                cache
                    .get(&instance)
                    .filter(|e| e.config == *config)
                    .and_then(|e| {
                        e.retained.as_ref()?["accountScope"]
                            .as_str()
                            .map(str::to_owned)
                    })
            });
            let usage = if let Some(key) = scope.as_deref() {
                if unavailable {
                    self.quota_snapshots.clear(&binding, key);
                    Value::Null
                } else {
                    self.quota_snapshots.publish(&binding, key, &usage, false)
                }
            } else {
                Value::Null
            };
            let response = json!({"ok":true,"backend":"claude","instanceId":instance,"accountScope":scope,"usage":usage,"invalidate":unavailable,"queryError":query_error});
            let retained = Some(response.clone());
            cache.insert(
                instance,
                CachedUsage {
                    config: config.clone(),
                    checked: Instant::now(),
                    retained,
                },
            );
            (scope, response)
        };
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
        Ok(response)
    }

    fn bind_quota_account(
        &self,
        config: &WslConfig,
        account: &Value,
        early: Option<tokio::sync::oneshot::Sender<Value>>,
    ) -> String {
        // 只取该 WSL CLI 自己确认的身份字段；未知身份不能恢复磁盘，不保存 CLI 的原始账号对象。
        let email = normalize_account_email(account["email"].as_str()).map(|s| s.to_lowercase());
        let scope = email
            .as_ref()
            .map(|e| {
                crate::hash(
                    &json!([
                        e,
                        account["organizationUuid"].as_str(),
                        account["organizationId"].as_str(),
                        account["organization"].as_str(),
                        account["apiKeySource"].as_str()
                    ])
                    .to_string(),
                )
            })
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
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

    async fn local_usage(&self, config: &WslConfig, usage: &Value, allow_probe: bool) -> Value {
        let instance = config.instance_id();
        let windows = local_windows(usage);
        let cache_key=metrics_scope(usage,&windows);
        if windows.as_array().is_none_or(Vec::is_empty) {
            return Value::Null;
        }
        let lock = self.lock(&format!("subscription-local:{instance}")).await;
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
        // 公开价格表由 public_prices.rs 统一下载与缓存（24 小时刷新，失败沿用旧表并 5 分钟后重试）。
        let prices = crate::public_prices::load(&self.directory).await;
        let metrics = local_metrics(config, windows.clone(), &prices)
            .await
            .unwrap_or(Value::Null);
        // 失败只让详情显示未知；不清空原生额度，不阻断会话或反复启动扫描，也不覆盖同窗口已保留的统计。
        let succeeded = ["fiveHour", "sevenDay"]
            .iter()
            .any(|key| metrics[*key].is_object());
        let mut cache = self.local_usage_cache.lock().await;
        let retained = if succeeded {
            Some((now_ms(), metrics.clone()))
        } else {
            cache
                .get(&instance)
                .filter(|cached| cached.config == *config && cached.windows == cache_key)
                .and_then(|cached| cached.retained.clone())
        };
        cache.insert(
            instance,
            CachedLocalUsage {
                config: config.clone(),
                checked: Instant::now(),
                windows:cache_key,
                retained: retained.clone(),
            },
        );
        if succeeded {
            metrics
        } else {
            retained.map_or(Value::Null, |(_, metrics)| metrics)
        }
    }

    async fn cached_local_usage(&self, config: &WslConfig, usage: &Value) -> Option<Value> {
        let cache = self.local_usage_cache.lock().await;
        let cached = cache.get(&config.instance_id())?;
        let (collected, metrics) = cached.retained.as_ref()?;
        (cached.config == *config
            && cached.windows == metrics_scope(usage,&local_windows(usage))
            && within_retention(Some(*collected)))
        .then(|| metrics.clone())
    }
}

/// 用缓存回答额度读取，返回（响应，是否需要后台刷新）；响应为 None 表示没有可显示结果，须等待本次 CLI 读取。
fn cached_usage(
    cached: Option<&CachedUsage>,
    config: &WslConfig,
    allow_probe: bool,
) -> (Option<Value>, bool) {
    let cached = cached.filter(|cached| cached.config == *config);
    let recent = cached.is_some_and(|cached| cached.checked.elapsed() < USAGE_REFRESH);
    let retained = cached
        .and_then(|cached| cached.retained.as_ref())
        .filter(|response| {
            response["usage"].is_object() || recent && response.get("accountScope").is_some()
        });
    match retained {
        // 超过刷新周期：先返回保留结果供底部立即显示，后台经 CLI 刷新，网页据 refreshing 提前复查。
        Some(response) if allow_probe && !recent => {
            let mut response = response.clone();
            response["refreshing"] = json!(true);
            (Some(response), true)
        }
        Some(response) => { crate::cache::hit(crate::cache::Kind::ClaudeQuota); (Some(response.clone()), false) },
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

/// 原采集时间仍在 72 小时保留期内（允许 30 秒时钟误差），与网页 claudeUsageMaxAgeMs 的判断一致。
fn within_retention(observed_at: Option<u64>) -> bool {
    let now = now_ms();
    observed_at.is_some_and(|at| {
        at > 0 && at <= now + 30_000 && now.saturating_sub(at) < USAGE_RETENTION_MS
    })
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

fn metrics_scope(usage: &Value, windows: &Value) -> Value {
    // 两个账号哪怕重置时间完全相同，也不能共用本地统计或把迟到详情写回新账号。
    usage["accountScope"]
        .as_str()
        .map(|s| json!([s, windows]))
        .unwrap_or_else(|| windows.clone())
}

async fn local_metrics(
    config: &WslConfig,
    windows: Value,
    prices: &Value,
) -> anyhow::Result<Value> {
    let mut command = Claude::wsl(config)?;
    // 独立只读 Python 采集器在目标 WSL 运行；不执行 Claude、不操作原生日志或配置。
    // 扫描预算 12 秒，外层 16 秒覆盖 WSL 启动；连同原生查询与价格下载不超过网页 60 秒读取上限。
    command.args(["--cd", "~"]);
    Claude::wsl_login_exec(&mut command, "python3");
    command.args(["-I", "-c", include_str!("claude_usage_stats.py")]);
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut writer = child.stdin.take().context("本地额度采集输入不可用")?;
    let mut reader = child.stdout.take().context("本地额度采集输出不可用")?;
    let value = tokio::time::timeout(Duration::from_secs(16), async {
        let request = json!({"nowMs":now_ms(),"windows":windows,"prices":prices});
        writer.write_all(&serde_json::to_vec(&request)?).await?;
        writer.shutdown().await?;
        drop(writer);
        let mut bytes = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(
            &mut tokio::io::AsyncReadExt::take(&mut reader, 32 * 1024 + 1),
            &mut bytes,
        )
        .await?;
        anyhow::ensure!(bytes.len() <= 32 * 1024, "本地额度采集响应过大");
        anyhow::ensure!(child.wait().await?.success(), "本地额度采集未完成");
        let value: Value = serde_json::from_slice(&bytes)?;
        anyhow::ensure!(value.is_object(), "本地额度采集响应无效");
        Ok::<Value, anyhow::Error>(value)
    })
    .await??;
    Ok(value)
}

async fn native_usage(config: &WslConfig,on_identity:impl FnOnce(&Value)) -> anyhow::Result<(Value, Option<String>)> {
    let mut command = Claude::wsl(config)?;
    // 用户要求所有额度读取经过原 WSL 的 Claude：仅初始化与 get_usage，不发送 user 帧、不恢复任务。
    // 此专用元数据进程不持久化会话；只在本进程关闭 Hooks/MCP，原实例设置及正常执行能力保持原样。
    command.args(["--cd", "~"]);
    Claude::wsl_login_exec(&mut command, &config.executable);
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
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("无法启动 Claude 额度读取进程")?;
    let mut writer = child.stdin.take().context("Claude stdin 不可用")?;
    let mut reader = BufReader::new(child.stdout.take().context("Claude stdout 不可用")?);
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
    if tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .is_err()
    {
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    outcome.context("Claude 额度读取超时")?
}

fn valid_time_zone(value: &str) -> bool {
    let value = value.trim();
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('/')
        && !value.contains("..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._+-/".contains(&byte))
        && (value == "UTC" || value.contains('/'))
}

fn time_zone_from_probe(output: &str) -> Option<String> {
    let mut environment = None;
    let mut environment_present = false;
    let mut date_present = false;
    let mut localtime = None;
    for line in output.lines() {
        if let Some(value) = line.strip_prefix("__CODEX_ELVES_TZ__") {
            let value = value.trim();
            environment_present = !value.is_empty();
            if valid_time_zone(value) {
                environment = Some(value.to_owned());
            }
        } else if let Some(value) = line.strip_prefix("__CODEX_ELVES_DATE__") {
            date_present = !value.trim().is_empty();
        } else if let Some(value) = line.strip_prefix("__CODEX_ELVES_LOCALTIME__") {
            let value = value.trim();
            let value = value
                .strip_prefix("/usr/share/zoneinfo/")
                .or_else(|| value.strip_prefix("/usr/lib/zoneinfo/"))
                .unwrap_or(value);
            if valid_time_zone(value) {
                localtime = Some(value.to_owned());
            }
        }
    }
    if !date_present {
        return None;
    }
    environment.or_else(|| (!environment_present).then_some(localtime).flatten())
}

async fn native_time_zone(config: &WslConfig) -> Option<String> {
    let mut command = Claude::wsl(config).ok()?;
    command.args(["--cd", "~"]);
    Claude::wsl_login_exec(&mut command, "sh");
    command.args(["-c", TIMEZONE_PROBE]);
    let output = tokio::time::timeout(TIMEZONE_PROBE_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() || output.stdout.len() > MAX_TIMEZONE_PROBE_BYTES {
        return None;
    }
    time_zone_from_probe(&String::from_utf8_lossy(&output.stdout))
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
mod tests {
    use super::*;

    #[tokio::test]
    async fn quota_disk_reopens_after_native_claude_identity_without_waiting_for_get_usage() {
        let directory = tempfile::tempdir().unwrap();
        let cfg = WslConfig::default();
        let binding = crate::quota_snapshot::binding("claude", &cfg);
        let account =
            json!({"email":"user@example.test","organizationUuid":"A","opaque":"not-for-storage"});
        let first = Claude::new(directory.path()).unwrap();
        let scope = first.bind_quota_account(&cfg, &account, None);
        let at = now_ms() - 86_400_000 * 8;
        first.quota_snapshots.publish(&binding,&scope,&json!({"source":"claude-native-usage","observedAtMs":at,
            "fiveHour":{"usedPercentage":23,"resetsAt":null},"sevenDay":{"usedPercentage":8,"resetsAt":null}}),false);
        drop(first);
        let reopened = Claude::new(directory.path()).unwrap();
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        reopened.bind_quota_account(&cfg, &account, Some(tx));
        let response = rx.try_recv().unwrap();
        assert_eq!(response["usage"]["historical"], true);
        assert_eq!(response["usage"]["observedAtMs"], at);
        assert_eq!(response["refreshing"], true);
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        let new_scope = reopened.bind_quota_account(
            &cfg,
            &json!({"email":"user@example.test","organizationUuid":"B"}),
            Some(tx),
        );
        assert_ne!(scope, new_scope);
        assert!(
            rx.try_recv().is_err() && reopened.quota_snapshots.get(&binding, &new_scope).is_null()
        );
    }

    #[test]
    fn account_email_is_exported_without_private_account_fields() {
        let raw = json!({"rate_limits_available":true,"subscription_type":"max",
            "account":{"token":"must-not-export"},"session":{"total_cost_usd":123},
            "rate_limits":{"five_hour":{"utilization":0,"resets_at":"2026-11-13T01:00:00Z"},
                "seven_day":{"utilization":52.4,"resets_at":1794618000},
                "extra_usage":{"used_credits":99}}});
        let result = normalize_usage_with_account(&raw, 1234, Some("user@example.test"));
        assert_eq!(result["fiveHour"]["usedPercentage"], 0.0);
        assert_eq!(result["sevenDay"]["usedPercentage"], 52.4);
        assert_eq!(result["observedAtMs"], 1234);
        assert_eq!(result["subscriptionType"], "max");
        assert_eq!(result["accountEmail"], "user@example.test");
        assert!(!result.to_string().contains("must-not-export"));
        assert!(!result.to_string().contains("used_credits"));
        for changes in [
            json!({"rate_limits_available":false}),
            json!({"rate_limits":null}),
        ] {
            let mut invalid = raw.clone();
            for (key, value) in changes.as_object().unwrap() {
                invalid[key] = value.clone();
            }
            assert!(normalize_usage(&invalid, 1234).is_null());
        }
    }

    #[test]
    fn invalid_account_email_is_not_exported() {
        let raw = json!({"rate_limits_available":true,
            "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":1794618000}}});
        for email in [
            "",
            "user",
            "user@@example.test",
            "user\n@example.test",
            "<img src=x>@example.test",
            &"x".repeat(321),
        ] {
            let result = normalize_usage_with_account(&raw, 1234, Some(email));
            assert!(result.get("accountEmail").is_none());
            assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
        }
        assert!(
            normalize_usage(&raw, 1234).get("accountEmail").is_none(),
            "未提供邮箱时保持旧额度输出形状"
        );
    }

    #[test]
    fn timezone_probe_prefers_login_environment_and_falls_back_to_localtime() {
        assert_eq!(
            time_zone_from_probe(
                "profile output\n__CODEX_ELVES_TZ__America/Los_Angeles\n\
                 __CODEX_ELVES_DATE__2026-11-14 21:33:37 PST -0800\n\
                 __CODEX_ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
            ),
            Some("America/Los_Angeles".into())
        );
        assert_eq!(
            time_zone_from_probe(
                "__CODEX_ELVES_TZ__\n\
                 __CODEX_ELVES_DATE__2026-11-14 13:33:37 CST +0800\n\
                 __CODEX_ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
            ),
            Some("Asia/Shanghai".into())
        );
        assert_eq!(
            time_zone_from_probe(
                "__CODEX_ELVES_TZ__PST8PDT\n\
                 __CODEX_ELVES_DATE__2026-11-14 21:33:37 PST -0800\n\
                 __CODEX_ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n"
            ),
            None,
            "无法由浏览器 Intl 识别的 POSIX TZ 不能静默改用其他时区"
        );
    }

    #[test]
    fn subscription_type_only_uses_native_field_and_missing_type_keeps_valid_usage() {
        let mut raw = json!({"rate_limits_available":true,
            "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":1794618000}}});
        for kind in [
            Value::Null,
            json!(""),
            json!("   "),
            json!(false),
            json!(123),
            json!({"plan":"max"}),
            json!("<img src=x>"),
            json!("max\nprivate"),
            json!("x".repeat(65)),
        ] {
            raw["subscription_type"] = kind;
            let result = normalize_usage(&raw, 1234);
            assert!(result["subscriptionType"].is_null());
            assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
        }
        raw.as_object_mut().unwrap().remove("subscription_type");
        assert!(normalize_usage(&raw, 1234)["subscriptionType"].is_null());
        for kind in ["pro", "max", "team", "enterprise", "custom-plan", "max_5x"] {
            raw["subscription_type"] = json!(format!(" {kind} "));
            assert_eq!(normalize_usage(&raw, 1234)["subscriptionType"], kind);
        }
        raw["rate_limits_available"] = json!(false);
        assert!(
            normalize_usage(&raw, 1234).is_null(),
            "等级字段不能绕过 CLI 的额度可用性判断"
        );
    }

    #[test]
    fn missing_and_invalid_windows_do_not_become_zero_percent() {
        let mut raw = json!({"rate_limits_available":true,"subscription_type":"pro",
            "rate_limits":{"five_hour":{"used_percentage":24,"resets_at":"secret-account-value"},
                "seven_day":{"utilization":101}}});
        let result = normalize_usage(&raw, 1234);
        assert_eq!(result["fiveHour"]["usedPercentage"], 24.0);
        assert!(result["fiveHour"]["resetsAt"].is_null());
        assert!(result.get("sevenDay").is_none());
        for invalid in [json!(-1), json!(true), json!("24"), Value::Null] {
            raw["rate_limits"]["five_hour"]["used_percentage"] = invalid;
            assert!(normalize_usage(&raw, 1234).is_null());
        }
    }

    #[tokio::test]
    async fn native_control_uses_matching_read_only_requests_and_rejects_errors() {
        let (client, server) = tokio::io::duplex(4096);
        let (read, mut writer) = tokio::io::split(client);
        let mut reader = BufReader::new(read);
        let task = tokio::spawn(async move {
            let (read, mut writer) = tokio::io::split(server);
            let mut reader = BufReader::new(read);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["type"], "control_request");
            assert_eq!(
                request["request"],
                json!({"subtype":"get_usage","skip_behaviors":true})
            );
            for frame in [
                json!({"type":"control_response","response":{"subtype":"success","request_id":"old","response":{"private":"discard"}}}),
                json!({"type":"control_response","response":{"subtype":"success","request_id":"usage","response":{"rate_limits_available":false}}}),
            ] {
                writer
                    .write_all(format!("{frame}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let result = control(
            &mut reader,
            &mut writer,
            "usage",
            json!({"subtype":"get_usage","skip_behaviors":true}),
        )
        .await
        .unwrap();
        assert_eq!(result, json!({"rate_limits_available":false}));
        task.await.unwrap();
        let mut reader = BufReader::new(
            &b"{\"type\":\"control_response\",\"response\":{\"request_id\":\"usage\",\"subtype\":\"error\",\"error\":\"private-error\"}}\n"[..],
        );
        let failure = control(&mut reader, &mut tokio::io::sink(), "usage", json!({}))
            .await
            .unwrap_err();
        assert!(!failure.to_string().contains("private-error"));
    }

    #[tokio::test]
    async fn cached_usage_stays_bound_to_instance_executable_and_freshness() {
        let directory = tempfile::tempdir().unwrap();
        let claude = Claude::new(directory.path()).unwrap();
        let config = WslConfig::default();
        let mut response = json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
            "usage":{"source":"claude-native-usage","observedAtMs":now_ms(),
                "fiveHour":{"usedPercentage":24,"resetsAt":null},"sevenDay":{"usedPercentage":0,"resetsAt":null}}});
        response["cacheStatus"] = json!({"state":"fresh","observedAtMs":response["usage"]["observedAtMs"],"refreshing":false,"error":null});
        claude.subscription_usage_cache.lock().await.insert(
            config.instance_id(),
            CachedUsage {
                config: config.clone(),
                checked: Instant::now(),
                retained: Some(response.clone()),
            },
        );
        assert_eq!(
            claude
                .subscription_usage(config.clone(), false, false)
                .await
                .unwrap(),
            response
        );
        for other in [
            WslConfig {
                user: "another-user".into(),
                ..config.clone()
            },
            WslConfig {
                distribution: "another-instance".into(),
                ..config.clone()
            },
            WslConfig {
                executable: "/other/claude".into(),
                ..config.clone()
            },
        ] {
            assert!(
                claude
                    .subscription_usage(other, false, false)
                    .await
                    .unwrap()["usage"]
                    .is_null()
            );
        }
        // 旧日期不清空最后一对真实窗口；界面按原采集时间显示“上次记录”。
        claude
            .subscription_usage_cache
            .lock()
            .await
            .get_mut(&config.instance_id())
            .unwrap()
            .retained
            .as_mut()
            .unwrap()["usage"]["observedAtMs"] = json!(now_ms() - USAGE_RETENTION_MS);
        assert_eq!(claude.subscription_usage(config,false,false).await.unwrap()["usage"]["fiveHour"]["usedPercentage"],24);
    }

    #[test]
    fn usage_cache_refreshes_after_a_minute_and_keeps_retained_result_for_display() {
        let config = WslConfig::default();
        let response = |observed: u64| {
            json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
                "usage":{"source":"claude-native-usage","observedAtMs":observed,
                    "fiveHour":{"usedPercentage":24,"resetsAt":null},"sevenDay":{"usedPercentage":0,"resetsAt":null}}})
        };
        let empty =
            json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),"usage":null});
        let entry = |age: Duration, retained: Option<Value>| CachedUsage {
            config: config.clone(),
            checked: Instant::now() - age,
            retained,
        };
        let stale = USAGE_REFRESH + Duration::from_secs(1);
        let fresh = response(now_ms());
        let recent = entry(Duration::ZERO, Some(fresh.clone()));
        assert_eq!(
            cached_usage(Some(&recent), &config, true),
            (Some(fresh), false),
            "一分钟内直接复用，不启动 CLI"
        );
        let older = response(now_ms() - 30 * 60 * 1000);
        let expired = entry(stale, Some(older.clone()));
        let mut refreshing = older.clone();
        refreshing["refreshing"] = json!(true);
        assert_eq!(
            cached_usage(Some(&expired), &config, true),
            (Some(refreshing), true),
            "超过一分钟先返回保留结果供立即显示，并在后台刷新"
        );
        assert_eq!(
            cached_usage(Some(&expired), &config, false),
            (Some(older.clone()), false),
            "只读设备只看保留结果，不触发刷新"
        );
        assert_eq!(
            cached_usage(
                Some(&entry(Duration::ZERO, Some(older.clone()))),
                &config,
                true
            ),
            (Some(older), false),
            "刷新失败后的退避期内保留原结果和原采集时间"
        );
        assert_eq!(
            cached_usage(Some(&entry(Duration::ZERO, None)), &config, true),
            (Some(empty.clone()), false),
            "失败退避期内不重复启动 CLI"
        );
        assert_eq!(
            cached_usage(Some(&entry(stale, None)), &config, true),
            (None, false),
            "没有可显示结果时等待本次读取"
        );
        let outdated = entry(stale, Some(response(now_ms() - USAGE_RETENTION_MS)));
        let (saved,refresh)=cached_usage(Some(&outdated),&config,true);
        assert!(refresh && saved.unwrap()["usage"]["sevenDay"].is_object(),"长期保留不推迟正常刷新");
        assert_eq!(cached_usage(Some(&outdated),&config,false),(outdated.retained.clone(),false));
        let other = WslConfig {
            user: "another-user".into(),
            ..config.clone()
        };
        assert_eq!(
            cached_usage(Some(&recent), &other, true),
            (None, false),
            "其他实例或用户不能复用"
        );
        assert_eq!(cached_usage(None, &config, false), (Some(empty), false));
    }

    // 价格表精简、磁盘缓存与失败退避的用例随实现移到 public_prices.rs。

    #[tokio::test]
    async fn local_details_reuse_cache_without_scanning_and_stay_bound_to_instance_and_window() {
        let directory = tempfile::tempdir().unwrap();
        let claude = Claude::new(directory.path()).unwrap();
        let config = WslConfig::default();
        let mut response = json!({"ok":true,"backend":"claude","instanceId":config.instance_id(),
            "usage":{"source":"claude-native-usage","observedAtMs":now_ms(),
                "fiveHour":{"usedPercentage":24,"resetsAt":now_ms()+9000000}}});
        response["cacheStatus"] = json!({"state":"fresh","observedAtMs":response["usage"]["observedAtMs"],"refreshing":false,"error":null});
        claude.subscription_usage_cache.lock().await.insert(
            config.instance_id(),
            CachedUsage {
                config: config.clone(),
                checked: Instant::now(),
                retained: Some(response.clone()),
            },
        );
        assert_eq!(
            claude
                .subscription_usage(config.clone(), false, false)
                .await
                .unwrap(),
            response,
            "没有详情缓存时普通读取不能启动扫描"
        );
        let metrics = json!({"fiveHour":{"source":"claude-wsl-local-journal","usedTokens":110,"usedCostUsd":null}});
        claude.local_usage_cache.lock().await.insert(
            config.instance_id(),
            CachedLocalUsage {
                config: config.clone(),
                checked: Instant::now(),
                windows: local_windows(&response["usage"]),
                retained: Some((now_ms(), metrics.clone())),
            },
        );
        let cached = claude
            .subscription_usage(config.clone(), false, false)
            .await
            .unwrap();
        assert_eq!(cached["usage"]["fiveHour"]["metrics"], metrics["fiveHour"]);
        let detailed = claude
            .subscription_usage(config.clone(), false, true)
            .await
            .unwrap();
        assert_eq!(
            detailed["usage"]["fiveHour"]["metrics"],
            metrics["fiveHour"]
        );
        assert_eq!(cached, detailed, "普通读取可直接复用展开时的同一份详情");
        let mut changed = response["usage"].clone();
        changed["fiveHour"]["resetsAt"] = json!(now_ms() + 18000000);
        assert!(claude.local_usage(&config, &changed, false).await.is_null());
        let other = WslConfig {
            user: "other-user".into(),
            ..config.clone()
        };
        assert!(
            claude
                .local_usage(&other, &response["usage"], false)
                .await
                .is_null()
        );
        assert!(
            !crate::public_prices::requested(directory.path()),
            "普通额度读取不下载价格、不扫描日志"
        );
        claude
            .local_usage_cache
            .lock()
            .await
            .get_mut(&config.instance_id())
            .unwrap()
            .retained = Some((now_ms() - USAGE_RETENTION_MS, metrics.clone()));
        assert!(
            claude
                .subscription_usage(config.clone(), false, false)
                .await
                .unwrap()["usage"]["fiveHour"]["metrics"]
                .is_null(),
            "普通读取不返回已过期的详情缓存"
        );
    }

    #[tokio::test]
    async fn local_details_negative_cache_keeps_retry_backoff_without_loading_prices() {
        let directory = tempfile::tempdir().unwrap();
        let claude = Claude::new(directory.path()).unwrap();
        let config = WslConfig::default();
        let usage = json!({"fiveHour":{"usedPercentage":24,"resetsAt":now_ms()+9000000}});
        claude.local_usage_cache.lock().await.insert(
            config.instance_id(),
            CachedLocalUsage {
                config: config.clone(),
                checked: Instant::now(),
                windows: local_windows(&usage),
                retained: None,
            },
        );
        assert!(
            claude.local_usage(&config, &usage, true).await.is_null(),
            "已缓存的失败与从未读取必须区分，一分钟内不反复扫描"
        );
        assert!(!crate::public_prices::requested(directory.path()));
        assert!(
            claude.cached_local_usage(&config, &usage).await.is_none(),
            "失败不产生可随普通读取附带的详情"
        );
        let metrics = json!({"fiveHour":{"source":"claude-wsl-local-journal","usedTokens":110}});
        claude
            .local_usage_cache
            .lock()
            .await
            .get_mut(&config.instance_id())
            .unwrap()
            .retained = Some((now_ms() - 600_000, metrics.clone()));
        assert_eq!(
            claude.local_usage(&config, &usage, true).await,
            metrics,
            "失败退避期间仍返回同窗口保留的统计，且不重新扫描"
        );
        assert!(!crate::public_prices::requested(directory.path()));
        let changed = WslConfig {
            executable: "/other/claude".into(),
            ..config
        };
        assert!(claude.cached_local_usage(&changed, &usage).await.is_none());
    }

    #[tokio::test]
    async fn claude_account_profile_persists_multi_account_and_api_switch_across_restarts() {
        let directory = tempfile::tempdir().unwrap();
        let config = WslConfig::default();
        let binding = crate::quota_snapshot::binding("claude", &config);

        // 1. 正式表 account_profiles 与 quota_observations 持久保存，超过 72 小时重启后直接恢复邮箱、版本与冷启动额度。
        let first = Claude::new(directory.path()).unwrap();
        let account = json!({"email":"sarah@example.test","organizationUuid":"org-1"});
        let scope = first.bind_quota_account(&config, &account, None);
        let old_at = now_ms() - 8 * 24 * 60 * 60 * 1000;
        first
            .save_account_profile(
                &config,
                Some(&scope),
                Some("sarah@example.test".to_owned()),
                Some("pro".to_owned()),
                false,
            )
            .await;
        // 将观测时间回拨到 8 天前，验证超过 72 小时也不自动清空。
        let mut stored_old =
            crate::account_profile::read_active_account(directory.path(), &config.instance_id())
                .unwrap()
                .unwrap();
        stored_old.observed_at = old_at;
        stored_old.rpc_verified_at = old_at;
        crate::account_profile::upsert_active_account(directory.path(), stored_old).unwrap();
        first.quota_snapshots.publish(
            &binding,
            &scope,
            &json!({
                "source": "claude-native-usage",
                "observedAtMs": old_at,
                "accountEmail": "sarah@example.test",
                "subscriptionType": "pro",
                "fiveHour": {"usedPercentage": 32.0, "resetsAt": null},
                "sevenDay": {"usedPercentage": 15.0, "resetsAt": null}
            }),
            false,
        );
        drop(first);

        let reopened = Claude::new(directory.path()).unwrap();
        assert_eq!(
            reopened.cached_account_profile(&config).await,
            (Some("sarah@example.test".to_owned()), Some("Pro".to_owned())),
            "重启后未开会话也应从持久化记录立即回显账号与版本（超过 72 小时也不清空）"
        );
        let db_record =
            crate::account_profile::read_active_account(directory.path(), &config.instance_id())
                .unwrap()
                .expect("迁移后应统一写入 harness.db 的正式表 account_profiles");
        assert_eq!(db_record.backend, "claude");
        assert_eq!(db_record.email.as_deref(), Some("sarah@example.test"));
        assert_eq!(db_record.subscription_type.as_deref(), Some("pro"));
        assert!(
            !directory
                .path()
                .join(format!("claude-account-{}.json", crate::hash(&config.instance_id())))
                .exists(),
            "统一存入 SQLite 后不得再写入散落 claude-account-*.json 文件"
        );
        assert_eq!(
            reopened.account_profile_for_settings(&config, false).await,
            (Some("sarah@example.test".to_owned()), Some("Pro".to_owned()))
        );
        let cold_usage = reopened
            .subscription_usage(config.clone(), false, false)
            .await
            .unwrap();
        assert_eq!(cold_usage["usage"]["accountEmail"], "sarah@example.test");
        assert_eq!(cold_usage["usage"]["subscriptionType"], "pro");
        assert_eq!(cold_usage["usage"]["fiveHour"]["usedPercentage"], 32.0);

        // 2. 会话/目录 initialize 触发更新：同账号保留已有版本；换号后保留旧账号档案为 inactive 且不把旧版本串给新账号；
        //    切回原账号时自动恢复原账号留存的版本标签。
        reopened
            .observe_native_account_init(&config, &json!({"account": account}))
            .await;
        assert_eq!(
            reopened.cached_account_profile(&config).await,
            (Some("sarah@example.test".to_owned()), Some("Pro".to_owned())),
            "同账号 initialize 更新不应误清已有版本标签"
        );
        let switched_account = json!({"email":"other@example.test","organizationUuid":"org-2"});
        reopened
            .observe_native_account_init(&config, &json!({"account": switched_account}))
            .await;
        assert_eq!(
            reopened.cached_account_profile(&config).await,
            (Some("other@example.test".to_owned()), None),
            "换号后新账号不得继承上一账号的旧版本标签"
        );
        let all_accounts =
            crate::account_profile::list_account_profiles(directory.path(), &config.instance_id())
                .unwrap();
        assert_eq!(all_accounts.len(), 2, "同实例多账号档案应共存而不互相覆盖");
        assert!(all_accounts.iter().any(|a| {
            a.email.as_deref() == Some("sarah@example.test")
                && a.status == "inactive"
                && a.subscription_type.as_deref() == Some("pro")
        }));
        // 切回原账号 sarah：自动恢复其历史保留的版本标签 Pro 与历史额度。
        reopened
            .observe_native_account_init(&config, &json!({"account": account}))
            .await;
        assert_eq!(
            reopened.cached_account_profile(&config).await,
            (Some("sarah@example.test".to_owned()), Some("Pro".to_owned())),
            "切回已存档账号应自动恢复其保留的版本标签"
        );

        // 3. 切换至 API 模式（deactivate_for_api_mode）：API 模式下不回显旧账号，但 SQLite 保留账号档案与历史额度；
        //    切回账号模式进入设置页时自动重新激活并秒级恢复原账号。
        reopened
            .deactivate_for_api_mode(&config.instance_id(), Some(&config))
            .await;
        assert_eq!(reopened.cached_account_profile(&config).await, (None, None));
        assert!(
            crate::account_profile::read_active_account(directory.path(), &config.instance_id())
                .unwrap()
                .is_none()
        );
        assert!(
            reopened
                .quota_snapshots
                .persisted_record_for_scope(&binding, &scope)
                .is_some(),
            "切去 API 模式应保留原账号历史完整额度快照供切回时恢复"
        );
        assert_eq!(
            reopened.account_profile_for_settings(&config, false).await,
            (Some("sarah@example.test".to_owned()), Some("Pro".to_owned())),
            "从 API 模式切回账号模式时应自动重新激活并恢复原账号与版本"
        );

        // 4. 显式退出当前活跃账号：仅当前账号清空并标 signed_out，同实例其他历史账号档案仍保留。
        reopened
            .save_account_profile(&config, None, None, None, true)
            .await;
        drop(reopened);
        let after_logout = Claude::new(directory.path()).unwrap();
        assert_eq!(after_logout.cached_account_profile(&config).await, (None, None));
        let remaining =
            crate::account_profile::list_account_profiles(directory.path(), &config.instance_id())
                .unwrap();
        assert!(remaining.iter().any(|a| a.status == "signed_out" && a.email.is_none()));
        assert!(remaining.iter().any(|a| {
            a.email.as_deref() == Some("other@example.test") && a.status == "inactive"
        }));
    }
}
