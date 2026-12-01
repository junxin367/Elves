//! Antigravity 5h/7d 官方额度监控与本地转录窗口消耗统计。
//!
//! 边界说明（见 AGENTS.md）：
//! - 5h/7d 剩余额度比例与重置时间通过目标实例的后台官方 AGY TUI /usage 与 statusLine JSON 获取；
//! - 同一实例和账号复用独立 TUI，当前可见页面自动按 60 秒刷新，不再要求手动点击，不回退到 -p；
//! - 账号邮箱与额度由同一 TUI 的官方 statusLine 更新所属实例缓存；
//! - 订阅等级优先采纳 statusLine 的 plan_tier；实机 CLI（如 agy 1.5.20）未在 statusLine 返回该字段且同账号尚无有效等级缓存时，通过所属实例隔离的官方 `agy acp` 只读登录确认与 `authenticate` 补齐 `_meta.antigravity.tier`，同时复用会话与模型探测返回的官方等级；
//! - 窗口已消耗 Token 与公开价格金额估算仅在用户显式展开弹层（`includeLocal: true`）时只读扫描目标实例本地 `transcript[_full].jsonl`。

use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::acp::EnvConfig;
use super::{Antigravity, local_store, now_ms, quota_identity::Identity};

const USAGE_REFRESH: Duration = crate::cache::QUOTA_REFRESH;
const USAGE_RETENTION_MS: u64 = crate::cache::QUOTA_PROFILE_MAX_AGE_MS;
const TIER_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const TIER_PROBE_RETRY: Duration = Duration::from_secs(600);
const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
const TIMEZONE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_TIMEZONE_PROBE_BYTES: usize = 16 * 1024;
const TIMEZONE_PROBE: &str = r#"printf '__CODEX_ELVES_TZ__%s\n' "${TZ-}"; printf '__CODEX_ELVES_DATE__%s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z %z' 2>/dev/null || true)"; printf '__CODEX_ELVES_LOCALTIME__%s\n' "$(readlink -f /etc/localtime 2>/dev/null || true)""#;

pub(super) struct CachedQuotaUsage {
    pub(super) config: EnvConfig,
    scope: String,
    pub(super) checked: Instant,
    pub(super) retained: Option<Value>,
    failure: Value,
    tier_probe: Option<(String, Instant)>,
}

pub(super) struct CachedLocalQuotaMetrics {
    pub(super) config: EnvConfig,
    scope: String,
    pub(super) checked: Instant,
    pub(super) windows: Value,
    pub(super) retained: Option<(u64, Value)>,
}

#[derive(Clone, Debug)]
struct ActiveWindowSpec {
    group_id: String,
    window_key: String,
    start_ms: u64,
    end_ms: u64,
}

impl Antigravity {
    pub(crate) async fn session_subscription_usage_for(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
        bootstrap_group: Option<&str>,
    ) -> anyhow::Result<Value> {
        let parent = super::subagents::parse_id(id).map(|(parent, _)| parent);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        self.subscription_usage_for(
            c.config,
            allow_probe,
            include_local,
            manual_refresh,
            bootstrap_group,
        )
        .await
    }

    #[cfg(test)]
    pub(crate) async fn subscription_usage(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
    ) -> anyhow::Result<Value> {
        self.subscription_usage_for(config, allow_probe, include_local, manual_refresh, None)
            .await
    }
    pub(crate) async fn subscription_usage_for(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
        include_local: bool,
        _manual_refresh: bool,
        _bootstrap_group: Option<&str>,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        let initial = self.quota_identity(&config).await;
        let request_scope = initial.scope.clone();
        let binding = crate::quota_snapshot::binding("antigravity", &config);
        // 用户要求去掉 AGY 手动查询限制：已授权页面可自动采集；同实例锁和 60 秒缓存合并多端请求。
        let owner = if allow_probe && self.is_accepting() {
            let (service, cfg, request_owner) = (self.clone(), config.clone(), initial.clone());
            tokio::spawn(
                async move { service.read_quota_account_usage(&cfg, &request_owner).await },
            )
            .await?;
            self.quota_identities
                .lock()
                .await
                .get(&config.instance_id())
                .cloned()
                .unwrap_or(initial)
        } else {
            initial
        };
        let scope = &owner.scope;
        let mut usage = self.quota_snapshots.get(&binding, scope);
        if usage.is_object() {
            let metrics = if include_local {
                self.local_quota_usage(&config, &owner, &usage, allow_probe)
                    .await
            } else {
                self.cached_local_quota_usage(&config, &owner, &usage)
                    .await
                    .unwrap_or(Value::Null)
            };
            attach_group_metrics(&mut usage, &metrics);
            if metrics.is_object() {
                usage = self.quota_snapshots.publish(&binding, scope, &usage, true);
            }
        }
        let current = if usage.is_object() {
            self.quota_identity(&config).await
        } else {
            owner.clone()
        };
        if scope != &current.scope {
            usage = Value::Null;
        }
        let profile = json!({"accountEmail":current.email,"subscriptionType":current.tier()});
        if usage.is_object() {
            usage["accountEmail"] = profile["accountEmail"].clone();
            usage["subscriptionType"] = profile["subscriptionType"].clone();
        }
        let failure = self.quota_usage_cache.lock().await.get(&config.instance_id())
            .filter(|entry| entry.config == config && entry.scope == current.scope)
            .map(|entry| entry.failure.clone()).unwrap_or(Value::Null);
        let storage_error = self.quota_snapshots.error(&binding);
        let failure = if failure.is_null() { &storage_error } else { &failure };
        let cache_status = crate::cache::usage_status(&usage, failure, false);
        Ok(
            json!({"ok":true,"backend":"antigravity","instanceId":config.instance_id(),
            "accountScope":current.scope,"profile":profile,"usage":usage,"cacheStatus":cache_status,
            "bootstrapChanged":current.scope!=request_scope && !current.signed_out && usage.is_null()}),
        )
    }

    /// 会话实例设置页入口：立即返回多端统一的持久化账号邮箱与订阅等级；
    /// 当允许探测且数据为空（缺邮箱或版本）或距上次核对已超 24 小时定期复核周期时，
    /// 后台触发所属实例的官方通道补齐/复核（缺邮箱或邮箱超期走 TUI+ACP，仅缺版本或版本超期走轻量 ACP），
    /// 更新后由 `update_quota_identity` 广播刷新事件原地更新设置页，不阻塞当前页面渲染。
    pub async fn account_profile_for_settings(
        self: &Arc<Self>,
        config: &EnvConfig,
        allow_probe: bool,
    ) -> (Option<String>, Option<String>) {
        let identity = self.quota_identity(config).await;
        let profile = super::quota_identity::format_account_profile(&identity);
        if !allow_probe || !self.is_accepting() || config.validate().is_err() {
            return profile;
        }
        let instance = config.instance_id();
        let should_probe_full = if identity.signed_out {
            // 桌面端显示存在登录账号且不在 10 分钟退避期时，打开设置页触发一次复核以支持终端重登后自愈。
            identity.has_desktop_login()
                && !self
                    .quota_usage_cache
                    .lock()
                    .await
                    .get(&instance)
                    .is_some_and(|c| c.config == *config && c.checked.elapsed() < TIER_PROBE_RETRY)
        } else {
            identity.needs_email_revalidate()
        };
        if should_probe_full {
            let recent = self
                .quota_usage_cache
                .lock()
                .await
                .get(&instance)
                .is_some_and(|c| {
                    c.config == *config
                        && c.scope == identity.scope
                        && c.checked.elapsed() < USAGE_REFRESH
                });
            if !recent {
                let lock = self.lock(&format!("quota-usage:{instance}")).await;
                if lock.try_lock().is_ok() {
                    let (service, cfg, owner) = (Arc::clone(self), config.clone(), identity);
                    tokio::spawn(async move {
                        let _ = service.read_quota_account_usage(&cfg, &owner).await;
                    });
                }
            }
        } else if identity.needs_tier_revalidate() {
            self.spawn_tier_revalidate(config, &identity.scope, identity.email.clone(), true)
                .await;
        }
        profile
    }

    async fn spawn_tier_revalidate(
        self: &Arc<Self>,
        config: &EnvConfig,
        expected_scope: &str,
        expected_email: Option<String>,
        record_cooldown: bool,
    ) {
        let instance = config.instance_id();
        if record_cooldown {
            let in_cooldown = self
                .quota_usage_cache
                .lock()
                .await
                .get(&instance)
                .filter(|entry| entry.config == *config)
                .and_then(|entry| entry.tier_probe.as_ref())
                .is_some_and(|(probed_scope, at)| {
                    probed_scope == expected_scope && at.elapsed() < TIER_PROBE_RETRY
                });
            if in_cooldown {
                return;
            }
        }
        let lock = self.lock(&format!("quota-tier:{instance}")).await;
        if lock.try_lock().is_err() {
            return;
        }
        let (service, cfg, scope) = (
            Arc::clone(self),
            config.clone(),
            expected_scope.to_owned(),
        );
        tokio::spawn(async move {
            let lock = service.lock(&format!("quota-tier:{instance}")).await;
            let _guard = lock.lock().await;
            if record_cooldown {
                let now = Instant::now();
                let mut cache = service.quota_usage_cache.lock().await;
                if let Some(entry) = cache.get_mut(&instance).filter(|e| e.config == cfg) {
                    if entry
                        .tier_probe
                        .as_ref()
                        .is_some_and(|(s, at)| s == &scope && at.elapsed() < TIER_PROBE_RETRY)
                    {
                        return;
                    }
                    entry.tier_probe = Some((scope.clone(), now));
                } else {
                    cache.insert(
                        instance.clone(),
                        CachedQuotaUsage {
                            config: cfg.clone(),
                            scope: scope.clone(),
                            checked: now.checked_sub(USAGE_REFRESH).unwrap_or(now),
                            retained: None,
                            failure: Value::Null,
                            tier_probe: Some((scope.clone(), now)),
                        },
                    );
                }
            }
            match probe_quota_tier_acp(&cfg).await {
                Ok((acp_email, Some(acp_tier))) => {
                    if acp_email
                        .as_ref()
                        .is_none_or(|who| Some(who) == expected_email.as_ref())
                    {
                        let _ = service
                            .update_quota_identity(
                                &cfg,
                                Some((&scope, acp_email, Some(acp_tier.as_str()), false)),
                            )
                            .await;
                    }
                }
                Ok((_, None)) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.quota_tier_probe_empty",
                        json!({ "instanceId": instance }),
                    );
                }
                Err(err) => {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.quota_tier_probe_failed",
                        json!({ "instanceId": instance, "error": format!("{err:#}") }),
                    );
                }
            }
        });
    }

    async fn read_quota_account_usage(
        self: &Arc<Self>,
        config: &EnvConfig,
        owner: &Identity,
    ) -> Value {
        let instance = config.instance_id();
        let lock = self.lock(&format!("quota-usage:{instance}")).await;
        let _guard = lock.lock().await;
        let scope = &owner.scope;
        if self
            .quota_identities
            .lock()
            .await
            .get(&instance)
            .is_none_or(|identity| identity.scope != *scope)
        {
            return Value::Null;
        }
        let (fresh, previous) = cached_quota_usage(
            self.quota_usage_cache.lock().await.get(&instance),
            config,
            scope,
        );
        if fresh {
            crate::cache::hit(crate::cache::Kind::AntigravityQuota);
            return previous;
        }
        let mut expected = scope.clone();
        let mut retain_on_error = true;
        let mut failure = Value::Null;
        let mut tier_probe = self
            .quota_usage_cache
            .lock()
            .await
            .get(&instance)
            .filter(|entry| entry.config == *config)
            .and_then(|entry| entry.tier_probe.clone());
        crate::cache::load(crate::cache::Kind::AntigravityQuota);
        let usage = match self.quota_tui.read(config, scope).await {
            Ok(raw) => {
                // 查询期间账号已切换时丢弃旧 TUI 回调，不将它绑定到新账号。
                if self.quota_identity(config).await.scope != *scope {
                    return Value::Null;
                }
                let email = raw["email"].as_str().and_then(super::quota_identity::email);
                let tier = sanitize_subscription_type(raw["plan_tier"].as_str());
                let renewed = self.update_quota_identity(
                    config, Some((scope, email.clone(), tier.as_deref(), false)),
                ).await;
                if renewed.signed_out || renewed.email != email {
                    return Value::Null;
                }
                expected = renewed.scope.clone();
                // 用户明确要求通过两个官方通道分别补齐账号和版本：
                // - 首次缺等级时同步补齐一次，确保首次弹窗即展示完整等级；
                // - 已有等级但距上次自然更新超过 24 小时定期复核周期时，先继续返回已有等级不阻塞展示，并在后台静默复核更新。
                if renewed.tier().is_none() {
                    let in_cooldown = tier_probe.as_ref().is_some_and(|(probed_scope, at)| {
                        probed_scope == &expected && at.elapsed() < TIER_PROBE_RETRY
                    });
                    if !in_cooldown {
                        tier_probe = Some((expected.clone(), Instant::now()));
                        match probe_quota_tier_acp(config).await {
                            Ok((acp_email, Some(acp_tier))) => {
                                if acp_email
                                    .as_ref()
                                    .is_none_or(|who| Some(who) == renewed.email.as_ref())
                                {
                                    let _ = self
                                        .update_quota_identity(
                                            config,
                                            Some((&expected, acp_email, Some(acp_tier.as_str()), false)),
                                        )
                                        .await;
                                }
                            }
                            Ok((_, None)) => {
                                let _ = crate::diagnostic_log::append_diagnostic_log(
                                    "antigravity.quota_tier_probe_empty",
                                    json!({ "instanceId": instance }),
                                );
                            }
                            Err(err) => {
                                let _ = crate::diagnostic_log::append_diagnostic_log(
                                    "antigravity.quota_tier_probe_failed",
                                    json!({ "instanceId": instance, "error": format!("{err:#}") }),
                                );
                            }
                        }
                    }
                } else if renewed.needs_tier_revalidate() {
                    let in_cooldown = tier_probe.as_ref().is_some_and(|(probed_scope, at)| {
                        probed_scope == &expected && at.elapsed() < TIER_PROBE_RETRY
                    });
                    if !in_cooldown {
                        tier_probe = Some((expected.clone(), Instant::now()));
                        self.spawn_tier_revalidate(config, &expected, renewed.email.clone(), false)
                            .await;
                    }
                }
                let mut normalized = normalize_tui_usage(&raw, now_ms(), config.is_local());
                if normalized.is_object()
                    && !config.is_local()
                    && let Some(tz) = native_wsl_time_zone(config).await
                {
                    normalized["timeZone"] = json!(tz);
                }
                normalized
            }
            Err(e) => {
                crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                failure = crate::cache::failure("query_failed", format!("{e:#}"));
                if e.downcast_ref::<super::ApiError>()
                    .is_some_and(|e| e.code == 401)
                {
                    let out = self
                        .update_quota_identity(config, Some((scope, None, None, true)))
                        .await;
                    if !out.signed_out {
                        return Value::Null;
                    }
                    expected = out.scope;
                    retain_on_error = false;
                    failure["kind"] = json!("unauthenticated");
                }
                Value::Null
            }
        };
        if self.quota_identity(config).await.scope != expected {
            return Value::Null;
        }
        if failure.is_null() && !crate::quota_snapshot::complete(&usage) {
            failure = crate::cache::failure("incomplete", "所属 Antigravity CLI 没有返回完整的分组额度，已保留上次记录");
        }
        self.quota_snapshots.publish(
            &crate::quota_snapshot::binding("antigravity", config),
            &expected,
            &usage,
            false,
        );
        // 失败也从本次尝试起退避 60 秒；只保留同账号上次成功的数据，不重写原采集时间。
        let retained = if usage.is_object() || !retain_on_error || expected != *scope {
            usage
        } else {
            previous
        };
        self.quota_usage_cache.lock().await.insert(
            instance,
            CachedQuotaUsage {
                config: config.clone(),
                checked: Instant::now(),
                scope: expected,
                retained: retained.is_object().then(|| retained.clone()),
                failure,
                tier_probe,
            },
        );
        retained
    }

    async fn local_quota_usage(
        &self,
        config: &EnvConfig,
        owner: &Identity,
        usage: &Value,
        allow_probe: bool,
    ) -> Value {
        let instance = config.instance_id();
        let scope = &owner.scope;
        // AGY 转录未逐调用标注账号；跨越已知换号/退出时间的窗口不拿旧账号消耗推算新账号额度。
        let specs: Vec<_> = local_windows(usage, owner.changed_at)
            .into_iter()
            .filter(|s| {
                usage["groups"]
                    .as_array()
                    .and_then(|gs| gs.iter().find(|g| g["id"] == s.group_id))
                    .is_some_and(|g| !crate::quota_snapshot::historical(g, now_ms()))
            })
            .collect();
        let windows_sig = serialize_window_specs(&specs);
        if specs.is_empty() {
            return Value::Null;
        }
        let lock = self.lock(&format!("quota-local:{instance}")).await;
        let _guard = lock.lock().await;
        let recent = self
            .local_quota_cache
            .lock()
            .await
            .get(&instance)
            .is_some_and(|cached| {
                cached.config == *config
                    && &cached.scope == scope
                    && cached.windows == windows_sig
                    && cached.checked.elapsed() < USAGE_REFRESH
            });
        if recent || !allow_probe {
            return self
                .cached_local_quota_usage(config, owner, usage)
                .await
                .unwrap_or(Value::Null);
        }
        let Some(gemini_root) = self.quota_gemini_root(config).await else {
            return Value::Null;
        };
        // 公开价格表由 public_prices.rs 统一下载与缓存，与 Claude 额度详情、会话费用共用同一份。
        let prices = crate::public_prices::load(&self.directory).await;
        let now = now_ms();
        let metrics = tokio::task::spawn_blocking(move || {
            scan_local_transcript_windows(&gemini_root, &specs, &prices, now)
        })
        .await
        .unwrap_or(Value::Null);
        let succeeded = metrics.as_object().is_some_and(|map| !map.is_empty());
        let mut cache = self.local_quota_cache.lock().await;
        let retained = if succeeded {
            Some((now_ms(), metrics.clone()))
        } else {
            cache
                .get(&instance)
                .filter(|c| c.config == *config && &c.scope == scope && c.windows == windows_sig)
                .and_then(|c| c.retained.clone())
        };
        cache.insert(
            instance,
            CachedLocalQuotaMetrics {
                config: config.clone(),
                scope: scope.to_owned(),
                checked: Instant::now(),
                windows: windows_sig,
                retained: retained.clone(),
            },
        );
        if succeeded {
            metrics
        } else {
            retained.map_or(Value::Null, |(_, m)| m)
        }
    }

    async fn cached_local_quota_usage(
        &self,
        config: &EnvConfig,
        owner: &Identity,
        usage: &Value,
    ) -> Option<Value> {
        let specs = local_windows(usage, owner.changed_at);
        let windows_sig = serialize_window_specs(&specs);
        let cache = self.local_quota_cache.lock().await;
        let cached = cache.get(&config.instance_id())?;
        let (collected, metrics) = cached.retained.as_ref()?;
        (cached.config == *config
            && cached.scope == owner.scope
            && cached.windows == windows_sig
            && within_retention(Some(*collected)))
        .then(|| metrics.clone())
    }
}

/// 通过目标实例官方 `agy acp` 只读认证握手补齐订阅等级（`_meta.antigravity.tier`）。
/// 先经只读 `session/list` 确认已登录，避免未登录时阻塞交互式 OAuth，且不创建任何临时会话或轨迹文件。
async fn probe_quota_tier_acp(
    config: &EnvConfig,
) -> anyhow::Result<(Option<String>, Option<String>)> {
    config.validate()?;
    let home_cwd = if config.is_local() {
        directories::BaseDirs::new()
            .map(|d| d.home_dir().to_string_lossy().into_owned())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let (client, _channels) =
        super::acp::AcpClient::spawn(config, &home_cwd, "~", None, false, None).await?;
    let outcome = tokio::time::timeout(TIER_PROBE_TIMEOUT, async {
        let _init = client.initialize().await?;
        let _sessions = client.session_list().await?;
        let auth = client.authenticate("oauth-personal").await?;
        let tier = super::projection::extract_tier(&auth)
            .and_then(|value| sanitize_subscription_type(value["name"].as_str()));
        let email = client.login_email().await;
        Ok::<_, anyhow::Error>((email, tier))
    })
    .await;
    client.close().await;
    match outcome {
        Ok(res) => res,
        Err(_) => anyhow::bail!("Antigravity ACP 订阅等级探测超时"),
    }
}

/// 当 ACP `setup` 意外未返回模型列表时，通过官方 `agy models` 命令兜底解析可用模型。
pub(super) async fn probe_models_cli(config: &EnvConfig) -> Option<Value> {
    let mut cmd = build_isolated_cli_command(config).ok()?;
    cmd.arg("models");
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let text = tokio::time::timeout(Duration::from_secs(10), async {
        let mut out = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            stdout.take(64 * 1024).read_to_end(&mut out).await.ok()?;
        }
        child.wait().await.ok()?.success().then_some(out)
    })
    .await
    .ok()??;
    parse_agy_models_stdout(&String::from_utf8_lossy(&text))
}

pub(crate) fn parse_agy_models_stdout(stdout: &str) -> Option<Value> {
    let mut rows = Vec::new();
    let mut default_model = String::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("Available") {
            continue;
        }
        let is_default = trimmed.contains("(default)");
        let token = trimmed
            .trim_start_matches('*')
            .trim_start_matches('-')
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim();
        if token.is_empty()
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            continue;
        }
        if is_default || default_model.is_empty() {
            default_model = token.to_owned();
        }
        rows.push(json!({
            "id": token,
            "model": token,
            "displayName": token,
            "description": "",
            "isDefault": is_default,
            "supportedReasoningEfforts": [],
            "defaultReasoningEffort": "",
        }));
    }
    (!rows.is_empty()).then(|| {
        json!({
            "data": rows,
            "defaultModel": default_model,
            "defaultReasoningEffort": "",
            "catalogComplete": true,
        })
    })
}

fn build_isolated_cli_command(config: &EnvConfig) -> anyhow::Result<Command> {
    config.validate()?;
    // 用户要求模型等非交互查询全程无闪窗；额度 TUI 的无窗口入口独立维护于 quota_tui.rs。
    if config.is_local() {
        let mut cmd = crate::process::hidden_tokio_command(&config.executable);
        if let Some(base) = directories::BaseDirs::new() {
            let home = base.home_dir();
            if home.is_dir() {
                cmd.current_dir(home);
            }
        }
        Ok(cmd)
    } else {
        anyhow::ensure!(cfg!(windows), "WSL Antigravity 实例需要 Windows WSL2");
        let mut cmd = crate::process::hidden_tokio_command("wsl.exe");
        cmd.args([
            "--distribution",
            &config.distribution,
            "--user",
            &config.user,
            "--cd",
            "~",
            "--exec",
            "/bin/bash",
            "-lc",
            "exec \"$@\"",
            "--",
            &config.executable,
        ]);
        Ok(cmd)
    }
}

fn normalize_tui_usage(raw: &Value, observed_at: u64, host_local: bool) -> Value {
    let Some(quotas) = raw["quota"].as_object() else { return Value::Null; };
    let mut groups = std::collections::BTreeMap::<String, Vec<Value>>::new();
    for (id, bucket) in quotas {
        let Some((group, window)) = id.rsplit_once('-') else { continue; };
        if !matches!(window, "5h" | "weekly" | "7d") { continue; }
        let mut bucket = bucket.clone();
        if !bucket.is_object() { continue; }
        bucket["id"] = json!(id);
        bucket["window"] = json!(window);
        groups.entry(group.to_owned()).or_default().push(bucket);
    }
    let groups: Vec<_> = groups.into_iter().map(|(id, buckets)| {
        let name = match id.as_str() {
            "gemini" => "Gemini Models", "3p" => "Claude and GPT models", _ => &id,
        };
        json!({"name":name,"buckets":buckets})
    }).collect();
    normalize_cli_usage(&json!({"status":"SUCCESS","command":{"data":{"groups":groups}}}),
        observed_at, host_local)
}

pub(super) fn sanitize_subscription_type(raw: Option<&str>) -> Option<String> {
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

pub(crate) fn classify_group_id_and_label(name: &str) -> (String, String) {
    let lower = name.trim().to_ascii_lowercase();
    if lower.contains("gemini") {
        ("gemini".into(), "Gemini".into())
    } else if lower.contains("claude") || lower.contains("gpt") || lower.contains("3p") {
        ("thirdParty".into(), "Claude · GPT".into())
    } else {
        let slug: String = lower
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_owned();
        let id = if slug.is_empty() { "default".into() } else { slug };
        let label = name.trim().chars().take(24).collect::<String>();
        (id, if label.is_empty() { "默认".into() } else { label })
    }
}

pub(crate) fn classify_model_group(model: &str) -> &'static str {
    let lower = model.trim().to_ascii_lowercase();
    if lower.starts_with("claude-")
        || lower.starts_with("gpt-")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
    {
        "thirdParty"
    } else {
        "gemini"
    }
}

fn normalize_bucket(bucket: &Value) -> Option<(&'static str, Value)> {
    let window = bucket["window"].as_str().unwrap_or("");
    let id = bucket["id"].as_str().unwrap_or("");
    let field = if window == "5h" || id.ends_with("-5h") {
        "fiveHour"
    } else if matches!(window, "weekly" | "7d") || id.ends_with("-weekly") {
        "sevenDay"
    } else {
        return None;
    };
    let remaining = bucket["remaining_fraction"]
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))?;
    let used_percentage = ((1.0 - remaining) * 100.0).clamp(0.0, 100.0);
    // 官方 CLI 对尚未开始计时的满额窗口返回 `1970-01-01T00:00:00Z`（epoch 0）；
    // 必须归一化为 null，避免前端将 epoch 0 判定为已过期的旧窗口而丢弃。
    let reset = bucket["reset_time"]
        .as_str()
        .and_then(|s| {
            let dt = chrono::DateTime::parse_from_rfc3339(s).ok()?;
            (dt.timestamp_millis() > 0).then(|| json!(s))
        })
        .unwrap_or(Value::Null);
    Some((
        field,
        json!({
            "usedPercentage": used_percentage,
            "resetsAt": reset,
        }),
    ))
}

pub(crate) fn normalize_cli_usage(
    raw: &Value,
    observed_at: u64,
    host_local: bool,
) -> Value {
    if raw["status"] != "SUCCESS" {
        return Value::Null;
    }
    let Some(raw_groups) = raw["command"]["data"]["groups"].as_array() else {
        return Value::Null;
    };
    let mut groups = Vec::new();
    for group in raw_groups {
        let Some(name) = group["name"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        let (group_id, label) = classify_group_id_and_label(name);
        let mut entry = json!({
            "id": group_id,
            "label": label,
            "name": name,
            "description": group["description"].as_str().unwrap_or("").trim(),
        });
        let mut bucket_count = 0usize;
        for bucket in buckets {
            if let Some((field, normalized)) = normalize_bucket(bucket) {
                entry[field] = normalized;
                bucket_count += 1;
            }
        }
        if bucket_count > 0 {
            groups.push(entry);
        }
    }
    if groups.is_empty() {
        return Value::Null;
    }
    // 用户要求 AGY 额度弹窗分组按钮固定为左 Gemini、右 Claude · GPT（避免 BTreeMap 按字典序将 3p 排在 gemini 前）。
    groups.sort_by_key(|g| match g["id"].as_str() {
        Some("gemini") => 0u8,
        Some("thirdParty") => 1u8,
        _ => 2u8,
    });
    let primary = groups
        .iter()
        .find(|g| g["id"] == "gemini")
        .or_else(|| groups.first())
        .cloned()
        .unwrap();
    let mut result = json!({
        "source": "antigravity-native-usage",
        "observedAtMs": observed_at,
        "hostLocal": host_local,
        "groups": groups,
    });
    for field in ["fiveHour", "sevenDay"] {
        if primary[field].is_object() {
            result[field] = primary[field].clone();
        }
    }
    result
}

fn cached_quota_usage(
    cached: Option<&CachedQuotaUsage>,
    config: &EnvConfig,
    scope: &str,
) -> (bool, Value) {
    let cached = cached.filter(|c| c.config == *config && c.scope == scope);
    let recent = cached.is_some_and(|c| c.checked.elapsed() < USAGE_REFRESH);
    // 完整额度观测长期保留，不因超过 72 小时自动丢弃；60 秒刷新周期仍由 recent 控制。
    let retained = cached.and_then(|c| c.retained.as_ref());
    (recent, retained.cloned().unwrap_or(Value::Null))
}

fn within_retention(observed_at: Option<u64>) -> bool {
    let now = now_ms();
    observed_at.is_some_and(|at| {
        at > 0 && at <= now + 30_000 && now.saturating_sub(at) < USAGE_RETENTION_MS
    })
}

fn collect_active_windows(usage: &Value) -> Vec<ActiveWindowSpec> {
    let mut specs = Vec::new();
    for group in usage["groups"].as_array().into_iter().flatten() {
        let Some(group_id) = group["id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        for (key, duration_ms) in [
            ("fiveHour", 5 * 60 * 60 * 1000u64),
            ("sevenDay", 7 * 24 * 60 * 60 * 1000u64),
        ] {
            let Some(reset_str) = group[key]["resetsAt"].as_str() else {
                continue;
            };
            let Some(end_ms) = chrono::DateTime::parse_from_rfc3339(reset_str)
                .ok()
                .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                .filter(|&ms| ms > 0)
            else {
                continue;
            };
            specs.push(ActiveWindowSpec {
                group_id: group_id.to_owned(),
                window_key: key.to_owned(),
                start_ms: end_ms.saturating_sub(duration_ms),
                end_ms,
            });
        }
    }
    specs
}

fn local_windows(usage: &Value, changed_at: u64) -> Vec<ActiveWindowSpec> {
    collect_active_windows(usage)
        .into_iter()
        .filter(|w| w.start_ms >= changed_at)
        .collect()
}

fn serialize_window_specs(specs: &[ActiveWindowSpec]) -> Value {
    json!(
        specs
            .iter()
            .map(|s| json!([s.group_id, s.window_key, s.start_ms, s.end_ms]))
            .collect::<Vec<_>>()
    )
}

fn attach_group_metrics(usage: &mut Value, metrics: &Value) {
    if !metrics.is_object() {
        return;
    }
    if let Some(groups) = usage["groups"].as_array_mut() {
        for group in groups.iter_mut() {
            let Some(gid) = group["id"].as_str().map(str::to_owned) else {
                continue;
            };
            for key in ["fiveHour", "sevenDay"] {
                let composite = format!("{gid}:{key}");
                if group[key].is_object() && metrics[&composite].is_object() {
                    group[key]["metrics"] = metrics[&composite].clone();
                }
            }
        }
    }
    let primary_id = usage["groups"]
        .as_array()
        .and_then(|arr| {
            arr.iter()
                .find(|g| g["id"] == "gemini")
                .or_else(|| arr.first())
        })
        .and_then(|g| g["id"].as_str())
        .unwrap_or("gemini")
        .to_owned();
    for key in ["fiveHour", "sevenDay"] {
        let composite = format!("{primary_id}:{key}");
        if usage[key].is_object() && metrics[&composite].is_object() {
            usage[key]["metrics"] = metrics[&composite].clone();
        }
    }
}

fn scan_local_transcript_windows(
    gemini_root: &Path,
    specs: &[ActiveWindowSpec],
    prices: &Value,
    observed_at_ms: u64,
) -> Value {
    if !gemini_root.is_absolute() || specs.is_empty() {
        return Value::Null;
    }
    let earliest_start = specs.iter().map(|s| s.start_ms).min().unwrap_or(0);

    #[derive(Default)]
    struct Accumulator {
        tokens: u64,
        cost_usd: f64,
        missing_price: bool,
    }

    let mut acc: Vec<Accumulator> = specs.iter().map(|_| Accumulator::default()).collect();
    let mut seen_convs = HashSet::new();
    for product_dir in ["antigravity", "antigravity-cli", "antigravity-ide"] {
        let brain_dir = gemini_root.join(product_dir).join("brain");
        let Ok(entries) = std::fs::read_dir(&brain_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let conv_id = entry.file_name().to_string_lossy().into_owned();
            if !local_store::valid_native_id(&conv_id) || !seen_convs.insert(conv_id) {
                continue;
            }
            let Ok(dir_meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
                continue;
            }
            let logs_dir = entry.path().join(".system_generated").join("logs");
            let mut chosen = None;
            for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
                let candidate = logs_dir.join(filename);
                let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_TRANSCRIPT_BYTES {
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(0);
                // 文件最后修改时间早于最早活跃窗口起点时直接跳过，不读取正文。
                if mtime_ms > 0 && mtime_ms < earliest_start {
                    chosen = None;
                    break;
                }
                chosen = Some(candidate);
                break;
            }
            let Some(path) = chosen else {
                continue;
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            for line in text.lines() {
                if !line.contains("PLANNER_RESPONSE") {
                    continue;
                }
                let Ok(row) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if row["type"] != "PLANNER_RESPONSE" {
                    continue;
                }
                let Some(ts_ms) = row["created_at"]
                    .as_str()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                else {
                    continue;
                };
                if ts_ms < earliest_start || ts_ms > observed_at_ms.saturating_add(30_000) {
                    continue;
                }
                let uncached_in = row["input_tokens"].as_u64().unwrap_or(0);
                let cache_read = row["cache_read_tokens"].as_u64().unwrap_or(0);
                let out = row["output_tokens"].as_u64().unwrap_or(0);
                let step_tokens = uncached_in.saturating_add(cache_read).saturating_add(out);
                if step_tokens == 0 {
                    continue;
                }
                let model_raw = row["model"].as_str().unwrap_or("");
                let (base_model, _) = local_store::split_model_effort(model_raw.trim());
                let group_id = classify_model_group(&base_model);
                let step_cost = estimate_step_cost_usd(
                    prices,
                    &base_model,
                    uncached_in,
                    cache_read,
                    out,
                );
                for (idx, spec) in specs.iter().enumerate() {
                    if spec.group_id == group_id && ts_ms >= spec.start_ms && ts_ms <= spec.end_ms {
                        acc[idx].tokens = acc[idx].tokens.saturating_add(step_tokens);
                        match step_cost {
                            Some(cost) => acc[idx].cost_usd += cost,
                            None => acc[idx].missing_price = true,
                        }
                    }
                }
            }
        }
    }

    let mut out = serde_json::Map::new();
    for (idx, spec) in specs.iter().enumerate() {
        let item = &acc[idx];
        let cost_val = if item.tokens == 0 {
            Some(0.0)
        } else if !item.missing_price && item.cost_usd.is_finite() && item.cost_usd >= 0.0 {
            Some(item.cost_usd)
        } else {
            None
        };
        let mut metric = json!({
            "source": "antigravity-local-journal",
            "observedAtMs": observed_at_ms,
            "tokensObservedAtMs": observed_at_ms,
            "windowStartMs": spec.start_ms,
            "windowEndMs": spec.end_ms,
            "usedTokens": item.tokens,
        });
        if let Some(cost) = cost_val {
            metric["usedCostUsd"] = json!(cost);
            metric["costObservedAtMs"] = json!(observed_at_ms);
        }
        out.insert(format!("{}:{}", spec.group_id, spec.window_key), metric);
    }
    Value::Object(out)
}

fn estimate_step_cost_usd(
    prices: &Value,
    model: &str,
    uncached_input: u64,
    cache_read: u64,
    output: u64,
) -> Option<f64> {
    if model.is_empty() || !prices.is_object() {
        return None;
    }
    // 统一复用 public_prices::lookup（三源合并表 + 变体/跨源写法匹配）及动态长上下文阶梯解析。
    let row = crate::public_prices::lookup(prices, model)?;
    let context_len = uncached_input.saturating_add(cache_read) as f64;
    let mut long_threshold = (0_f64, String::new());
    if let Some(obj) = row.as_object() {
        for field in obj.keys() {
            let Some(suffix) = field.strip_prefix("input_cost_per_token_above_") else {
                continue;
            };
            let Some((size, rest)) = suffix.split_once("_tokens") else {
                continue;
            };
            if !rest.is_empty() {
                continue;
            }
            let (digits, mult) = if let Some(n) = size.strip_suffix('k') {
                (n, 1_000.0)
            } else if let Some(n) = size.strip_suffix('m') {
                (n, 1_000_000.0)
            } else {
                (size, 1.0)
            };
            let Ok(num) = digits.parse::<f64>() else {
                continue;
            };
            let limit = num * mult;
            if limit.is_finite() && limit > long_threshold.0 && context_len > limit {
                long_threshold = (limit, format!("_above_{size}_tokens"));
            }
        }
    }
    let rate = |base_key: &str| -> Option<f64> {
        if !long_threshold.1.is_empty() {
            let long_key = format!("{base_key}{}", long_threshold.1);
            if let Some(v) = row[&long_key].as_f64().filter(|n| n.is_finite() && *n >= 0.0) {
                return Some(v);
            }
        }
        row[base_key].as_f64().filter(|n| n.is_finite() && *n >= 0.0)
    };
    let mut total = 0.0;
    if uncached_input > 0 {
        total += (uncached_input as f64) * rate("input_cost_per_token")?;
    }
    if cache_read > 0 {
        let cache_rate = rate("cache_read_input_token_cost").or_else(|| rate("input_cost_per_token"))?;
        total += (cache_read as f64) * cache_rate;
    }
    if output > 0 {
        total += (output as f64) * rate("output_cost_per_token")?;
    }
    total.is_finite().then_some(total)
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

async fn native_wsl_time_zone(config: &EnvConfig) -> Option<String> {
    if config.is_local() || !cfg!(windows) {
        return None;
    }
    // 时区补读同样是后台命令，不能因仅调用 sh/date 就遗漏 WSL 宿主的隐藏设置。
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command.args([
        "--distribution",
        &config.distribution,
        "--user",
        &config.user,
        "--cd",
        "~",
        "--exec",
        "/bin/bash",
        "-lc",
        "exec \"$@\"",
        "--",
        "sh",
        "-c",
        TIMEZONE_PROBE,
    ]);
    let output = tokio::time::timeout(TIMEZONE_PROBE_TIMEOUT, command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() || output.stdout.len() > MAX_TIMEZONE_PROBE_BYTES {
        return None;
    }
    time_zone_from_probe(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_identity_reads_only_agy_display_and_accepts_only_native_login_lines() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("app_storage.json");
        std::fs::write(
            dir.path().join("google_accounts.json"),
            r#"{"active":"wrong@example.test"}"#,
        )
        .unwrap();
        assert!(super::super::quota_identity::app_email(&app).is_none());
        std::fs::write(&app,r#"{"agy.onboarding.lastLoginUsername":"Right@example.test","other":{"email":"wrong@example.test"}}"#).unwrap();
        assert_eq!(
            super::super::quota_identity::app_email(&app).as_deref(),
            Some("right@example.test")
        );
        let login = super::super::quota_identity::authenticated_email;
        assert_eq!(login("I1128 11:48:23.781867 52 server_oauth.go:226] OAuth: authenticated successfully as cli@example.test").as_deref(),Some("cli@example.test"));
        assert!(
            login("a message] OAuth: authenticated successfully as wrong@example.test").is_none()
        );
        assert!(login("I1128 11:48:23.781867 52 other.go:226] OAuth: authenticated successfully as wrong@example.test").is_none());
    }

    #[tokio::test]
    async fn quota_identity_recovers_dual_channel_email_and_tier_without_deadlock() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername":"junxin6376@gmail.com"}).to_string(),
        )
        .unwrap();
        let cfg = EnvConfig {
            executable: std::env::current_exe()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();

        // 1. 复现线上事故链路：登出后先经无 stderr 邮箱的 ACP 拿到 Ultra，再由 TUI statusLine 确认邮箱，两者必须同时保留。
        let initial = service.quota_identity(&cfg).await;
        assert_eq!(initial.email.as_deref(), Some("junxin6376@gmail.com"));
        let logged_out = service
            .update_quota_identity(&cfg, Some((&initial.scope, None, None, true)))
            .await;
        assert!(logged_out.signed_out && logged_out.email.is_none() && logged_out.tier().is_none());

        let acp_recovered = service
            .update_quota_identity(
                &cfg,
                Some((&logged_out.scope, None, Some("Google AI Ultra"), false)),
            )
            .await;
        assert!(!acp_recovered.signed_out);
        assert!(acp_recovered.email.is_none());
        assert_eq!(
            acp_recovered.tier(),
            Some("Google AI Ultra"),
            "ACP 仅返回等级而无 stderr 邮箱时，不能丢弃官方等级"
        );
        assert_eq!(
            service.cached_account_profile(&cfg).await,
            (None, Some("Ultra".to_owned()))
        );

        let tui_confirmed = service
            .update_quota_identity(
                &cfg,
                Some((
                    &acp_recovered.scope,
                    Some("junxin6376@gmail.com".to_owned()),
                    None,
                    false,
                )),
            )
            .await;
        assert_eq!(tui_confirmed.email.as_deref(), Some("junxin6376@gmail.com"));
        assert_eq!(
            tui_confirmed.tier(),
            Some("Google AI Ultra"),
            "同一认证周期首次由 TUI 补齐邮箱时应保留刚获取的 ACP 等级"
        );
        assert_eq!(
            service.cached_account_profile(&cfg).await,
            (Some("junxin6376@gmail.com".to_owned()), Some("Ultra".to_owned()))
        );

        // 2. 确认已知邮箱换号时，必须清除旧账号等级，不能串号展示。
        let switched = service
            .update_quota_identity(
                &cfg,
                Some((
                    &tui_confirmed.scope,
                    Some("other@gmail.com".to_owned()),
                    None,
                    false,
                )),
            )
            .await;
        assert_eq!(switched.email.as_deref(), Some("other@gmail.com"));
        assert!(switched.tier().is_none(), "换号必须清除上一账号的订阅等级");
        assert_ne!(switched.scope, tui_confirmed.scope);

        // 3. 复现已落盘的半恢复空邮箱记录（desktop 有值、status=active、email/tier 全空）可经双通道自动自愈。
        let stuck_dir = tempfile::tempdir().unwrap();
        let stuck_root = stuck_dir.path();
        let stuck_app = stuck_root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(stuck_app.parent().unwrap()).unwrap();
        std::fs::write(
            &stuck_app,
            json!({"agy.onboarding.lastLoginUsername":"junxin6376@gmail.com"}).to_string(),
        )
        .unwrap();
        let stuck_scope = format!("agy:{}:pending:stuck-scope-1", cfg.instance_id());
        crate::account_profile::upsert_active_account(
            stuck_root,
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &cfg.instance_id(),
                    &stuck_scope,
                ),
                backend: "antigravity".to_owned(),
                instance_id: cfg.instance_id(),
                account_scope: stuck_scope,
                email: None,
                plan: None,
                subscription_type: None,
                status: "active".to_owned(),
                observed_at: 0,
                rpc_verified_at: 0,
                last_used_at: 1796004074272u64,
                metadata: json!({
                    "config": cfg,
                    "desktop": "junxin6376@gmail.com",
                    "scope": "stuck-scope-1",
                    "nativeAt": 0,
                    "tier": null,
                    "tierAt": 0,
                    "changedAt": 1796004074272u64
                }),
            },
        )
        .unwrap();
        let stuck_service = Antigravity::new(stuck_root).unwrap();
        let loaded = stuck_service.quota_identity(&cfg).await;
        assert_eq!(loaded.scope, "stuck-scope-1");
        let after_acp = stuck_service
            .update_quota_identity(
                &cfg,
                Some((&loaded.scope, None, Some("Google AI Ultra"), false)),
            )
            .await;
        assert_eq!(after_acp.tier(), Some("Google AI Ultra"));
        let after_tui = stuck_service
            .update_quota_identity(
                &cfg,
                Some((
                    &after_acp.scope,
                    Some("junxin6376@gmail.com".to_owned()),
                    None,
                    false,
                )),
            )
            .await;
        assert_eq!(after_tui.email.as_deref(), Some("junxin6376@gmail.com"));
        assert_eq!(after_tui.tier(), Some("Google AI Ultra"));

        // 4. 账号与版本标签作为多端统一持久数据，超过 72 小时（例如 8 天）仍保留展示，
        // 仅标记需定期复核，绝不自动清空；重启重新打开仍完整复用。
        let aged_dir = tempfile::tempdir().unwrap();
        let aged_root = aged_dir.path();
        let wsl_cfg = EnvConfig {
            distribution: "Ubuntu".into(),
            user: "dev".into(),
            executable: "/usr/local/bin/agy".into(),
        };
        let eight_days_ago = now_ms().saturating_sub(8 * 24 * 60 * 60 * 1000);
        let aged_scope = format!("agy:{}:email:wsl.user@example.test", wsl_cfg.instance_id());
        crate::account_profile::upsert_active_account(
            aged_root,
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &aged_scope,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: aged_scope,
                email: Some("wsl.user@example.test".to_owned()),
                plan: Some("Ultra".to_owned()),
                subscription_type: Some("Google AI Ultra".to_owned()),
                status: "active".to_owned(),
                observed_at: eight_days_ago,
                rpc_verified_at: eight_days_ago,
                last_used_at: eight_days_ago,
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "wsl-persistent-scope",
                    "nativeAt": eight_days_ago,
                    "tier": "Google AI Ultra",
                    "tierAt": eight_days_ago,
                    "changedAt": eight_days_ago
                }),
            },
        )
        .unwrap();
        let aged_service = Antigravity::new(aged_root).unwrap();
        let aged_identity = aged_service.quota_identity(&wsl_cfg).await;
        assert_eq!(aged_identity.email.as_deref(), Some("wsl.user@example.test"));
        assert_eq!(aged_identity.tier(), Some("Google AI Ultra"));
        assert!(aged_identity.needs_email_revalidate());
        assert!(aged_identity.needs_tier_revalidate());
        assert_eq!(
            aged_service
                .account_profile_for_settings(&wsl_cfg, false)
                .await,
            (Some("wsl.user@example.test".to_owned()), Some("Ultra".to_owned())),
            "只读读取超过 72 小时的持久化账号与版本仍应直接复用展示"
        );
        let restarted_aged = Antigravity::new(aged_root).unwrap();
        assert_eq!(
            restarted_aged
                .account_profile_for_settings(&wsl_cfg, false)
                .await,
            (Some("wsl.user@example.test".to_owned()), Some("Ultra".to_owned())),
            "重启应直接从正式表 account_profiles 恢复账号与版本"
        );
        // 验证全新实例（root）写入 SQLite 正式表（且多账号共存，不创建散落 JSON）。
        let root_accounts =
            crate::account_profile::list_account_profiles(root, &cfg.instance_id()).unwrap();
        assert!(
            root_accounts.len() >= 2,
            "同实例换号后应保留多个历史账号档案供切换不丢数据"
        );
        assert!(
            !root
                .join(format!("antigravity-account-{}.json", crate::hash(&cfg.instance_id())))
                .exists(),
            "统一存入 SQLite 后不得再生成散落 antigravity-account-*.json 文件"
        );
        service.release().await;
        stuck_service.release().await;
        aged_service.release().await;
        restarted_aged.release().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn settings_open_triggers_background_tier_and_email_fill_for_logged_in_antigravity() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername":"settings.user@example.test"}).to_string(),
        )
        .unwrap();
        let cli = root.join("fake-agy.cmd");
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acp-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
        )
        .unwrap();
        std::fs::write(
            root.join("fake-acp.ps1"),
            r#"
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
  } elseif ($req.method -eq 'authenticate') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-ultra'; name='Google AI Ultra' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("fake.ps1"),
            r#"
$script:boot = $true
function Publish-Quota {
  $data = @{
    email = 'settings.user@example.test'
    agent_state = 'idle'
    conversation_id = ''
    quota = @{
      'gemini-5h' = @{ remaining_fraction = 0.8; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.7; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  if ($script:boot) { $data.quota = @{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 10 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Quota
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Quota
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
        )
        .unwrap();
        let cfg = EnvConfig {
            executable: cli.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();
        // 未使用会话，直接打开设置页：先立即返回已知桌面邮箱，后台触发双通道补齐版本标签。
        let first = service.account_profile_for_settings(&cfg, true).await;
        assert_eq!(first, (Some("settings.user@example.test".to_owned()), None));
        let mut resolved = first;
        for _ in 0..80 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            resolved = service.cached_account_profile(&cfg).await;
            if resolved.1.is_some() {
                break;
            }
        }
        assert_eq!(
            resolved,
            (
                Some("settings.user@example.test".to_owned()),
                Some("Ultra".to_owned())
            ),
            "设置页在未打开过会话时应主动后台补齐官方版本标签"
        );
        service.release().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn automatic_quota_reads_share_tui_and_isolate_accounts_and_failures() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        let set_user = |who: &str| std::fs::write(&app,
            json!({"agy.onboarding.lastLoginUsername":who}).to_string()).unwrap();
        let tier_file = root.join("tier.txt");
        let set_tier = |tier: &str| std::fs::write(&tier_file, tier).unwrap();
        set_user("first@example.test");
        set_tier("Google AI Ultra");
        let cli = root.join("fake-agy.cmd");
        // 隔离夹具分别模拟官方 TUI（只返回 email + quota，不含 plan_tier）与官方 ACP（返回 _meta.antigravity.tier、0 行 stderr）。
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acp-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
        )
        .unwrap();
        std::fs::write(
            root.join("fake-acp.ps1"),
            r#"
$tier = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tier.txt'))).Trim()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $req = $line | ConvertFrom-Json
  if ($req.method -eq 'initialize') {
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ protocolVersion=1; agentCapabilities=@{ _meta=@{ antigravity=@{ tier=$true } } } } }
  } elseif ($req.method -eq 'session/list') {
    if ($tier -eq 'fail') {
      $resp = @{ jsonrpc='2.0'; id=$req.id; error=@{ code=-32000; message='Authentication required' } }
    } else {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ sessions=@() } }
    }
  } elseif ($req.method -eq 'authenticate') {
    if ([string]::IsNullOrEmpty($tier)) {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{} }
    } else {
      $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-tier'; name=$tier } } } } }
    }
  } else {
    continue
  }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
        )
        .unwrap();
        std::fs::write(root.join("fake.ps1"), r#"
$script:boot = $true
function Publish-Quota {
  $body = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'reply.json'))
  if ($body -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $data = $body | ConvertFrom-Json
  $account = Get-Content (Join-Path $PSScriptRoot 'fixture-agy/app_storage.json') -Raw | ConvertFrom-Json
  $email = if ($data.status -eq 'ERROR') { '' } else { $account.'agy.onboarding.lastLoginUsername' }
  $data | Add-Member -NotePropertyName email -NotePropertyValue $email -Force
  $data | Add-Member -NotePropertyName agent_state -NotePropertyValue 'idle' -Force
  $data | Add-Member -NotePropertyName conversation_id -NotePropertyValue '' -Force
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 150
Publish-Quota
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      [IO.File]::AppendAllText((Join-Path $PSScriptRoot 'calls.txt'), "query`n")
      Publish-Quota
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#).unwrap();
        let reply = root.join("reply.json");
        let valid = json!({"quota":{
            "gemini-5h":{"remaining_fraction":0.75,"reset_time":"1970-01-01T00:00:00Z"},
            "gemini-weekly":{"remaining_fraction":0.6,"reset_time":"1970-01-01T00:00:00Z"}}});
        std::fs::write(&reply,valid.to_string()).unwrap();
        let count = |name| std::fs::read_to_string(root.join(name)).unwrap_or_default().lines().count();
        let cfg = EnvConfig { executable:cli.to_string_lossy().into_owned(), ..Default::default() };
        let service = Antigravity::new(root).unwrap();
        let query = || service.subscription_usage(cfg.clone(),true,false,false);
        let (a,b) = tokio::join!(query(),query());
        let first = a.unwrap();
        assert_eq!(first,b.unwrap());
        assert_eq!(first["usage"]["fiveHour"]["usedPercentage"],25.0);
        assert_eq!(first["usage"]["accountEmail"],"first@example.test");
        assert_eq!(first["usage"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(first["profile"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(count("calls.txt"),1,"自动并发请求只采集一次");
        assert_eq!(count("acp-calls.txt"),1,"缺少 plan_tier 时通过 ACP 补齐一次订阅等级");
        query().await.unwrap();
        assert_eq!(count("calls.txt"),1);
        assert_eq!(count("acp-calls.txt"),1);
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let refreshed = query().await.unwrap();
        assert_eq!(refreshed["usage"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(count("calls.txt"),2);
        assert_eq!(count("starts.txt"),1,"到期自动查询复用同一 TUI");
        assert_eq!(count("acp-calls.txt"),1,"同账号等级缓存有效时不重复启动 ACP");
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        std::fs::write(&reply,"error").unwrap();
        let failed = query().await.unwrap();
        assert!(failed["cacheStatus"]["error"]["message"].as_str().unwrap().contains("statusLine"));
        assert_eq!(failed["usage"]["observedAtMs"],refreshed["usage"]["observedAtMs"]);
        let attempts=count("calls.txt");
        assert_eq!(query().await.unwrap()["usage"]["observedAtMs"],failed["usage"]["observedAtMs"]);
        assert_eq!(count("calls.txt"),attempts,"失败按 60 秒退避");
        std::fs::write(&reply,valid.to_string()).unwrap();
        let old = service.quota_identity(&cfg).await;
        set_user("second@example.test");
        set_tier("Google AI Pro");
        let second=query().await.unwrap();
        assert_ne!(second["accountScope"],first["accountScope"]);
        assert_eq!(second["usage"]["accountEmail"],"second@example.test");
        assert_eq!(second["usage"]["subscriptionType"],"Google AI Pro");
        assert_eq!(count("acp-calls.txt"),2,"换号后重新通过 ACP 补齐新账号等级");
        assert!(count("starts.txt")>=2,"换号后释放旧 TUI");
        assert!(service.read_quota_account_usage(&cfg,&old).await.is_null());
        // 验证 ACP 等级探测失败时不阻塞额度返回，并在 10 分钟内退避不重复启动 ACP。
        set_user("third@example.test");
        set_tier("fail");
        let third = query().await.unwrap();
        assert_eq!(third["usage"]["accountEmail"],"third@example.test");
        assert!(third["usage"]["subscriptionType"].is_null());
        assert_eq!(count("acp-calls.txt"),3);
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let third_again = query().await.unwrap();
        assert_eq!(third_again["usage"]["accountEmail"],"third@example.test");
        assert_eq!(count("acp-calls.txt"),3,"ACP 等级探测失败后在退避期内不重复触发");
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let mut signed_out = valid.clone();
        signed_out["status"] = json!("ERROR");
        std::fs::write(&reply,signed_out.to_string()).unwrap();
        let out=query().await.unwrap();
        assert!(out["profile"]["accountEmail"].is_null() && out["profile"]["subscriptionType"].is_null() && out["usage"].is_null());
        assert_eq!(out["cacheStatus"]["error"]["kind"],"unauthenticated");
        service.release().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "需要本机已登录官方 agy CLI 的真实双通道（TUI 邮箱/额度 + ACP 版本等级）联调验收"]
    async fn live_real_local_agy_dual_channel_quota_email_and_tier() {
        let exe = directories::BaseDirs::new()
            .unwrap()
            .data_local_dir()
            .join("agy/bin/agy.exe");
        assert!(exe.is_file(), "未找到本机官方 agy.exe: {}", exe.display());
        let dir = tempfile::tempdir().unwrap();
        let cfg = EnvConfig {
            executable: exe.to_string_lossy().into_owned(),
            ..Default::default()
        };
        // 预置空的半恢复账号记录，验证真实双通道可自动补齐邮箱与版本。
        let live_scope = format!("agy:{}:pending:live-stuck-scope", cfg.instance_id());
        crate::account_profile::upsert_active_account(
            dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &cfg.instance_id(),
                    &live_scope,
                ),
                backend: "antigravity".to_owned(),
                instance_id: cfg.instance_id(),
                account_scope: live_scope,
                email: None,
                plan: None,
                subscription_type: None,
                status: "active".to_owned(),
                observed_at: 0,
                rpc_verified_at: 0,
                last_used_at: 1796004074272u64,
                metadata: json!({
                    "config": cfg,
                    "desktop": null,
                    "scope": "live-stuck-scope",
                    "nativeAt": 0,
                    "tier": null,
                    "tierAt": 0,
                    "changedAt": 1796004074272u64
                }),
            },
        )
        .unwrap();
        let service = Antigravity::new(dir.path()).unwrap();
        let res = service
            .subscription_usage(cfg.clone(), true, false, false)
            .await
            .unwrap();
        let email = res["profile"]["accountEmail"].as_str().unwrap_or("");
        let tier = res["profile"]["subscriptionType"].as_str().unwrap_or("");
        assert!(email.contains('@'), "真实 TUI 应返回有效邮箱: {res}");
        assert!(!tier.is_empty(), "真实 ACP 应补齐有效订阅等级: {res}");
        assert_eq!(res["usage"]["accountEmail"].as_str(), Some(email));
        assert_eq!(res["usage"]["subscriptionType"].as_str(), Some(tier));
        assert!(
            res["usage"]["groups"].as_array().is_some_and(|g| !g.is_empty()),
            "真实 TUI 应返回非空额度分组: {res}"
        );
        let (cached_email, cached_plan) = service.cached_account_profile(&cfg).await;
        assert_eq!(cached_email.as_deref(), Some(email));
        assert!(cached_plan.as_deref().is_some_and(|p| !p.is_empty()));
        service.release().await;
    }

    #[test]
    fn isolated_cli_commands_preserve_program_and_wsl_login_environment() {
        let executable = std::env::current_exe().unwrap();
        let local = EnvConfig {
            executable: executable.to_string_lossy().into_owned(),
            ..EnvConfig::default()
        };
        let command = build_isolated_cli_command(&local).unwrap();
        assert_eq!(command.as_std().get_program(), executable.as_os_str());
        assert_eq!(command.as_std().get_args().count(), 0);
        if let Some(base) = directories::BaseDirs::new() {
            assert_eq!(command.as_std().get_current_dir(), Some(base.home_dir()));
        }
        #[cfg(windows)]
        {
            let config = EnvConfig {
                distribution: "fixture-distro".into(),
                user: "fixture-user".into(),
                executable: "/fixture/bin/agy".into(),
            };
            let command = build_isolated_cli_command(&config).unwrap();
            assert_eq!(command.as_std().get_program(), "wsl.exe");
            assert_eq!(
                command.as_std().get_args().collect::<Vec<_>>(),
                [
                    "--distribution", "fixture-distro", "--user", "fixture-user",
                    "--cd", "~", "--exec", "/bin/bash", "-lc", "exec \"$@\"", "--",
                    "/fixture/bin/agy"
                ].map(std::ffi::OsStr::new)
            );
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn isolated_cli_is_windowless_and_preserves_stdio_and_failure_status() {
        use std::io::Read;
        use tokio::io::AsyncWriteExt;

        const STAGE: &str = "ELVES_AGY_HIDDEN_QUERY_TEST";
        const TEST: &str = "antigravity::usage::tests::isolated_cli_is_windowless_and_preserves_stdio_and_failure_status";
        if std::env::var(STAGE).as_deref() == Ok("leaf") {
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn GetConsoleWindow() -> isize;
            }
            assert_eq!(unsafe { GetConsoleWindow() }, 0, "后台查询不应创建控制台");
            let mut input = String::new();
            std::io::stdin().read_to_string(&mut input).unwrap();
            println!("hidden-query:{input}");
            eprintln!("hidden-query-error");
            std::process::exit(17);
        }
        let config = EnvConfig {
            executable: std::env::current_exe().unwrap().to_string_lossy().into_owned(),
            ..EnvConfig::default()
        };
        let mut child = build_isolated_cli_command(&config).unwrap()
            .args(["--exact", TEST, "--nocapture"])
            .env(STAGE, "leaf")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn().unwrap();
        child.stdin.take().unwrap().write_all(b"query-payload").await.unwrap();
        let output = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
            .await.unwrap().unwrap();
        assert_eq!(output.status.code(), Some(17));
        assert!(String::from_utf8_lossy(&output.stdout).contains("hidden-query:query-payload"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("hidden-query-error"));
    }

    #[test]
    fn normalizes_cli_usage_groups_and_epoch_zero_reset_times() {
        let raw = json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "description": "Gemini 4 Neon",
                            "buckets": [
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.70188, "reset_time": "2026-12-03T07:09:10Z"},
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.83749, "reset_time": "2026-11-26T17:09:10Z"}
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "description": "Claude Opus 5.5, GPT-OSS 120B",
                            "buckets": [
                                {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"},
                                {"id": "3p-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z"}
                            ]
                        }
                    ]
                }
            }
        });
        let usage = normalize_cli_usage(
            &raw,
            123456,
            true,
        );
        assert_eq!(usage["source"], "antigravity-native-usage");
        assert!(usage["accountEmail"].is_null() && usage["subscriptionType"].is_null(),
            "额度结果不携带或推测身份，统一从当前账号缓存附加");
        assert_eq!(usage["hostLocal"], true);
        let groups = usage["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["id"], "gemini");
        assert!((groups[0]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 16.251).abs() < 1e-6);
        assert_eq!(groups[0]["fiveHour"]["resetsAt"], "2026-11-26T17:09:10Z");
        assert_eq!(groups[1]["id"], "thirdParty");
        assert_eq!(groups[1]["fiveHour"]["usedPercentage"], 0.0);
        assert!(groups[1]["fiveHour"]["resetsAt"].is_null(), "epoch 0 必须归一化为 null");
        assert!(groups[1]["sevenDay"]["resetsAt"].is_null());
        let tui = normalize_tui_usage(&json!({"quota":{
            "gemini-5h":{"remaining_fraction":0.25,"reset_time":"2026-12-01T07:00:00Z"},
            "gemini-weekly":{"remaining_fraction":0.0,"reset_time":"2026-12-03T07:00:00Z"},
            "3p-5h":{"remaining_fraction":1.0,"reset_time":"1970-01-01T00:00:00Z"},
            "3p-weekly":{"remaining_fraction":0.8,"reset_time":"2026-12-03T14:00:00Z"},
            "ai-credits":{"remaining_amount":42}
        }}), 123456, false);
        let groups = tui["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2, "积分余额不能冒充 5h/7d 额度");
        assert_eq!(groups[0]["id"], "gemini", "TUI 分组顺序必须固定为左 Gemini");
        assert_eq!(groups[1]["id"], "thirdParty", "TUI 分组顺序必须固定为右 Claude · GPT");
        let gemini = &groups[0];
        let third_party = &groups[1];
        assert_eq!(gemini["fiveHour"]["usedPercentage"],75.0);
        assert_eq!(gemini["sevenDay"]["usedPercentage"],100.0);
        assert_eq!(third_party["fiveHour"]["usedPercentage"],0.0);
        assert!(third_party["fiveHour"]["resetsAt"].is_null());
        let windows = collect_active_windows(&usage);
        let earliest = windows.iter().map(|s|s.start_ms).min().unwrap();
        let latest = windows.iter().map(|s|s.start_ms).max().unwrap();
        assert_eq!(local_windows(&usage, earliest).len(), windows.len());
        assert!(local_windows(&usage, latest+1).is_empty(), "本实例旧窗口跨换号时间时不能用于预测");
    }

    #[test]
    fn scans_local_transcript_windows_by_model_group_and_price_availability() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let logs = gemini
            .join("antigravity")
            .join("brain")
            .join("sess-1")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(
            logs.join("transcript_full.jsonl"),
            [
                r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:00:00Z","model":"gemini-2.5-pro-high","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
                r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:10:00Z","model":"claude-sonnet-4-5-high","input_tokens":2000,"cache_read_tokens":0,"output_tokens":300,"content":"hi"}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let end_ms = chrono::DateTime::parse_from_rfc3339("2026-11-26T17:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-26T15:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let specs = vec![
            ActiveWindowSpec {
                group_id: "gemini".into(),
                window_key: "fiveHour".into(),
                start_ms: end_ms - 5 * 3600 * 1000,
                end_ms,
            },
            ActiveWindowSpec {
                group_id: "thirdParty".into(),
                window_key: "fiveHour".into(),
                start_ms: end_ms - 5 * 3600 * 1000,
                end_ms,
            },
        ];
        let prices = json!({
            "gemini-2.5-pro": {
                "input_cost_per_token": 0.00000125,
                "cache_read_input_token_cost": 0.0000003125,
                "output_cost_per_token": 0.00001
            }
        });
        let metrics = scan_local_transcript_windows(&gemini, &specs, &prices, now);
        assert_eq!(metrics["gemini:fiveHour"]["usedTokens"], 5500);
        assert!(metrics["gemini:fiveHour"]["usedCostUsd"].as_f64().unwrap() > 0.0);
        assert_eq!(metrics["thirdParty:fiveHour"]["usedTokens"], 2300);
        assert!(
            metrics["thirdParty:fiveHour"].get("usedCostUsd").is_none(),
            "缺少公开模型价格时保留真实 Token 统计且不伪造金额"
        );
    }
}
