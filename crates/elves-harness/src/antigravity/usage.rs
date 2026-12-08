//! Antigravity 5h/7d 官方额度监控与本地转录窗口消耗统计。
//!
//! 边界说明（见 AGENTS.md）：
//! - 用户明确要求（2026-12-04 / 2026-12-05 / 2026-12-07 升级）：
//!   - 账号邮箱首次确认、超过 24 小时复核周期、已登出重探或旧版 CLI（`< 1.5.22`）不支持 `usage` 子命令时，
//!     通过目标实例无窗口官方 AGY TUI `/usage` 与 `statusLine` JSON 同步确认官方邮箱与额度（失败或响应不完整且非 401 时回退 `agy usage --json`）；
//!   - 邮箱已在 24 小时内确认且支持 `agy usage`（`>= 1.5.22`）时，稳态 60 秒刷新升级为以官方无窗口专用子命令 `agy usage --json` 为主通道
//!     （成功后立即关闭残留空闲 TUI，避免长期常驻 PTY 与阻塞 `agy update`）；若 `agy usage --json` 返回非 401 失败、不完整或低版本不支持（`unexpected argument "usage"`），自动回退官方 TUI 保障兼容；
//!   - 明确 401 未登录时两通道均立即标记登出并清空快照，不跨通道误重试；
//! - 账号邮箱与额度严守所属实例隔离，不伪造账号或跨实例借用身份；
//! - 订阅等级优先采纳 `statusLine` 的 `plan_tier`；实机 CLI（如 agy 1.5.20+）未在 `statusLine` 返回该字段或走 `usage` 主/兜底通道且同账号尚无有效等级缓存时，通过所属实例隔离的官方 `agy acp` 只读登录确认与 `authenticate` 补齐 `_meta.antigravity.tier`，同时复用会话与模型探测返回的官方等级；
//! - 窗口已消耗 Token 与公开价格金额估算仅在用户显式展开弹层（`includeLocal: true`）时只读扫描目标实例本地 `transcript[_full].jsonl`。

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::Context;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::acp::EnvConfig;
use super::{Antigravity, local_store, now_ms, quota_identity::Identity};

const USAGE_REFRESH: Duration = crate::cache::QUOTA_REFRESH;
const FAILURE_RETRY: Duration = crate::cache::QUOTA_FAILURE_RETRY;
const MANUAL_FAILURE_RETRY: Duration = crate::cache::QUOTA_MANUAL_FAILURE_RETRY;
const USAGE_RETENTION_MS: u64 = crate::cache::QUOTA_PROFILE_MAX_AGE_MS;
const CLI_USAGE_FALLBACK_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_CLI_USAGE_OUTPUT: u64 = 256 * 1024;
const MAX_CLI_USAGE_STDERR: u64 = 64 * 1024;
const TIER_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
const TIER_PROBE_RETRY: Duration = Duration::from_secs(600);
const MAX_TRANSCRIPT_LINE_BYTES: usize = 16 * 1024 * 1024;
const TIMEZONE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_TIMEZONE_PROBE_BYTES: usize = 16 * 1024;
const TIMEZONE_PROBE: &str = r#"printf '__ELVES_TZ__%s\n' "${TZ-}"; printf '__ELVES_DATE__%s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z %z' 2>/dev/null || true)"; printf '__ELVES_LOCALTIME__%s\n' "$(readlink -f /etc/localtime 2>/dev/null || true)""#;

pub(super) struct CachedQuotaUsage {
    pub(super) config: EnvConfig,
    scope: String,
    pub(super) checked: Instant,
    pub(super) retained: Option<Value>,
    failure: Value,
    tier_probe: Option<(String, Instant)>,
    /// 记录当前 CLI 版本实测不支持 `agy usage`（`< 1.5.22`），避免稳态刷新反复冷启失败子进程；
    /// CLI 配置变化或 `agy update` 成功后自动清零重新探测。
    pub(super) cli_usage_unsupported: bool,
}

pub(super) struct CachedLocalQuotaMetrics {
    pub(super) config: EnvConfig,
    scope: String,
    pub(super) checked: Instant,
    pub(super) windows: Value,
    pub(super) usage_observed_at: u64,
    pub(super) succeeded: bool,
    pub(super) retained: Option<(u64, Value)>,
}

struct LocalScanOutcome {
    metrics: Value,
    failure_reason: Option<&'static str>,
    incomplete_windows: Vec<String>,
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
        manual_refresh: bool,
        _bootstrap_group: Option<&str>,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        let initial = self.quota_identity(&config).await;
        let request_scope = initial.scope.clone();
        let binding = crate::quota_snapshot::binding("antigravity", &config);
        let instance = config.instance_id();
        let mut refreshing = false;
        // 用户要求 AGY 额度查询与 Claude 对齐采用“缓存优先 + 后台异步刷新”，避免 TUI 30 秒超时阻塞弹窗或轮询；
        // 单次失败按短退避（15 秒，手动展开 5 秒后允许重试）快速恢复，并回传 retryAfterMs 防止前端点击顺延退避。
        let owner = if allow_probe && self.is_accepting() {
            let lock = self.lock(&format!("quota-usage:{instance}")).await;
            match lock.try_lock_owned() {
                Ok(guard) => {
                    // 持锁后再复核最新身份、完整快照与缓存新鲜度，消除锁前读缓存的 TOCTOU 竞态。
                    let latest_owner = self
                        .quota_identities
                        .lock()
                        .await
                        .get(&instance)
                        .filter(|identity| identity.scope != initial.scope)
                        .cloned()
                        .unwrap_or(initial);
                    let cached_usage = self.quota_snapshots.get(&binding, &latest_owner.scope);
                    let (fresh, has_prior_failure) = {
                        let cache = self.quota_usage_cache.lock().await;
                        let entry = cache.get(&instance);
                        let (fresh, _) = cached_quota_usage(
                            entry,
                            &config,
                            &latest_owner.scope,
                            manual_refresh,
                        );
                        let prior_failure = entry.is_some_and(|e| {
                            e.config == config
                                && e.scope == latest_owner.scope
                                && !e.failure.is_null()
                        });
                        (fresh, prior_failure)
                    };
                    if fresh {
                        drop(guard);
                        crate::cache::hit(crate::cache::Kind::AntigravityQuota);
                        latest_owner
                    } else if cached_usage.is_object() || has_prior_failure {
                        // 已有完整快照，或首次无快照但已有失败记录时，统一转入后台异步刷新并立即返回 refreshing: true，
                        // 避免首次失败后每 15 秒轮询同步阻塞 HTTP 连接长达 30 秒。
                        refreshing = true;
                        let (service, cfg, request_owner) =
                            (self.clone(), config.clone(), latest_owner.clone());
                        tokio::spawn(async move {
                            let _ = service
                                .read_quota_account_usage_locked(
                                    guard,
                                    &cfg,
                                    &request_owner,
                                    manual_refresh,
                                )
                                .await;
                        });
                        latest_owner
                    } else {
                        // 首次无完整快照且尚无失败记录时同步等待一次读取，避免首次展示空等。
                        let (service, cfg, request_owner) =
                            (self.clone(), config.clone(), latest_owner.clone());
                        tokio::spawn(async move {
                            service
                                .read_quota_account_usage_locked(
                                    guard,
                                    &cfg,
                                    &request_owner,
                                    manual_refresh,
                                )
                                .await
                        })
                        .await?;
                        self.quota_identities
                            .lock()
                            .await
                            .get(&instance)
                            .cloned()
                            .unwrap_or(latest_owner)
                    }
                }
                Err(_) => {
                    // 已有其他请求或后台刷新持锁在途时统一立即返回 refreshing: true，不阻塞 HTTP 连接。
                    refreshing = true;
                    initial
                }
            }
        } else {
            initial
        };
        let scope = &owner.scope;
        let mut usage = self.quota_snapshots.get(&binding, scope);
        if usage.is_object() {
            // 用户确认（AGY-006）：后台正在刷新官方额度（refreshing=true）时，当前 usage 仍为陈旧百分比快照；
            // 此时仅复用已有缓存明细，避免拿最新转录除以旧百分比污染 lastForecast 并锁死 60 秒本地缓存；
            // 待后台发布新官方快照后自动失效旧本地缓存，由 5 秒复查以新百分比精确重算。
            let metrics = if include_local && !refreshing {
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
        let (failure, official_retry_after) = {
            let cache = self.quota_usage_cache.lock().await;
            cache
                .get(&instance)
                .filter(|entry| entry.config == config && entry.scope == current.scope)
                .map(|entry| {
                    let retry = (!refreshing).then(|| quota_retry_after_ms(entry)).flatten();
                    (entry.failure.clone(), retry)
                })
                .unwrap_or((Value::Null, None))
        };
        // 展开弹层时若本地转录扫盘瞬时失败（官方查询仍成功，不污染 cacheStatus.error），
        // 将 15 秒本地失败自动退避并入 retryAfterMs，避免弹层保持打开时被迫空等官方 60 秒轮询。
        let local_retry_after = if include_local && !refreshing && usage.is_object() {
            self.local_quota_cache
                .lock()
                .await
                .get(&instance)
                .filter(|entry| {
                    entry.config == config
                        && entry.scope == current.scope
                        && !entry.succeeded
                })
                .and_then(local_quota_retry_after_ms)
        } else {
            None
        };
        let retry_after = match (official_retry_after, local_retry_after) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        let storage_error = self.quota_snapshots.error(&binding);
        let failure = if failure.is_null() { &storage_error } else { &failure };
        let cache_status =
            crate::cache::usage_status_with_retry(&usage, failure, refreshing, retry_after);
        Ok(
            json!({"ok":true,"backend":"antigravity","instanceId":instance,
            "accountScope":current.scope,"profile":profile,"usage":usage,"refreshing":refreshing,
            "cacheStatus":cache_status,
            "bootstrapChanged":current.scope!=request_scope && !current.signed_out && usage.is_null()}),
        )
    }

    /// 清除该实例的额度/登录探测冷却缓存，用于终端登录触发或用户手动强刷后立即复核登录态。
    pub async fn clear_login_probe_cooldown(&self, instance_id: &str) {
        self.quota_usage_cache.lock().await.remove(instance_id);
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
        self.account_profile_for_settings_with_options(config, allow_probe, false)
            .await
    }

    /// 支持在用户手动强刷或终端登录后跳过登出退避期，立即触发一次所属实例官方通道登录复核。
    pub async fn account_profile_for_settings_with_options(
        self: &Arc<Self>,
        config: &EnvConfig,
        allow_probe: bool,
        force_reprobe: bool,
    ) -> (Option<String>, Option<String>) {
        let identity = self.quota_identity(config).await;
        let profile = super::quota_identity::format_account_profile(&identity);
        if !allow_probe || !self.is_accepting() || config.validate().is_err() {
            return profile;
        }
        let instance = config.instance_id();
        if force_reprobe && (identity.signed_out || profile.0.is_none() || profile.1.is_none()) {
            self.clear_login_probe_cooldown(&instance).await;
        }
        let should_probe_full = if identity.signed_out {
            // 桌面端显示存在登录账号且不在 10 分钟退避期时，打开设置页触发一次复核以支持终端重登后自愈；
            // 用户手动强刷或刚发起终端登录时（force_reprobe），WSL 等无桌面状态文件的实例也允许立即复核一次。
            force_reprobe
                || (identity.has_desktop_login()
                    && !self
                        .quota_usage_cache
                        .lock()
                        .await
                        .get(&instance)
                        .is_some_and(|c| {
                            c.config == *config && c.checked.elapsed() < TIER_PROBE_RETRY
                        }))
        } else {
            identity.needs_email_revalidate()
        };
        if should_probe_full {
            let recent = !force_reprobe
                && self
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
            self.spawn_tier_revalidate(config, &identity.scope, identity.email.clone(), !force_reprobe)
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
                            cli_usage_unsupported: false,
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
        self.read_quota_account_usage_with_mode(config, owner, false)
            .await
    }

    async fn read_quota_account_usage_with_mode(
        self: &Arc<Self>,
        config: &EnvConfig,
        owner: &Identity,
        manual_refresh: bool,
    ) -> Value {
        let instance = config.instance_id();
        let lock = self.lock(&format!("quota-usage:{instance}")).await;
        let guard = lock.lock_owned().await;
        self.read_quota_account_usage_locked(guard, config, owner, manual_refresh)
            .await
    }

    async fn read_quota_account_usage_locked(
        self: &Arc<Self>,
        _guard: tokio::sync::OwnedMutexGuard<()>,
        config: &EnvConfig,
        owner: &Identity,
        manual_refresh: bool,
    ) -> Value {
        let instance = config.instance_id();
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
            manual_refresh,
        );
        if fresh {
            crate::cache::hit(crate::cache::Kind::AntigravityQuota);
            return previous;
        }
        let mut expected = scope.clone();
        let mut retain_on_error = true;
        let mut failure = Value::Null;
        let (mut tier_probe, mut cli_usage_unsupported, version_epoch) = {
            let cache = self.quota_usage_cache.lock().await;
            let epoch = self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire);
            let state = cache
                .get(&instance)
                .filter(|entry| entry.config == *config)
                .map(|entry| (entry.tier_probe.clone(), entry.cli_usage_unsupported))
                .unwrap_or((None, false));
            (state.0, state.1, epoch)
        };
        crate::cache::load(crate::cache::Kind::AntigravityQuota);
        // 账号邮箱已在 24 小时复核窗口内确认且当前 CLI 未被判定不支持 `agy usage`（>= 1.5.22）时，
        // 稳态刷新优先走轻量无窗口 `agy usage --json` 主通道并关闭残留常驻 TUI；
        // 首次确认邮箱、24 小时复核到期、已登出重探或旧版 CLI（< 1.5.22）仍先走官方 TUI `statusLine`。
        let primary = if !owner.needs_email_revalidate()
            && !owner.signed_out
            && !cli_usage_unsupported
        {
            QuotaChannel::Cli
        } else {
            QuotaChannel::Tui
        };
        let secondary = primary.fallback();
        let usage = match self
            .probe_quota_channel(
                primary,
                config,
                &instance,
                &expected,
                owner.signed_out,
                &mut tier_probe,
            )
            .await
        {
            QuotaChannelOutcome::StaleIdentity => return Value::Null,
            QuotaChannelOutcome::Complete {
                expected: next_expected,
                usage,
            } => {
                expected = next_expected;
                if primary == QuotaChannel::Cli {
                    // `agy usage --json` 稳态主通道成功后释放可能残留的空闲 TUI，避免继续占用进程与阻塞更新。
                    self.quota_tui.close_instance(&instance).await;
                }
                usage
            }
            QuotaChannelOutcome::Unauthenticated {
                expected: next_expected,
                error,
            } => {
                crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_query_failed",
                    json!({
                        "instanceId": instance,
                        "unauthenticated": true,
                        "error": format!("{error:#}"),
                    }),
                );
                let Some(out_scope) = self
                    .mark_quota_unauthenticated(
                        config,
                        &next_expected,
                        format!("{error:#}"),
                        &mut failure,
                        &mut retain_on_error,
                    )
                    .await
                else {
                    return Value::Null;
                };
                expected = out_scope;
                Value::Null
            }
            primary_fallback @ (QuotaChannelOutcome::Incomplete { .. }
            | QuotaChannelOutcome::Failed { .. }) => {
                let (next_expected, next_signed_out, primary_error, reason) = match primary_fallback {
                    QuotaChannelOutcome::Incomplete {
                        expected: next_expected,
                        expected_signed_out,
                    } => {
                        let reason = match primary {
                            QuotaChannel::Cli => "cli_incomplete",
                            QuotaChannel::Tui => "tui_incomplete",
                        };
                        (next_expected, expected_signed_out, None, reason)
                    }
                    QuotaChannelOutcome::Failed {
                        expected: next_expected,
                        expected_signed_out,
                        error,
                        cli_unsupported,
                    } => {
                        if cli_unsupported {
                            cli_usage_unsupported = true;
                        }
                        let reason = match (primary, cli_unsupported) {
                            (QuotaChannel::Cli, true) => "cli_unsupported",
                            (QuotaChannel::Cli, false) => "cli_failed",
                            (QuotaChannel::Tui, _) => "tui_failed",
                        };
                        (next_expected, expected_signed_out, Some(error), reason)
                    }
                    _ => unreachable!(),
                };
                expected = next_expected;
                let (trigger_event, success_event, fail_event, primary_err_key) = match secondary {
                    QuotaChannel::Tui => (
                        "antigravity.quota_tui_fallback_triggered",
                        "antigravity.quota_tui_fallback_succeeded",
                        "antigravity.quota_tui_fallback_failed",
                        "cliError",
                    ),
                    QuotaChannel::Cli => (
                        "antigravity.quota_p_fallback_triggered",
                        "antigravity.quota_p_fallback_succeeded",
                        "antigravity.quota_p_fallback_failed",
                        "tuiError",
                    ),
                };
                let mut trigger_payload = json!({
                    "instanceId": instance,
                    "reason": reason,
                });
                if let Some(err) = &primary_error {
                    trigger_payload[primary_err_key] = json!(format!("{err:#}"));
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(trigger_event, trigger_payload);

                // 用户要求（2026-12-04/12-05）：主通道非 401 失败或不完整时，统一对称降级到备选官方通道；
                // 任一通道明确返回 401 未登录时均立即标记登出并清空快照，不跨通道重试。
                match self
                    .probe_quota_channel(
                        secondary,
                        config,
                        &instance,
                        &expected,
                        next_signed_out,
                        &mut tier_probe,
                    )
                    .await
                {
                    QuotaChannelOutcome::StaleIdentity => return Value::Null,
                    QuotaChannelOutcome::Complete {
                        expected: fb_expected,
                        usage,
                    } => {
                        expected = fb_expected;
                        if secondary == QuotaChannel::Cli {
                            // 外部手动升级 CLI 后由 TUI 回退到 `agy usage --json` 成功时，自愈清零旧版不支持标记并回收空闲 TUI。
                            cli_usage_unsupported = false;
                            self.quota_tui.close_instance(&instance).await;
                        }
                        let mut ok_payload = json!({
                            "instanceId": instance,
                            "reason": reason,
                        });
                        if let Some(err) = &primary_error {
                            ok_payload[primary_err_key] = json!(format!("{err:#}"));
                        }
                        let _ = crate::diagnostic_log::append_diagnostic_log(success_event, ok_payload);
                        usage
                    }
                    QuotaChannelOutcome::Unauthenticated {
                        expected: fb_expected,
                        error: fb_err,
                    } => {
                        crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                        let primary_desc = primary_error
                            .as_ref()
                            .map(|err| format!("{err:#}"))
                            .unwrap_or_else(|| format!("{} 主通道未返回完整的分组额度", primary.label()));
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "antigravity.quota_query_failed",
                            json!({
                                "instanceId": instance,
                                "unauthenticated": true,
                                "error": primary_desc,
                                "fallbackError": format!("{fb_err:#}"),
                            }),
                        );
                        let Some(out_scope) = self
                            .mark_quota_unauthenticated(
                                config,
                                &fb_expected,
                                format!("{fb_err:#}"),
                                &mut failure,
                                &mut retain_on_error,
                            )
                            .await
                        else {
                            return Value::Null;
                        };
                        expected = out_scope;
                        Value::Null
                    }
                    QuotaChannelOutcome::Incomplete {
                        expected: fb_expected,
                        ..
                    } => {
                        expected = fb_expected;
                        crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                        if let Some(err) = &primary_error {
                            let _ = crate::diagnostic_log::append_diagnostic_log(
                                "antigravity.quota_query_failed",
                                json!({
                                    "instanceId": instance,
                                    "unauthenticated": false,
                                    "error": format!("{err:#}"),
                                    "fallbackError": "incomplete",
                                }),
                            );
                            failure = crate::cache::failure(
                                "query_failed",
                                format!("{err:#}；{} 兜底未返回完整的分组额度", secondary.label()),
                            );
                        } else {
                            let _ = crate::diagnostic_log::append_diagnostic_log(
                                fail_event,
                                json!({
                                    "instanceId": instance,
                                    "reason": reason,
                                    "error": "incomplete",
                                }),
                            );
                        }
                        Value::Null
                    }
                    QuotaChannelOutcome::Failed {
                        expected: fb_expected,
                        error: fb_err,
                        cli_unsupported,
                        ..
                    } => {
                        expected = fb_expected;
                        if cli_unsupported {
                            cli_usage_unsupported = true;
                        }
                        crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                        let primary_desc = primary_error
                            .as_ref()
                            .map(|err| format!("{err:#}"))
                            .unwrap_or_else(|| format!("{} 未返回完整的分组额度", primary.label()));
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "antigravity.quota_query_failed",
                            json!({
                                "instanceId": instance,
                                "unauthenticated": false,
                                "error": primary_desc,
                                "fallbackError": format!("{fb_err:#}"),
                            }),
                        );
                        failure = crate::cache::failure(
                            "query_failed",
                            format!("{primary_desc}（{} 兜底亦失败：{fb_err:#}）", secondary.label()),
                        );
                        Value::Null
                    }
                }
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
        // 新完整官方额度快照发布后，令本地消耗缓存的 usage_observed_at 失效（保留 retained 兜底值），
        // 确保随后的展开或 5 秒复查立即用最新官方百分比重算，不被旧的 60 秒本地缓存锁死。
        if usage.is_object()
            && crate::quota_snapshot::complete(&usage)
            && let Some(local_entry) = self.local_quota_cache.lock().await.get_mut(&instance)
        {
            local_entry.usage_observed_at = 0;
        }
        // 失败或不完整时退避 60 秒；仅完整快照允许覆盖同账号上次保留的数据，不以半残对象覆盖 previous。
        let retained = if (usage.is_object() && crate::quota_snapshot::complete(&usage))
            || !retain_on_error
            || expected != *scope
        {
            usage
        } else {
            previous
        };
        {
            let mut cache = self.quota_usage_cache.lock().await;
            // 刷新在途期间若发生 `agy update -> invalidate_version_caches`，单调 epoch 会推进，
            // 此时丢弃本次基于旧 CLI 进程产生的 `cli_usage_unsupported`，避免升级后被永久锁回 TUI 路径。
            let effective_cli_unsupported = if self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire)
                != version_epoch
            {
                false
            } else {
                cli_usage_unsupported
            };
            cache.insert(
                instance,
                CachedQuotaUsage {
                    config: config.clone(),
                    checked: Instant::now(),
                    scope: expected,
                    retained: retained.is_object().then(|| retained.clone()),
                    failure,
                    tier_probe,
                    cli_usage_unsupported: effective_cli_unsupported,
                },
            );
        }
        retained
    }

    async fn mark_quota_unauthenticated(
        self: &Arc<Self>,
        config: &EnvConfig,
        scope: &str,
        message: String,
        failure: &mut Value,
        retain_on_error: &mut bool,
    ) -> Option<String> {
        *failure = crate::cache::failure("unauthenticated", message);
        let out = self
            .update_quota_identity(config, Some((scope, None, None, true)))
            .await;
        if !out.signed_out {
            return None;
        }
        *retain_on_error = false;
        Some(out.scope)
    }

    async fn apply_tui_usage_snapshot(
        self: &Arc<Self>,
        config: &EnvConfig,
        instance: &str,
        scope: &str,
        raw: &Value,
        tier_probe: &mut Option<(String, Instant)>,
    ) -> Option<(String, Value)> {
        // 查询期间账号已切换时丢弃旧 TUI 回调，不将它绑定到新账号。
        if self.quota_identity(config).await.scope != *scope {
            return None;
        }
        let email = raw["email"].as_str().and_then(super::quota_identity::email);
        let tier = sanitize_subscription_type(raw["plan_tier"].as_str());
        let renewed = self
            .update_quota_identity(
                config,
                Some((scope, email.clone(), tier.as_deref(), false)),
            )
            .await;
        if renewed.signed_out || renewed.email != email {
            return None;
        }
        let expected = self
            .ensure_quota_tier_synced(config, instance, &renewed, tier_probe)
            .await;
        let mut normalized = normalize_tui_usage(raw, now_ms(), config.is_local());
        if normalized.is_object()
            && !config.is_local()
            && let Some(tz) = native_wsl_time_zone(config).await
        {
            normalized["timeZone"] = json!(tz);
        }
        Some((expected, normalized))
    }

    async fn probe_quota_channel(
        self: &Arc<Self>,
        channel: QuotaChannel,
        config: &EnvConfig,
        instance: &str,
        expected_scope: &str,
        expected_signed_out: bool,
        tier_probe: &mut Option<(String, Instant)>,
    ) -> QuotaChannelOutcome {
        match channel {
            QuotaChannel::Cli => {
                match native_cli_usage(config).await {
                    Ok((doc, stderr_email)) => match self
                        .apply_cli_usage_snapshot(
                            config,
                            expected_signed_out,
                            instance,
                            expected_scope,
                            &doc,
                            stderr_email,
                            tier_probe,
                        )
                        .await
                    {
                        None => QuotaChannelOutcome::StaleIdentity,
                        Some((next_expected, normalized))
                            if crate::quota_snapshot::complete(&normalized) =>
                        {
                            QuotaChannelOutcome::Complete {
                                expected: next_expected,
                                usage: normalized,
                            }
                        }
                        Some((next_expected, _)) => QuotaChannelOutcome::Incomplete {
                            expected: next_expected,
                            expected_signed_out,
                        },
                    },
                    Err(err) => {
                        let is_401 = err
                            .downcast_ref::<super::ApiError>()
                            .is_some_and(|e| e.code == 401);
                        if is_401 {
                            QuotaChannelOutcome::Unauthenticated {
                                expected: expected_scope.to_owned(),
                                error: err,
                            }
                        } else {
                            let cli_unsupported =
                                err.downcast_ref::<CliUsageUnsupportedError>().is_some();
                            QuotaChannelOutcome::Failed {
                                expected: expected_scope.to_owned(),
                                expected_signed_out,
                                error: err,
                                cli_unsupported,
                            }
                        }
                    }
                }
            }
            QuotaChannel::Tui => match self.quota_tui.read(config, expected_scope).await {
                Ok(raw) => match self
                    .apply_tui_usage_snapshot(
                        config,
                        instance,
                        expected_scope,
                        &raw,
                        tier_probe,
                    )
                    .await
                {
                    None => QuotaChannelOutcome::StaleIdentity,
                    Some((next_expected, normalized))
                        if crate::quota_snapshot::complete(&normalized) =>
                    {
                        QuotaChannelOutcome::Complete {
                            expected: next_expected,
                            usage: normalized,
                        }
                    }
                    Some((next_expected, _)) => QuotaChannelOutcome::Incomplete {
                        expected: next_expected,
                        // TUI 回调已验证当前实例邮箱并解除 signed_out，后续 CLI 兜底须按已登录态核对。
                        expected_signed_out: false,
                    },
                },
                Err(err) => {
                    let is_401 = err
                        .downcast_ref::<super::ApiError>()
                        .is_some_and(|e| e.code == 401);
                    if is_401 {
                        QuotaChannelOutcome::Unauthenticated {
                            expected: expected_scope.to_owned(),
                            error: err,
                        }
                    } else {
                        QuotaChannelOutcome::Failed {
                            expected: expected_scope.to_owned(),
                            expected_signed_out,
                            error: err,
                            cli_unsupported: false,
                        }
                    }
                }
            },
        }
    }

    async fn apply_cli_usage_snapshot(
        self: &Arc<Self>,
        config: &EnvConfig,
        expected_signed_out: bool,
        instance: &str,
        scope: &str,
        doc: &Value,
        stderr_email: Option<String>,
        tier_probe: &mut Option<(String, Instant)>,
    ) -> Option<(String, Value)> {
        if self.quota_identity(config).await.scope != *scope {
            return None;
        }
        let mut normalized = normalize_cli_usage(doc, now_ms(), config.is_local());
        if !crate::quota_snapshot::complete(&normalized) {
            return Some((scope.to_owned(), Value::Null));
        }
        let current = if stderr_email.is_some() || expected_signed_out {
            let (updated, scope_matched) = self
                .observe_quota_identity(
                    config,
                    Some((scope, stderr_email.clone(), None, false)),
                )
                .await;
            if !scope_matched
                || updated.signed_out
                || (stderr_email.is_some() && updated.email != stderr_email)
                || (stderr_email.is_none() && updated.scope != *scope)
            {
                return None;
            }
            updated
        } else {
            let current = self.quota_identity(config).await;
            if current.scope != *scope {
                return None;
            }
            current
        };
        let expected = self
            .ensure_quota_tier_synced(config, instance, &current, tier_probe)
            .await;
        if !config.is_local()
            && let Some(tz) = native_wsl_time_zone(config).await
        {
            normalized["timeZone"] = json!(tz);
        }
        Some((expected, normalized))
    }

    async fn ensure_quota_tier_synced(
        self: &Arc<Self>,
        config: &EnvConfig,
        instance: &str,
        renewed: &Identity,
        tier_probe: &mut Option<(String, Instant)>,
    ) -> String {
        let mut expected = renewed.scope.clone();
        // 用户明确要求通过两个官方通道分别补齐账号和版本：
        // - 首次缺等级时同步补齐一次，确保首次弹窗即展示完整等级；
        // - 已有等级但距上次自然更新超过 24 小时定期复核周期时，先继续返回已有等级不阻塞展示，并在后台静默复核更新。
        if renewed.tier().is_none() {
            let in_cooldown = tier_probe.as_ref().is_some_and(|(probed_scope, at)| {
                probed_scope == &expected && at.elapsed() < TIER_PROBE_RETRY
            });
            if !in_cooldown {
                *tier_probe = Some((expected.clone(), Instant::now()));
                match probe_quota_tier_acp(config).await {
                    Ok((acp_email, Some(acp_tier))) => {
                        let email_compatible = renewed.email.is_none()
                            || acp_email
                                .as_ref()
                                .is_none_or(|who| Some(who) == renewed.email.as_ref());
                        if email_compatible {
                            let (updated, scope_matched) = self
                                .observe_quota_identity(
                                    config,
                                    Some((
                                        &expected,
                                        acp_email.clone(),
                                        Some(acp_tier.as_str()),
                                        false,
                                    )),
                                )
                                .await;
                            // 必须以原子锁内 `scope_matched == true` 为前置，防止未确认邮箱态在 15s ACP 探测窗口内
                            // 外部并发切至新账号 B 后误将 `expected` 改写为 B 的 scope 并发布旧账号 A 的额度。
                            let still_same_identity = scope_matched
                                && !updated.signed_out
                                && if let Some(ref confirmed) = renewed.email {
                                    updated.scope == expected
                                        && updated.email.as_ref() == Some(confirmed)
                                } else if let Some(ref discovered) = acp_email {
                                    updated.email.as_ref() == Some(discovered)
                                } else {
                                    updated.scope == expected
                                };
                            if still_same_identity {
                                expected = updated.scope;
                            }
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
                *tier_probe = Some((expected.clone(), Instant::now()));
                self.spawn_tier_revalidate(config, &expected, renewed.email.clone(), false)
                    .await;
            }
        }
        expected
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
        let now = now_ms();
        let usage_observed_at = usage["observedAtMs"].as_u64().unwrap_or(0);
        // AGY 转录未逐调用标注账号；跨越已知换号/退出时间的窗口不拿旧账号消耗推算新账号额度。
        // 仅跳过已过重置时间的过期窗口；TUI 瞬时超时导致的 historical=true 不应冻结当前活跃窗口的本地消耗统计。
        let all_unexpired: Vec<ActiveWindowSpec> = collect_active_windows(usage)
            .into_iter()
            .filter(|s| s.end_ms > now)
            .collect();
        let mut specs = Vec::with_capacity(all_unexpired.len());
        let mut filtered_windows = Vec::new();
        for spec in all_unexpired {
            if spec.start_ms >= owner.changed_at {
                specs.push(spec);
            } else {
                filtered_windows.push(format!("{}:{}", spec.group_id, spec.window_key));
            }
        }
        let windows_sig = serialize_window_specs(&specs);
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
                    && cached.usage_observed_at == usage_observed_at
                    && cached.checked.elapsed() < local_quota_cache_cooldown(cached)
            });
        if specs.is_empty() {
            if !filtered_windows.is_empty() && allow_probe && !recent {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_local_windows_filtered",
                    json!({
                        "instanceId": instance,
                        "isWsl": !config.is_local(),
                        "changedReason": owner.changed_reason.map(|reason| reason.as_str()),
                        "windows": filtered_windows,
                        "remainingCount": 0,
                    }),
                );
                self.local_quota_cache.lock().await.insert(
                    instance,
                    CachedLocalQuotaMetrics {
                        config: config.clone(),
                        scope: scope.to_owned(),
                        checked: Instant::now(),
                        windows: windows_sig,
                        usage_observed_at,
                        succeeded: true,
                        retained: None,
                    },
                );
            }
            return Value::Null;
        }
        if recent || !allow_probe {
            return self
                .cached_local_quota_usage(config, owner, usage)
                .await
                .unwrap_or(Value::Null);
        }
        if !filtered_windows.is_empty() {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.quota_local_windows_filtered",
                json!({
                    "instanceId": instance,
                    "isWsl": !config.is_local(),
                    "changedReason": owner.changed_reason.map(|reason| reason.as_str()),
                    "windows": filtered_windows,
                    "remainingCount": specs.len(),
                }),
            );
        }
        // 与 session_metrics 统一复用 resolve_gemini_root，避免 WSL 冷启动未缓存 $HOME 时硬猜 /home/<user> 错位。
        let outcome = if let Some(gemini_root) = self.resolve_gemini_root(config).await {
            // 公开价格表由 public_prices.rs 统一下载与缓存，与 Claude 额度详情、会话费用共用同一份。
            let prices = crate::public_prices::load(&self.directory).await;
            let scan_now = now_ms();
            let specs_for_scan = specs.clone();
            tokio::task::spawn_blocking(move || {
                scan_local_transcript_windows_detailed(&gemini_root, &specs_for_scan, &prices, scan_now)
            })
            .await
            .unwrap_or_else(|_| LocalScanOutcome {
                metrics: Value::Null,
                failure_reason: Some("scan_task_failed"),
                incomplete_windows: Vec::new(),
            })
        } else {
            LocalScanOutcome {
                metrics: Value::Null,
                failure_reason: Some("gemini_root_missing"),
                incomplete_windows: Vec::new(),
            }
        };
        if let Some(reason) = outcome.failure_reason {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.quota_local_scan_failed",
                json!({
                    "instanceId": instance,
                    "isWsl": !config.is_local(),
                    "reason": reason,
                    "windowCount": specs.len(),
                }),
            );
        }
        if !outcome.incomplete_windows.is_empty() {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.quota_local_windows_incomplete",
                json!({
                    "instanceId": instance,
                    "isWsl": !config.is_local(),
                    "windows": outcome.incomplete_windows,
                }),
            );
        }
        let metrics = outcome.metrics;
        let succeeded = outcome.failure_reason.is_none()
            && metrics.as_object().is_some_and(|map| !map.is_empty());
        let mut cache = self.local_quota_cache.lock().await;
        let retained = if succeeded {
            Some((now_ms(), metrics.clone()))
        } else {
            cache
                .get(&instance)
                .filter(|c| c.config == *config && &c.scope == scope && c.windows == windows_sig)
                .and_then(|c| c.retained.as_ref())
                .filter(|(collected, _)| within_retention(Some(*collected)))
                .cloned()
        };
        cache.insert(
            instance,
            CachedLocalQuotaMetrics {
                config: config.clone(),
                scope: scope.to_owned(),
                checked: Instant::now(),
                windows: windows_sig,
                usage_observed_at,
                succeeded,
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
        // 与 local_quota_usage 共用活跃窗口过滤，确保单窗口过期时两处 windows_sig 一致，避免缓存恒未命中。
        let specs = active_local_window_specs(usage, owner.changed_at, now_ms());
        if specs.is_empty() {
            return None;
        }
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
        super::acp::AcpClient::spawn_helper(config, &home_cwd, "~", None, false, None).await?;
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
    // 登记到命令结束：`agy update` 看到有进程在运行就让路；登记不加锁、不等待，不会拖住这次查询。
    let _lease = super::agy_update::lease_helper(config);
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
    // 用户要求模型与 usage 额度兜底等非交互查询全程无闪窗，同时显式禁用 CLI 自动更新防止衍生弹窗；
    // 额度 TUI 的无窗口入口独立维护于 quota_tui.rs。
    if config.is_local() {
        let mut cmd = crate::process::hidden_tokio_command(&config.executable);
        cmd.env(
            super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV,
            super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
        );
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
            "export AGY_CLI_DISABLE_AUTO_UPDATE=true; exec \"$@\"",
            "--",
            &config.executable,
        ]);
        Ok(cmd)
    }
}

/// 识别 `agy` 启动初期固定打印的登录前 glog 告警行（如 `W1204 12:52:39 ... error getting token source: You are not logged into Antigravity.`），
/// 避免在已登录账号遇到偶发 503/网络断线时将该启动噪声误判为 401 登出并清空持久化快照。
fn is_glog_boot_token_warning(line: &str) -> bool {
    let trimmed = line.trim();
    let bytes = trimmed.as_bytes();
    bytes.len() >= 6
        && bytes[0] == b'W'
        && bytes[1..5].iter().all(u8::is_ascii_digit)
        && bytes[5] == b' '
        && trimmed
            .to_ascii_lowercase()
            .contains("error getting token source:")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QuotaChannel {
    Cli,
    Tui,
}

impl QuotaChannel {
    fn fallback(self) -> Self {
        match self {
            Self::Cli => Self::Tui,
            Self::Tui => Self::Cli,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cli => "usage",
            Self::Tui => "TUI",
        }
    }
}

enum QuotaChannelOutcome {
    Complete {
        expected: String,
        usage: Value,
    },
    StaleIdentity,
    Unauthenticated {
        expected: String,
        error: anyhow::Error,
    },
    Incomplete {
        expected: String,
        expected_signed_out: bool,
    },
    Failed {
        expected: String,
        expected_signed_out: bool,
        error: anyhow::Error,
        cli_unsupported: bool,
    },
}

/// 单一权威的 `agy usage --json` 结构化错误提取器，由 `is_cli_usage_unauthenticated` 与
/// `cli_usage_json_error_detail` 共用，杜绝两处 JSON 指针口径漂移。
struct CliUsageErrorFields<'a> {
    status: Option<&'a str>,
    explicit_codes: Vec<&'a Value>,
    messages: Vec<&'a str>,
}

fn extract_cli_usage_error_fields(doc: &Value) -> CliUsageErrorFields<'_> {
    let status = doc
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let explicit_codes = [
        doc.pointer("/error/code"),
        doc.pointer("/error/status"),
        doc.pointer("/command/error/code"),
        doc.pointer("/command/error/status"),
    ]
    .into_iter()
    .flatten()
    .filter(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty()))
    .collect();
    let messages = [
        doc.pointer("/error/message"),
        doc.get("error"),
        doc.get("message"),
        doc.pointer("/command/error/message"),
        doc.pointer("/command/error"),
        doc.get("response"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .collect();
    CliUsageErrorFields {
        status,
        explicit_codes,
        messages,
    }
}

fn is_unauthenticated_message(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged into antigravity")
        || lower.contains("authentication required")
        || lower.contains("unauthenticated")
}

fn is_unauthenticated_code_value(code: &Value) -> bool {
    if code.as_i64() == Some(401) || code.as_u64() == Some(401) {
        return true;
    }
    code.as_str().is_some_and(|raw| {
        let trimmed = raw.trim();
        trimmed == "401"
            || trimmed.eq_ignore_ascii_case("UNAUTHENTICATED")
            || trimmed.eq_ignore_ascii_case("AUTHENTICATION_REQUIRED")
    })
}

fn is_cli_usage_unauthenticated(doc: Option<&Value>, stderr: &str, exited_ok: bool) -> bool {
    if let Some(value) = doc {
        if value["status"] == "SUCCESS" && exited_ok {
            return false;
        }
        if value["status"] != "SUCCESS" {
            let fields = extract_cli_usage_error_fields(value);
            if fields
                .explicit_codes
                .iter()
                .copied()
                .chain(value.get("status"))
                .any(is_unauthenticated_code_value)
            {
                return true;
            }
            if fields.messages.iter().any(|msg| is_unauthenticated_message(msg)) {
                return true;
            }
            // 仅当 stdout 包含明确的非 401 结构化错误详情（非空错误码或错误消息，而非裸 `{"status":"ERROR"}`）时，
            // 才短路 stderr 鉴权检查，防止启动前告警覆盖结构化 503，同时不放过裸错误体 + stderr 401。
            if fields.status.is_some()
                && (!fields.explicit_codes.is_empty() || !fields.messages.is_empty())
            {
                return false;
            }
        }
    }
    // 到达此处说明未获得成功的 `SUCCESS` JSON，且无非 401 的结构化错误详情；
    // 无论进程退出码是否为 0（例如退出码 0 输出裸 `{"status":"ERROR"}` 或 `{}`），均核查过滤后的 stderr。
    let lines: Vec<&str> = stderr.lines().collect();
    // 丢弃最后一个 OAuth 成功认证行及之前的内容：若本次进程已完成 OAuth 认证，后续错误必不是未登录。
    let start_idx = lines
        .iter()
        .rposition(|line| super::quota_identity::authenticated_email(line).is_some())
        .map_or(0, |idx| idx + 1);
    for line in &lines[start_idx..] {
        if is_glog_boot_token_warning(line) {
            continue;
        }
        if is_unauthenticated_message(line) {
            return true;
        }
    }
    false
}

/// `agy usage` 子命令的最低 agy 版本：官方参考实现（T3 Code）以 1.5.22 为下限，更早的版本没有这个子命令。
const CLI_USAGE_MIN_VERSION: &str = "1.5.22";

#[derive(Debug)]
struct CliUsageUnsupportedError;

impl std::fmt::Display for CliUsageUnsupportedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "当前 Antigravity CLI 不支持 `agy usage`（需要 {CLI_USAGE_MIN_VERSION} 及以上），请升级后重试"
        )
    }
}

impl std::error::Error for CliUsageUnsupportedError {}

/// 旧版 agy 不认识 `usage` 子命令时，stderr 形如 `unexpected argument "usage"`。
fn cli_usage_subcommand_unsupported(stderr: &str) -> bool {
    stderr.contains("unexpected argument \"usage\"")
}

/// 从 `agy usage --json` 失败时的 stderr 提取脱敏、有界（最多 200 字符）的单行诊断摘要，
/// 优先跳过常规 glog Info 日志并屏蔽常见凭据前缀，避免仅报退出码难以排障。
fn cli_usage_stderr_summary(stderr: &str) -> Option<String> {
    let mut fallback: Option<&str> = None;
    let mut chosen: Option<&str> = None;
    for raw in stderr.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        fallback = Some(line);
        let bytes = line.as_bytes();
        let is_glog_info = bytes.len() >= 6
            && bytes[0] == b'I'
            && bytes[1..5].iter().all(u8::is_ascii_digit)
            && bytes[5] == b' ';
        if !is_glog_info {
            chosen = Some(line);
        }
    }
    let picked = chosen.or(fallback)?;
    let cleaned: String = picked
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let redacted = redact_stderr_tokens(cleaned.trim());
    if redacted.is_empty() {
        return None;
    }
    let truncated: String = if redacted.chars().count() > 200 {
        format!("{}…", redacted.chars().take(199).collect::<String>())
    } else {
        redacted
    };
    Some(truncated)
}

fn is_redaction_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_redaction_value_end(b: u8) -> bool {
    b.is_ascii_whitespace() || matches!(b, b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b'&')
}

fn is_auth_scheme_word(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "bearer"
            | "basic"
            | "oauth"
            | "digest"
            | "sapisidhash"
            | "negotiate"
            | "hoba"
            | "token"
            | "apikey"
            | "aws4-hmac-sha256"
    )
}

fn starts_with_bearer_space(mut bytes: &[u8]) -> bool {
    while let Some((&first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes.len() > 7 && bytes[..6].eq_ignore_ascii_case(b"bearer") && matches!(bytes[6], b' ' | b'\t')
}

/// 扫描敏感值的包裹定界符：支持普通引号（`"..."` / `'...'`）、方括号（`[...]`）
/// 以及 Go `%q`/嵌套 JSON 中的转义引号（`\"...\"` / `\'...\'`）。
/// 返回 `(open_delim, inner_start, inner_end, close_delim, next_index)`，全程按字节操作避免多字节 UTF-8 切片 panic。
fn scan_secret_envelope(
    bytes: &[u8],
    start: usize,
) -> Option<(&'static str, usize, usize, Option<&'static str>, usize)> {
    if start >= bytes.len() {
        return None;
    }
    if bytes[start] == b'\\' && start + 1 < bytes.len() && matches!(bytes[start + 1], b'"' | b'\'') {
        let quote = bytes[start + 1];
        let (open_str, close_str, raw_close) = if quote == b'"' {
            ("\\\"", "\\\"", "\"")
        } else {
            ("\\'", "\\'", "'")
        };
        let mut j = start + 2;
        while j < bytes.len() {
            if bytes[j] == b'\\' {
                let mut k = 1;
                while j + k < bytes.len() && bytes[j + k] == b'\\' {
                    k += 1;
                }
                if j + k < bytes.len() && bytes[j + k] == quote {
                    match k % 4 {
                        // 1, 5, ... 个反斜杠 + quote：外层 `%q` 对内层闭合引号的转义（前可含偶数个字面 `\\`）
                        1 => {
                            return Some((
                                open_str,
                                start + 2,
                                j + k - 1,
                                Some(close_str),
                                j + k + 1,
                            ));
                        }
                        // 3, 7, ... 个反斜杠 + quote：内层转义引号 `\"`（`%q` 编码为 `\\\"`），尚未闭合
                        3 => {
                            j += k + 1;
                            continue;
                        }
                        // 偶数个反斜杠 + quote：按外层裸引号闭合
                        _ => {
                            return Some((
                                open_str,
                                start + 2,
                                j + k,
                                Some(raw_close),
                                j + k + 1,
                            ));
                        }
                    }
                }
                j += k;
                continue;
            }
            if bytes[j] == quote {
                return Some((open_str, start + 2, j, Some(raw_close), j + 1));
            }
            j += 1;
        }
        return Some((open_str, start + 2, bytes.len(), None, bytes.len()));
    }
    let (open_str, close_byte, close_str) = match bytes[start] {
        b'"' => ("\"", b'"', "\""),
        b'\'' => ("'", b'\'', "'"),
        b'[' => ("[", b']', "]"),
        _ => return None,
    };
    let mut j = start + 1;
    while j < bytes.len() {
        if (close_byte == b'"' || close_byte == b'\'') && bytes[j] == b'\\' && j + 1 < bytes.len() {
            j += 2;
            continue;
        }
        if bytes[j] == close_byte {
            return Some((open_str, start + 1, j, Some(close_str), j + 1));
        }
        j += 1;
    }
    Some((open_str, start + 1, bytes.len(), None, bytes.len()))
}

/// 单遍字符/词法级凭据脱敏器（线性 O(n)、纯字节前缀比较避免 UTF-8 切片 panic）：
/// 1) 任意位置擦除 Google 凭据前缀（`AIza`、`ya29.`、`1//`）；
/// 2) 擦除独立 `Bearer <token>`（支持裸值、引号及 Go `%q` 转义引号）；
/// 3) 按敏感键 + 分隔符（`:`/`=`）结构化擦除引号/转义引号/方括号包裹整值或裸值（含双段 HTTP 认证方案），
///    同时保留外围诊断上下文（如主机名、状态码、超时原因），不误伤普通英文词。
fn redact_stderr_tokens(input: &str) -> String {
    const SENSITIVE_KEYS: &[(&str, bool)] = &[
        ("proxy-authorization", false),
        ("x-goog-api-key", false),
        ("authorization", false),
        ("refresh_token", false),
        ("client_secret", false),
        ("access_token", false),
        ("set-cookie", false),
        ("x-api-key", false),
        ("id_token", false),
        ("api_key", false),
        ("apikey", false),
        ("cookie", false),
        ("token", true),
        ("key", true),
    ];

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // 1) 无条件识别 Google API Key / OAuth Access / Refresh Token 前缀。
        let rest_bytes = &bytes[i..];
        let direct_prefix = rest_bytes.starts_with(b"AIza")
            || rest_bytes.starts_with(b"ya29.")
            || (rest_bytes.starts_with(b"1//")
                && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric()));
        if direct_prefix {
            let mut j = i;
            while j < bytes.len() && !is_redaction_value_end(bytes[j]) {
                j += input[j..].chars().next().map_or(1, char::len_utf8);
            }
            out.push_str("[REDACTED]");
            i = j;
            continue;
        }

        // 2) 独立 `Bearer <token>`（不依赖是否带 `Authorization:` 前缀）。
        if (i == 0 || !is_redaction_word_byte(bytes[i - 1]))
            && bytes.len() >= i + 6
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && (i + 6 == bytes.len() || !is_redaction_word_byte(bytes[i + 6]))
        {
            let mut ws = i + 6;
            while ws < bytes.len() && matches!(bytes[ws], b' ' | b'\t') {
                ws += 1;
            }
            if ws > i + 6 && ws < bytes.len() {
                if let Some((_, _, _, _, next_i)) = scan_secret_envelope(bytes, ws) {
                    out.push_str("Bearer [REDACTED]");
                    i = next_i;
                    continue;
                } else if !is_redaction_value_end(bytes[ws]) {
                    let mut end = ws;
                    while end < bytes.len() && !is_redaction_value_end(bytes[end]) {
                        end += input[end..].chars().next().map_or(1, char::len_utf8);
                    }
                    out.push_str("Bearer [REDACTED]");
                    i = end;
                    continue;
                }
            }
        }

        // 3) 敏感键（Header / JSON / Go `%q` 转义 JSON / URL Query）+ `:` 或 `=` 分隔符结构化擦除。
        if i == 0 || !is_redaction_word_byte(bytes[i - 1]) {
            let key_was_quoted = i > 0 && matches!(bytes[i - 1], b'"' | b'\'');
            let matched = SENSITIVE_KEYS.iter().find_map(|&(key, require_eq_unless_quoted)| {
                let klen = key.len();
                if bytes.len() >= i + klen
                    && bytes[i..i + klen].eq_ignore_ascii_case(key.as_bytes())
                    && (i + klen == bytes.len() || !is_redaction_word_byte(bytes[i + klen]))
                {
                    Some((klen, require_eq_unless_quoted))
                } else {
                    None
                }
            });
            if let Some((klen, require_eq_unless_quoted)) = matched {
                let mut p = i + klen;
                let mut closed_quote = false;
                if p + 1 < bytes.len()
                    && bytes[p] == b'\\'
                    && matches!(bytes[p + 1], b'"' | b'\'')
                {
                    p += 2;
                    closed_quote = true;
                } else if p < bytes.len() && matches!(bytes[p], b'"' | b'\'') {
                    p += 1;
                    closed_quote = true;
                }
                while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
                    p += 1;
                }
                if p < bytes.len() && matches!(bytes[p], b':' | b'=') {
                    let delim = bytes[p];
                    let delim_allowed = !require_eq_unless_quoted
                        || delim == b'='
                        || (key_was_quoted && closed_quote);
                    if delim_allowed {
                        p += 1;
                        while p < bytes.len() && matches!(bytes[p], b' ' | b'\t') {
                            p += 1;
                        }
                        if p < bytes.len() {
                            if let Some((open_str, inner_start, inner_end, close_str, next_i)) =
                                scan_secret_envelope(bytes, p)
                            {
                                out.push_str(&input[i..p]);
                                out.push_str(open_str);
                                if starts_with_bearer_space(&bytes[inner_start..inner_end]) {
                                    out.push_str("Bearer [REDACTED]");
                                } else {
                                    out.push_str("[REDACTED]");
                                }
                                if let Some(c) = close_str {
                                    out.push_str(c);
                                }
                                i = next_i;
                                continue;
                            } else if !is_redaction_value_end(bytes[p]) {
                                let mut end = p;
                                while end < bytes.len() && !is_redaction_value_end(bytes[end]) {
                                    end += input[end..].chars().next().map_or(1, char::len_utf8);
                                }
                                let first_word = &input[p..end];
                                out.push_str(&input[i..p]);
                                if is_auth_scheme_word(first_word) {
                                    let mut ws = end;
                                    while ws < bytes.len() && matches!(bytes[ws], b' ' | b'\t') {
                                        ws += 1;
                                    }
                                    if ws > end && ws < bytes.len() {
                                        if let Some((_, _, _, _, next_i)) =
                                            scan_secret_envelope(bytes, ws)
                                        {
                                            if first_word.eq_ignore_ascii_case("bearer") {
                                                out.push_str("Bearer [REDACTED]");
                                            } else {
                                                out.push_str("[REDACTED]");
                                            }
                                            i = next_i;
                                            continue;
                                        } else if !is_redaction_value_end(bytes[ws]) {
                                            let mut end2 = ws;
                                            while end2 < bytes.len()
                                                && !is_redaction_value_end(bytes[end2])
                                            {
                                                end2 += input[end2..]
                                                    .chars()
                                                    .next()
                                                    .map_or(1, char::len_utf8);
                                            }
                                            if first_word.eq_ignore_ascii_case("bearer") {
                                                out.push_str("Bearer [REDACTED]");
                                            } else {
                                                out.push_str("[REDACTED]");
                                            }
                                            i = end2;
                                            continue;
                                        }
                                    }
                                }
                                out.push_str("[REDACTED]");
                                i = end;
                                continue;
                            }
                        }
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 有界读取子进程管道并在超限后继续读空至 EOF，防止 OS 管道缓冲区写满导致子进程阻塞在 `write()` 挂满超时。
async fn read_pipe_bounded(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut out = Vec::new();
    let mut overflow = false;
    let mut chunk = [0u8; 4096];
    loop {
        let n = reader.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        let room = limit.saturating_sub(out.len());
        if room > 0 {
            out.extend_from_slice(&chunk[..n.min(room)]);
        }
        if n > room {
            overflow = true;
        }
    }
    Ok((out, overflow))
}

fn cli_usage_json_error_detail(doc: &Value) -> Option<String> {
    let fields = extract_cli_usage_error_fields(doc);
    let status = fields.status?;
    if status.eq_ignore_ascii_case("SUCCESS") {
        return None;
    }
    let detail = fields.messages.first().copied().map(|msg| {
        let cleaned: String = msg
            .chars()
            .map(|ch| if ch.is_control() { ' ' } else { ch })
            .collect();
        let redacted = redact_stderr_tokens(cleaned.trim());
        if redacted.chars().count() > 200 {
            format!("{}…", redacted.chars().take(199).collect::<String>())
        } else {
            redacted
        }
    });
    Some(match detail {
        Some(msg) if !msg.is_empty() => format!("Antigravity usage 返回错误状态（{status}）：{msg}"),
        _ => format!("Antigravity usage 返回错误状态（{status}）"),
    })
}

/// 经目标实例官方无窗口 `agy usage --json` 获取账户额度（1.5.22+ 稳态主通道及 TUI 失败兜底共用）。
/// 用户要求（2026-12-05）：不再回退到 `agy -p "/usage"`，低版本不认识该子命令时以 `CliUsageUnsupportedError` 明确标识。
async fn native_cli_usage(config: &EnvConfig) -> anyhow::Result<(Value, Option<String>)> {
    // 登记到命令结束：`agy update` 看到有进程在运行就让路；登记不加锁、不等待，不会拖住这次查询。
    let _lease = super::agy_update::lease_helper(config);
    let mut cmd = build_isolated_cli_command(config)?;
    cmd.args(["usage", "--json"]);
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("无法启动 Antigravity usage 兜底进程")?;
    // 绑定 Windows Job Object（KILL_ON_JOB_CLOSE），确保超时或取消时连带清理包装器/孙进程，防止管道句柄泄漏挂死。
    #[cfg(windows)]
    let job = super::quota_tui::ProcessJob::attach(child.raw_handle()).ok();
    let outcome = tokio::time::timeout(CLI_USAGE_FALLBACK_TIMEOUT, async {
        let stdout = child
            .stdout
            .take()
            .context("Antigravity usage stdout 不可用")?;
        let stderr = child
            .stderr
            .take()
            .context("Antigravity usage stderr 不可用")?;
        let (out_res, err_res) = tokio::join!(
            read_pipe_bounded(stdout, MAX_CLI_USAGE_OUTPUT as usize),
            read_pipe_bounded(stderr, MAX_CLI_USAGE_STDERR as usize),
        );
        let (stdout_bytes, stdout_overflow) = out_res?;
        let (stderr_bytes, _) = err_res.unwrap_or_default();
        anyhow::ensure!(!stdout_overflow, "Antigravity usage 输出超过大小限制");
        let status = child.wait().await?;
        let success = status.success();
        let stderr_text = String::from_utf8_lossy(&stderr_bytes);
        let stderr_email = stderr_text
            .lines()
            .find_map(super::quota_identity::authenticated_email);
        let text = String::from_utf8_lossy(&stdout_bytes);
        let json_slice = text
            .find('{')
            .map(|idx| &text[idx..])
            .unwrap_or(text.as_ref());
        let doc = serde_json::from_str::<Value>(json_slice.trim());
        // 先判定旧版不支持 `agy usage` 子命令，避免旧版 stderr 夹带登录前告警时被误判为 401 登出。
        if (!success || doc.is_err()) && cli_usage_subcommand_unsupported(&stderr_text) {
            return Err(anyhow::Error::new(CliUsageUnsupportedError));
        }
        if is_cli_usage_unauthenticated(doc.as_ref().ok(), &stderr_text, success) {
            return Err(super::error(401, "Antigravity 当前实例未登录"));
        }
        if !success {
            if let Some(summary) = cli_usage_stderr_summary(&stderr_text) {
                anyhow::bail!("Antigravity usage 进程未成功结束（{status}）：{summary}");
            }
            anyhow::bail!("Antigravity usage 进程未成功结束（{status}）");
        }
        let doc = match doc {
            Ok(doc) => doc,
            Err(parse_err) => {
                if let Some(summary) = cli_usage_stderr_summary(&stderr_text) {
                    return Err(anyhow::Error::new(parse_err)
                        .context(format!("Antigravity usage 输出 JSON 无效（{summary}）")));
                }
                return Err(anyhow::Error::new(parse_err).context("Antigravity usage 输出 JSON 无效"));
            }
        };
        if let Some(err_detail) = cli_usage_json_error_detail(&doc) {
            anyhow::bail!("{err_detail}");
        }
        Ok::<_, anyhow::Error>((doc, stderr_email))
    })
    .await;
    if outcome.is_err() {
        #[cfg(windows)]
        if let Some(ref job) = job {
            job.terminate();
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    outcome.context("Antigravity usage 兜底读取超时")?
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

pub(crate) fn classify_model_group(model: &str) -> Option<&'static str> {
    let mut lower = model.trim().to_ascii_lowercase();
    // 兼容 models/gemini-*、providers/anthropic/*、us.anthropic.claude-* 等路由与 Bedrock 前缀。
    if let Some((_, tail)) = lower.rsplit_once('/') {
        lower = tail.to_owned();
    }
    for prefix in [
        "us.anthropic.",
        "eu.anthropic.",
        "apac.anthropic.",
        "global.anthropic.",
        "anthropic.",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            lower = rest.to_owned();
            break;
        }
    }
    if lower.starts_with("claude-")
        || lower.starts_with("gpt-")
        || lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
    {
        Some("thirdParty")
    } else if lower.starts_with("gemini-") {
        Some("gemini")
    } else {
        // 空模型或未识别内部调用不强行归入 gemini 分组，避免污染整个 Gemini 窗口的金额统计。
        None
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

fn local_quota_cache_cooldown(cached: &CachedLocalQuotaMetrics) -> Duration {
    // 成功扫描按 60 秒缓存；瞬时扫盘失败（如 WSL UNC 冷唤醒或 I/O 失败）以 5 秒作为重扫防抖底限，
    // 兼顾用户手动关闭再展开弹层 5 秒快速恢复，同时由 local_quota_retry_after_ms 控制弹层打开态自动复查间隔为 15 秒。
    if cached.succeeded {
        USAGE_REFRESH
    } else {
        MANUAL_FAILURE_RETRY
    }
}

fn local_quota_retry_after_ms(cached: &CachedLocalQuotaMetrics) -> Option<u64> {
    if cached.succeeded {
        return None;
    }
    FAILURE_RETRY
        .checked_sub(cached.checked.elapsed())
        .map(|remaining| remaining.as_millis().min(u64::MAX as u128) as u64)
        .filter(|&ms| ms > 0)
}

fn quota_cache_cooldown(cached: &CachedQuotaUsage, manual_refresh: bool) -> Duration {
    if cached.failure.is_null() {
        return USAGE_REFRESH;
    }
    if manual_refresh {
        return MANUAL_FAILURE_RETRY;
    }
    if cached.failure["kind"].as_str() == Some("unauthenticated") {
        USAGE_REFRESH
    } else {
        FAILURE_RETRY
    }
}

fn quota_retry_after_ms(cached: &CachedQuotaUsage) -> Option<u64> {
    let cooldown = quota_cache_cooldown(cached, false);
    cooldown
        .checked_sub(cached.checked.elapsed())
        .map(|remaining| remaining.as_millis().min(u64::MAX as u128) as u64)
        .filter(|&ms| ms > 0)
}

fn cached_quota_usage(
    cached: Option<&CachedQuotaUsage>,
    config: &EnvConfig,
    scope: &str,
    manual_refresh: bool,
) -> (bool, Value) {
    let cached = cached.filter(|c| c.config == *config && c.scope == scope);
    let recent =
        cached.is_some_and(|c| c.checked.elapsed() < quota_cache_cooldown(c, manual_refresh));
    // 完整额度观测长期保留，不因超过 72 小时自动丢弃；正常刷新按 60 秒、瞬时失败按短退避重试。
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

fn active_local_window_specs(
    usage: &Value,
    changed_at: u64,
    now: u64,
) -> Vec<ActiveWindowSpec> {
    local_windows(usage, changed_at)
        .into_iter()
        .filter(|s| s.end_ms > now)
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

fn read_bounded_jsonl_line(
    reader: &mut BufReader<std::fs::File>,
    buf: &mut Vec<u8>,
) -> std::io::Result<Option<bool>> {
    buf.clear();
    let mut too_long = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > MAX_TRANSCRIPT_LINE_BYTES {
                let keep = (MAX_TRANSCRIPT_LINE_BYTES + 1)
                    .saturating_sub(buf.len())
                    .min(take);
                buf.extend_from_slice(&available[..keep]);
                reader.consume(take);
                too_long = true;
            } else {
                buf.extend_from_slice(&available[..take]);
                reader.consume(take);
            }
            return Ok(Some(too_long));
        }
        let len = available.len();
        if buf.len() + len > MAX_TRANSCRIPT_LINE_BYTES {
            let keep = (MAX_TRANSCRIPT_LINE_BYTES + 1)
                .saturating_sub(buf.len())
                .min(len);
            buf.extend_from_slice(&available[..keep]);
            reader.consume(len);
            loop {
                let rest = reader.fill_buf()?;
                if rest.is_empty() {
                    break;
                }
                if let Some(nl) = rest.iter().position(|&b| b == b'\n') {
                    reader.consume(nl + 1);
                    break;
                }
                let rlen = rest.len();
                reader.consume(rlen);
            }
            return Ok(Some(true));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.is_empty() {
        Ok(None)
    } else {
        Ok(Some(too_long))
    }
}

fn safe_regular_dir(path: &Path) -> Result<bool, std::io::Error> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(!meta.file_type().is_symlink()
            && meta.is_dir()
            && !crate::claude::local::is_reparse_or_symlink(path)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
fn scan_local_transcript_windows(
    gemini_root: &Path,
    specs: &[ActiveWindowSpec],
    prices: &Value,
    observed_at_ms: u64,
) -> Value {
    scan_local_transcript_windows_detailed(gemini_root, specs, prices, observed_at_ms).metrics
}

fn scan_local_transcript_windows_detailed(
    gemini_root: &Path,
    specs: &[ActiveWindowSpec],
    prices: &Value,
    observed_at_ms: u64,
) -> LocalScanOutcome {
    if !gemini_root.is_absolute()
        || specs.is_empty()
        || !safe_regular_dir(gemini_root).unwrap_or(false)
    {
        return LocalScanOutcome {
            metrics: Value::Null,
            failure_reason: if specs.is_empty() {
                None
            } else {
                Some("invalid_gemini_root")
            },
            incomplete_windows: Vec::new(),
        };
    }
    let earliest_start = specs.iter().map(|s| s.start_ms).min().unwrap_or(0);

    // 1. 先跨三个产品目录按 conv_id 选出最新有效转录文件，再统一扫描：
    //    避免旧/空的 antigravity 目录提前抢注 seen_convs 导致活跃 antigravity-cli 转录被丢弃；
    //    全程核对中间目录与文件均非符号链接或 Windows Junction，严格区分 NotFound 与 I/O 错误，绝不伪造 0。
    let mut best_files: HashMap<String, (PathBuf, u64)> = HashMap::new();
    let mut had_io_error = false;
    for product_dir in ["antigravity", "antigravity-cli", "antigravity-ide"] {
        let product_path = gemini_root.join(product_dir);
        match safe_regular_dir(&product_path) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => {
                had_io_error = true;
                continue;
            }
        }
        let brain_dir = product_path.join("brain");
        match safe_regular_dir(&brain_dir) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => {
                had_io_error = true;
                continue;
            }
        }
        let entries = match std::fs::read_dir(&brain_dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                had_io_error = true;
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                had_io_error = true;
                continue;
            };
            let conv_id = entry.file_name().to_string_lossy().into_owned();
            if !local_store::valid_native_id(&conv_id) {
                continue;
            }
            let conv_dir = entry.path();
            match safe_regular_dir(&conv_dir) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => {
                    had_io_error = true;
                    continue;
                }
            }
            let sys_dir = conv_dir.join(".system_generated");
            match safe_regular_dir(&sys_dir) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => {
                    had_io_error = true;
                    continue;
                }
            }
            let logs_dir = sys_dir.join("logs");
            match safe_regular_dir(&logs_dir) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => {
                    had_io_error = true;
                    continue;
                }
            }
            for filename in ["transcript_full.jsonl", "transcript.jsonl"] {
                let candidate = logs_dir.join(filename);
                let meta = match std::fs::symlink_metadata(&candidate) {
                    Ok(meta) => meta,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        had_io_error = true;
                        continue;
                    }
                };
                if meta.file_type().is_symlink()
                    || !meta.is_file()
                    || meta.len() == 0
                    || crate::claude::local::is_reparse_or_symlink(&candidate)
                {
                    continue;
                }
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .unwrap_or(0);
                // 同目录优先 transcript_full.jsonl；跨目录取最新 mtime，避免旧副本盖住活跃转录。
                let replace = best_files
                    .get(&conv_id)
                    .is_none_or(|(_, prev_mtime)| mtime_ms > *prev_mtime);
                if replace {
                    best_files.insert(conv_id.clone(), (candidate, mtime_ms));
                }
                break;
            }
        }
    }
    if had_io_error {
        return LocalScanOutcome {
            metrics: Value::Null,
            failure_reason: Some("directory_io_error"),
            incomplete_windows: Vec::new(),
        };
    }

    #[derive(Default)]
    struct Accumulator {
        tokens: u64,
        cost_usd: f64,
        missing_price: bool,
        incomplete: bool,
    }

    struct ObservedCall {
        ts_ms: u64,
        group_id: &'static str,
        step_tokens: u64,
        step_cost: Option<f64>,
    }

    enum CallEntry {
        Valid(ObservedCall),
        Invalid { ts_ms: u64 },
    }

    let mut acc: Vec<Accumulator> = specs.iter().map(|_| Accumulator::default()).collect();
    let mut line_buf = Vec::new();
    for (path, mtime_ms) in best_files.into_values() {
        // 文件最后修改时间早于最早活跃窗口起点时直接跳过，不读取正文。
        if mtime_ms > 0 && mtime_ms < earliest_start {
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            return LocalScanOutcome {
                metrics: Value::Null,
                failure_reason: Some("transcript_open_failed"),
                incomplete_windows: Vec::new(),
            };
        };
        let mut reader = BufReader::new(file);
        // 同一会话内按 (branch_generation, step_index) 去重：
        // - 同分支重复写出的同一步（流式补全/状态刷新）仅按更新时间戳/更大值覆盖，绝不双算，
        //   且先落盘的不完整流式半行可被同 step_index 后续完整行治愈，不再误杀整个活跃窗口；
        // - 发生 /rewind 时推进 branch_generation，保留回退前已实际消耗的物理 API 调用且不与新分支复用步号碰撞；
        // - 损坏行或超长行按时间上界 file_bad_at_ms 仅隔离受影响窗口，不让历史旧坏行毒化今日活跃 5h 窗口。
        let mut active_steps: BTreeMap<u64, Option<u64>> = BTreeMap::new();
        let mut branch_generation = 0u64;
        let mut calls: BTreeMap<(u64, u64), CallEntry> = BTreeMap::new();
        let mut line_idx = 0u64;
        let mut bad_pending = false;
        let mut file_bad_at_ms = 0u64;
        loop {
            let too_long = match read_bounded_jsonl_line(&mut reader, &mut line_buf) {
                Ok(Some(too_long)) => too_long,
                Ok(None) => break,
                Err(_) => {
                    return LocalScanOutcome {
                        metrics: Value::Null,
                        failure_reason: Some("transcript_read_failed"),
                        incomplete_windows: Vec::new(),
                    };
                }
            };
            line_idx += 1;
            let contains_bytes = |needle: &[u8]| line_buf.windows(needle.len()).any(|w| w == needle);
            if too_long {
                // 在完整已读缓冲内检查：若超长行属于 PLANNER_RESPONSE / CHECKPOINT / USER_INPUT（或无法排除），
                // 标记坏行待结算时间上界，避免漏算用量或破坏 /rewind 分支切分。
                let is_benign_non_usage = !contains_bytes(b"PLANNER_RESPONSE")
                    && !contains_bytes(b"CHECKPOINT")
                    && !contains_bytes(b"USER_INPUT")
                    && (contains_bytes(b"\"GENERIC\"") || contains_bytes(b"\"SYSTEM_MESSAGE\""));
                if !is_benign_non_usage {
                    bad_pending = true;
                }
                continue;
            }
            let has_user = contains_bytes(b"USER_INPUT");
            let has_planner = contains_bytes(b"PLANNER_RESPONSE");
            let has_checkpoint = contains_bytes(b"CHECKPOINT");
            if !has_user && !has_planner && !has_checkpoint {
                if bad_pending
                    && contains_bytes(b"created_at")
                    && let Ok(row) = serde_json::from_slice::<Value>(&line_buf)
                    && let Some(ts) = row["created_at"]
                        .as_str()
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                        .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                        .filter(|&ms| ms > 0)
                {
                    file_bad_at_ms = file_bad_at_ms.max(ts);
                    bad_pending = false;
                }
                continue;
            }
            let Ok(row) = serde_json::from_slice::<Value>(&line_buf) else {
                if has_planner || has_checkpoint || has_user {
                    bad_pending = true;
                }
                continue;
            };
            let parsed_ts_ms = row["created_at"]
                .as_str()
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
                .filter(|&ms| ms > 0);
            if bad_pending && let Some(ts) = parsed_ts_ms {
                file_bad_at_ms = file_bad_at_ms.max(ts);
                bad_pending = false;
            }
            let row_type = row["type"].as_str().unwrap_or("");
            if row_type == "USER_INPUT" {
                let Some(step) = row["step_index"].as_u64() else {
                    continue;
                };
                if let Some((_, &existing_ts)) = active_steps.range(step..).next()
                    && local_store::is_user_input_rewind(step, existing_ts, parsed_ts_ms)
                {
                    branch_generation += 1;
                    active_steps.split_off(&step);
                }
                active_steps.insert(step, parsed_ts_ms);
                continue;
            }
            let is_billable_checkpoint =
                row_type == "CHECKPOINT" && row["status"].as_str() == Some("DONE");
            if row_type != "PLANNER_RESPONSE" && !is_billable_checkpoint {
                continue;
            }
            if let Some(step) = row["step_index"].as_u64() {
                active_steps.entry(step).or_insert(parsed_ts_ms);
            }
            let has_any_token_field = row.get("input_tokens").is_some()
                || row.get("cache_read_tokens").is_some()
                || row.get("output_tokens").is_some();
            if !has_any_token_field {
                continue;
            }
            // 携带计费 token 字段却缺失或为零纪元占位 created_at 时不得静默丢弃，标记坏行待结算时间上界。
            let Some(ts_ms) = parsed_ts_ms else {
                bad_pending = true;
                continue;
            };
            if ts_ms < earliest_start || ts_ms > observed_at_ms.saturating_add(30_000) {
                continue;
            }
            // 一旦出现用量字段，要求 input_tokens 与 output_tokens 为合法非负整数（cache_read_tokens 允许省略/null 视为 0），
            // 缺失或非法类型若带 step_index 则按同 key 暂记为 Invalid（可被后续同 step_index 完整行治愈），
            // 无 step_index 无法去重时直接推进 file_bad_at_ms，绝不静默补零。
            let parse_opt_zero = |key: &str| -> Option<u64> {
                match row.get(key) {
                    None | Some(Value::Null) => Some(0),
                    Some(v) => v.as_u64(),
                }
            };
            let step_index_opt = row["step_index"].as_u64();
            let (Some(uncached_in), Some(cache_read), Some(out)) = (
                row.get("input_tokens").and_then(Value::as_u64),
                parse_opt_zero("cache_read_tokens"),
                row.get("output_tokens").and_then(Value::as_u64),
            ) else {
                if let Some(step) = step_index_opt {
                    let call_key = (branch_generation, step);
                    let should_mark_invalid = match calls.get(&call_key) {
                        None => true,
                        Some(CallEntry::Invalid { ts_ms: prev_ts }) => ts_ms >= *prev_ts,
                        Some(CallEntry::Valid(prev)) => ts_ms > prev.ts_ms,
                    };
                    if should_mark_invalid {
                        calls.insert(call_key, CallEntry::Invalid { ts_ms });
                    }
                } else {
                    file_bad_at_ms = file_bad_at_ms.max(ts_ms);
                }
                continue;
            };
            let step_tokens = uncached_in.saturating_add(cache_read).saturating_add(out);
            if step_tokens == 0 {
                continue;
            }
            let model_raw = row["model"].as_str().unwrap_or("");
            let (base_model, _) = local_store::split_model_effort(model_raw.trim());
            let Some(group_id) = classify_model_group(&base_model) else {
                continue;
            };
            let reasoning = row
                .get("thinking_tokens")
                .or_else(|| row.get("thought_tokens"))
                .and_then(Value::as_u64);
            let step_cost = estimate_step_cost_usd(
                prices,
                &base_model,
                uncached_in,
                cache_read,
                out,
                reasoning,
            );
            let call_key = match step_index_opt {
                Some(step) => (branch_generation, step),
                None => (u64::MAX, line_idx),
            };
            let replace_call = match calls.get(&call_key) {
                None => true,
                Some(CallEntry::Invalid { .. }) => true,
                Some(CallEntry::Valid(prev)) => {
                    ts_ms > prev.ts_ms || (ts_ms == prev.ts_ms && step_tokens >= prev.step_tokens)
                }
            };
            if replace_call {
                calls.insert(
                    call_key,
                    CallEntry::Valid(ObservedCall {
                        ts_ms,
                        group_id,
                        step_tokens,
                        step_cost,
                    }),
                );
            }
        }
        if bad_pending {
            file_bad_at_ms = file_bad_at_ms.max(if mtime_ms > 0 { mtime_ms } else { observed_at_ms });
        }
        for entry in calls.values() {
            if let CallEntry::Invalid { ts_ms } = entry {
                file_bad_at_ms = file_bad_at_ms.max(*ts_ms);
            }
        }
        if file_bad_at_ms > 0 {
            for (idx, spec) in specs.iter().enumerate() {
                if spec.start_ms <= file_bad_at_ms {
                    acc[idx].incomplete = true;
                }
            }
        }
        for entry in calls.into_values() {
            let CallEntry::Valid(call) = entry else {
                continue;
            };
            for (idx, spec) in specs.iter().enumerate() {
                if spec.group_id == call.group_id
                    && call.ts_ms >= spec.start_ms
                    && call.ts_ms <= spec.end_ms
                {
                    acc[idx].tokens = acc[idx].tokens.saturating_add(call.step_tokens);
                    match call.step_cost {
                        Some(cost) => acc[idx].cost_usd += cost,
                        None => acc[idx].missing_price = true,
                    }
                }
            }
        }
    }

    let mut out = serde_json::Map::new();
    let mut incomplete_windows = Vec::new();
    for (idx, spec) in specs.iter().enumerate() {
        let item = &acc[idx];
        if item.incomplete {
            incomplete_windows.push(format!("{}:{}", spec.group_id, spec.window_key));
            continue;
        }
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
    LocalScanOutcome {
        metrics: Value::Object(out),
        failure_reason: None,
        incomplete_windows,
    }
}

fn estimate_step_cost_usd(
    prices: &Value,
    model: &str,
    uncached_input: u64,
    cache_read: u64,
    output: u64,
    reasoning_tokens: Option<u64>,
) -> Option<f64> {
    if model.is_empty() || !prices.is_object() {
        return None;
    }
    // 统一复用公开价格表（三源合并表 + 变体/跨源写法匹配）及动态长上下文阶梯解析。
    // 用户要求（2026-12-03）：子代理调用名带服务标签（如 `gemini-4-hydrogen-tiered`）时按基础型号计价，
    // 不能因一类调用缺价让整个额度窗口只剩 Token；匹配边界见 public_prices::lookup_antigravity。
    let row = crate::public_prices::lookup_antigravity(prices, model)?;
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
        // 对齐 session_metrics_cost.rs：缺缓存读单价时保持未知，绝不回退全价 input_cost_per_token 虚算 10 倍费用。
        let cache_rate = rate("cache_read_input_token_cost")?;
        total += (cache_read as f64) * cache_rate;
    }
    if output > 0 {
        // 对齐 session_metrics_cost.rs：推理单价与输出单价一致时按总输出计价，异价且缺拆分时保持未知。
        let output_rate = rate("output_cost_per_token")?;
        if row.get("output_cost_per_reasoning_token").is_some() {
            let reasoning_rate = rate("output_cost_per_reasoning_token")?;
            if (output_rate - reasoning_rate).abs() <= 1e-15 {
                total += (output as f64) * output_rate;
            } else {
                let reasoning = reasoning_tokens.filter(|count| *count <= output)?;
                total += ((output - reasoning) as f64) * output_rate
                    + (reasoning as f64) * reasoning_rate;
            }
        } else {
            total += (output as f64) * output_rate;
        }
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
        if let Some(value) = line.strip_prefix("__ELVES_TZ__") {
            let value = value.trim();
            environment_present = !value.is_empty();
            if valid_time_zone(value) {
                environment = Some(value.to_owned());
            }
        } else if let Some(value) = line.strip_prefix("__ELVES_DATE__") {
            date_present = !value.trim().is_empty();
        } else if let Some(value) = line.strip_prefix("__ELVES_LOCALTIME__") {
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
            "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acusage-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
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
        // 隔离夹具分别模拟官方 TUI（只返回 email + quota，不含 plan_tier）、官方 ACP（返回 _meta.antigravity.tier、0 行 stderr）
        // 与不可用的 usage 兜底（便于本用例专注验证 TUI 复用与失败退避；usage 兜底成功链路见专用回归测试）。
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"acp\" (\r\n  >>\"%~dp0acusage-calls.txt\" echo acp\r\n  powershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\n  exit /b %ERRORLEVEL%\r\n)\r\nif /I \"%~1\"==\"usage\" (\r\n  exit /b 1\r\n)\r\n>>\"%~dp0starts.txt\" echo start\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake.ps1\"\r\n",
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
        let wait_settled = || {
            let service = service.clone();
            let cfg = cfg.clone();
            async move {
                for _ in 0..80 {
                    let res = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
                    if res["refreshing"] != true {
                        return res;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                panic!("AGY 后台异步刷新未在预期时间内完成")
            }
        };
        let (a, b) = tokio::join!(query(), query());
        let results = [a.unwrap(), b.unwrap()];
        let first = results
            .iter()
            .find(|r| r["refreshing"] == false && r["usage"].is_object())
            .cloned()
            .expect("首次并发请求中应由持锁方同步拿到完整额度");
        let second_concurrent = results
            .iter()
            .find(|r| r["refreshing"] == true)
            .or_else(|| results.get(1))
            .unwrap();
        assert!(first["cacheStatus"]["retryAfterMs"].as_u64().is_some_and(|ms| ms > 0 && ms <= 60_000));
        if second_concurrent["refreshing"] == true {
            assert!(
                second_concurrent["cacheStatus"]["retryAfterMs"].is_null(),
                "已有首次查询持锁在途时并发请求应立即返回 refreshing=true 而不阻塞"
            );
        } else {
            assert_eq!(second_concurrent["usage"]["fiveHour"]["usedPercentage"], 25.0);
        }
        assert_eq!(first["usage"]["fiveHour"]["usedPercentage"],25.0);
        assert_eq!(first["usage"]["accountEmail"],"first@example.test");
        assert_eq!(first["usage"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(first["profile"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(first["refreshing"], false);
        assert_eq!(count("calls.txt"),1,"自动并发请求只采集一次");
        assert_eq!(count("acusage-calls.txt"),1,"缺少 plan_tier 时通过 ACP 补齐一次订阅等级");
        let cached_hit = query().await.unwrap();
        assert_eq!(cached_hit["refreshing"], false);
        assert!(cached_hit["cacheStatus"]["retryAfterMs"].as_u64().is_some_and(|ms| ms > 0 && ms <= 60_000));
        assert_eq!(count("calls.txt"),1);
        assert_eq!(count("acusage-calls.txt"),1);
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let kick = query().await.unwrap();
        assert_eq!(kick["refreshing"], true, "已有完整缓存到期时应立即返回旧值并转入后台异步刷新");
        assert_eq!(kick["usage"]["observedAtMs"], first["usage"]["observedAtMs"]);
        let refreshed = wait_settled().await;
        assert_eq!(refreshed["usage"]["subscriptionType"],"Google AI Ultra");
        assert_eq!(count("calls.txt"),2);
        assert_eq!(count("starts.txt"),1,"到期自动查询复用同一 TUI");
        assert_eq!(count("acusage-calls.txt"),1,"同账号等级缓存有效时不重复启动 ACP");
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        std::fs::write(&reply,"error").unwrap();
        let kick_fail = query().await.unwrap();
        assert_eq!(kick_fail["refreshing"], true);
        let failed = wait_settled().await;
        assert!(failed["cacheStatus"]["error"]["message"].as_str().unwrap().contains("statusLine"));
        assert!(
            failed["cacheStatus"]["retryAfterMs"]
                .as_u64()
                .is_some_and(|ms| ms > 0 && ms <= FAILURE_RETRY.as_millis() as u64),
            "瞬时失败应按短退避（<= 15 秒）回传剩余退避时间: {failed}"
        );
        assert_eq!(failed["usage"]["observedAtMs"],refreshed["usage"]["observedAtMs"]);
        let attempts=count("calls.txt");
        assert_eq!(query().await.unwrap()["usage"]["observedAtMs"],failed["usage"]["observedAtMs"]);
        assert_eq!(count("calls.txt"),attempts,"瞬时失败退避期内自动轮询不重复采集");
        // 验证手动展开在超过 5 秒最小防抖后允许立即重试并恢复正常数据。
        std::fs::write(&reply,valid.to_string()).unwrap();
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked =
            Instant::now() - MANUAL_FAILURE_RETRY - Duration::from_secs(1);
        let manual_kick = service.subscription_usage(cfg.clone(), true, false, true).await.unwrap();
        assert_eq!(manual_kick["refreshing"], true, "失败超过 5 秒后手动点击应立即启动后台重试");
        let recovered = wait_settled().await;
        assert!(recovered["cacheStatus"]["error"].is_null(), "重试成功后应清除失败状态: {recovered}");
        assert!(count("calls.txt") > attempts, "手动重试应触发新一轮真实 TUI 采集");
        let old = service.quota_identity(&cfg).await;
        set_user("second@example.test");
        set_tier("Google AI Pro");
        let second=query().await.unwrap();
        assert_ne!(second["accountScope"],first["accountScope"]);
        assert_eq!(second["usage"]["accountEmail"],"second@example.test");
        assert_eq!(second["usage"]["subscriptionType"],"Google AI Pro");
        assert_eq!(count("acusage-calls.txt"),2,"换号后重新通过 ACP 补齐新账号等级");
        assert!(count("starts.txt")>=2,"换号后释放旧 TUI");
        assert!(service.read_quota_account_usage(&cfg,&old).await.is_null());
        // 验证 ACP 等级探测失败时不阻塞额度返回，并在 10 分钟内退避不重复启动 ACP。
        set_user("third@example.test");
        set_tier("fail");
        let third = query().await.unwrap();
        assert_eq!(third["usage"]["accountEmail"],"third@example.test");
        assert!(third["usage"]["subscriptionType"].is_null());
        assert_eq!(count("acusage-calls.txt"),3);
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let _ = query().await.unwrap();
        let third_again = wait_settled().await;
        assert_eq!(third_again["usage"]["accountEmail"],"third@example.test");
        assert_eq!(count("acusage-calls.txt"),3,"ACP 等级探测失败后在退避期内不重复触发");
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked = Instant::now()-USAGE_REFRESH;
        let mut signed_out = valid.clone();
        signed_out["status"] = json!("ERROR");
        std::fs::write(&reply,signed_out.to_string()).unwrap();
        let _ = query().await.unwrap();
        let out = wait_settled().await;
        assert!(out["profile"]["accountEmail"].is_null() && out["profile"]["subscriptionType"].is_null() && out["usage"].is_null());
        assert_eq!(out["cacheStatus"]["error"]["kind"],"unauthenticated");
        service.release().await;
    }

    #[test]
    fn quota_cooldown_distinguishes_normal_transient_failure_manual_retry_and_unauthenticated() {
        let cfg = EnvConfig::default();
        let entry = |age: Duration, failure: Value| CachedQuotaUsage {
            config: cfg.clone(),
            scope: "s1".into(),
            checked: Instant::now() - age,
            retained: None,
            failure,
            tier_probe: None,
            cli_usage_unsupported: false,
        };
        let healthy = entry(Duration::from_secs(20), Value::Null);
        assert!(cached_quota_usage(Some(&healthy), &cfg, "s1", false).0);
        assert!(cached_quota_usage(Some(&healthy), &cfg, "s1", true).0, "健康缓存不受手动点击影响");
        assert!(quota_retry_after_ms(&healthy).is_some_and(|ms| ms > 30_000 && ms <= 41_000));

        let transient = entry(Duration::from_secs(8), crate::cache::failure("query_failed", "timeout"));
        assert!(cached_quota_usage(Some(&transient), &cfg, "s1", false).0, "瞬时失败 8 秒时仍在 15 秒自动退避内");
        assert!(!cached_quota_usage(Some(&transient), &cfg, "s1", true).0, "瞬时失败超过 5 秒后手动点击允许立即重试");
        assert!(quota_retry_after_ms(&transient).is_some_and(|ms| ms > 0 && ms <= 8_000));

        let transient_expired = entry(Duration::from_secs(16), crate::cache::failure("query_failed", "timeout"));
        assert!(!cached_quota_usage(Some(&transient_expired), &cfg, "s1", false).0, "瞬时失败超过 15 秒自动恢复重试");

        let unauth = entry(Duration::from_secs(20), crate::cache::failure("unauthenticated", "401"));
        assert!(cached_quota_usage(Some(&unauth), &cfg, "s1", false).0, "未登录仍保持 60 秒自动退避");
        assert!(!cached_quota_usage(Some(&unauth), &cfg, "s1", true).0, "未登录超过 5 秒后手动点击允许复核");
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "需要本机已登录官方 agy CLI 的真实双通道（TUI 邮箱/额度 + ACP 版本等级）联调验收"]
    async fn live_real_local_agy_dual_channel_quota_email_and_tier() {
        if let Ok(service_exe) = std::env::var("ELVES_LIVE_AGY_SERVICE_EXE")
            && !service_exe.trim().is_empty()
        {
            let path = std::path::PathBuf::from(service_exe);
            assert!(path.is_file(), "指定的 elves.exe 不存在: {}", path.display());
            crate::service::set_service_executable(path);
        }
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

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "需要通过环境变量指定已登录官方 agy CLI 的 WSL 发行版（ELVES_LIVE_AGY_WSL_DISTRO / USER / EXE）进行真实双通道联调验收"]
    async fn live_real_wsl_agy_dual_channel_quota_email_and_tier() {
        let distribution = std::env::var("ELVES_LIVE_AGY_WSL_DISTRO")
            .expect("请设置 ELVES_LIVE_AGY_WSL_DISTRO");
        let user = std::env::var("ELVES_LIVE_AGY_WSL_USER")
            .expect("请设置 ELVES_LIVE_AGY_WSL_USER");
        let executable = std::env::var("ELVES_LIVE_AGY_WSL_EXE")
            .expect("请设置 ELVES_LIVE_AGY_WSL_EXE");
        let dir = tempfile::tempdir().unwrap();
        let cfg = EnvConfig {
            distribution,
            user,
            executable,
        };
        let live_scope = format!("agy:{}:pending:live-wsl-stuck-scope", cfg.instance_id());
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
                plan: Some("Ultra".to_owned()),
                subscription_type: Some("Google AI Ultra".to_owned()),
                status: "active".to_owned(),
                observed_at: 1796004074272u64,
                rpc_verified_at: 1796004074272u64,
                last_used_at: 1796004074272u64,
                metadata: json!({
                    "config": cfg,
                    "desktop": null,
                    "scope": "live-wsl-stuck-scope",
                    "nativeAt": 0,
                    "tier": "Google AI Ultra",
                    "tierAt": 1796004074272u64,
                    "changedAt": 0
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
        assert!(email.contains('@'), "WSL 真实 TUI 应跳过未信任主目录弹窗并返回有效邮箱: {res}");
        assert!(!tier.is_empty(), "WSL 真实双通道应保留有效订阅等级: {res}");
        assert_eq!(res["usage"]["accountEmail"].as_str(), Some(email));
        assert_eq!(res["usage"]["subscriptionType"].as_str(), Some(tier));
        assert!(
            res["usage"]["groups"].as_array().is_some_and(|g| !g.is_empty()),
            "WSL 真实 TUI 应返回非空额度分组: {res}"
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
        assert!(
            command.as_std().get_envs().any(|(k, v)| {
                k == super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV
                    && v == Some(std::ffi::OsStr::new(
                        super::super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
                    ))
            }),
            "本机隔离 CLI 命令必须禁用 AGY 自动更新"
        );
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
                    "--cd", "~", "--exec", "/bin/bash", "-lc",
                    "export AGY_CLI_DISABLE_AUTO_UPDATE=true; exec \"$@\"", "--",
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

    #[test]
    fn scans_local_transcript_windows_pricing_subagent_serving_tags_by_base_model() {
        // 2026-12-03 实测：5 小时窗口里子代理调用 `gemini-4-hydrogen-tiered-high` 缺价，整个窗口只剩 Token。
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
                r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:00:00Z","model":"gemini-4-neon-xhigh","input_tokens":1000,"cache_read_tokens":4000,"output_tokens":500,"content":"ok"}"#,
                r#"{"type":"PLANNER_RESPONSE","created_at":"2026-11-26T14:10:00Z","model":"gemini-4-hydrogen-tiered-high","input_tokens":2000,"cache_read_tokens":8000,"output_tokens":300,"content":"sub"}"#,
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
        let specs = vec![ActiveWindowSpec {
            group_id: "gemini".into(),
            window_key: "fiveHour".into(),
            start_ms: end_ms - 5 * 3600 * 1000,
            end_ms,
        }];
        let prices = json!({
            "gemini-4-neon": {
                "input_cost_per_token": 3e-6,
                "cache_read_input_token_cost": 3e-7,
                "output_cost_per_token": 1.5e-5
            },
            "gemini-4-hydrogen": {
                "input_cost_per_token": 1.5e-6,
                "cache_read_input_token_cost": 7.5e-8,
                "output_cost_per_token": 7.5e-6
            }
        });
        let metrics = scan_local_transcript_windows(&gemini, &specs, &prices, now);
        let window = &metrics["gemini:fiveHour"];
        assert_eq!(window["usedTokens"], 15_800);
        let expected = 1000.0 * 3e-6
            + 4000.0 * 3e-7
            + 500.0 * 1.5e-5
            + 2000.0 * 1.5e-6
            + 8000.0 * 7.5e-8
            + 300.0 * 7.5e-6;
        let cost = window["usedCostUsd"]
            .as_f64()
            .expect("子代理调用按基础型号计价后窗口应有金额");
        assert!((cost - expected).abs() < 1e-12, "{window}");
    }

    #[tokio::test]
    async fn subscription_usage_for_rechecks_cache_under_lock_and_avoids_blocking_after_failure_or_inflight() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cfg = EnvConfig {
            executable: root
                .join("missing-agy-for-test.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();
        let initial = service.quota_identity(&cfg).await;
        let instance = cfg.instance_id();

        // 1. 已有其他请求持锁在途时（即使尚无完整快照），立即返回 refreshing=true，不阻塞等待锁。
        let lock = service.lock(&format!("quota-usage:{instance}")).await;
        let held = lock.clone().lock_owned().await;
        let inflight = tokio::time::timeout(
            Duration::from_millis(500),
            service.subscription_usage(cfg.clone(), true, false, false),
        )
        .await
        .expect("已有请求持锁在途时不得阻塞")
        .unwrap();
        assert_eq!(inflight["refreshing"], true);
        assert!(inflight["usage"].is_null());
        assert!(inflight["cacheStatus"]["retryAfterMs"].is_null());

        // 2. 持锁期间写入新鲜缓存后释放锁：后续调用在锁内复核应直接命中，不误设 refreshing=true。
        let binding = crate::quota_snapshot::binding("antigravity", &cfg);
        let fresh_usage = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now_ms(),
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 10.0, "resetsAt": null},
                "sevenDay": {"usedPercentage": 5.0, "resetsAt": null}
            }]
        });
        service
            .quota_snapshots
            .publish(&binding, &initial.scope, &fresh_usage, false);
        service.quota_usage_cache.lock().await.insert(
            instance.clone(),
            CachedQuotaUsage {
                config: cfg.clone(),
                scope: initial.scope.clone(),
                checked: Instant::now(),
                retained: Some(fresh_usage),
                failure: Value::Null,
                tier_probe: None,
                cli_usage_unsupported: false,
            },
        );
        drop(held);
        let hit = service
            .subscription_usage(cfg.clone(), true, false, false)
            .await
            .unwrap();
        assert_eq!(hit["refreshing"], false);
        assert_eq!(hit["usage"]["groups"][0]["fiveHour"]["usedPercentage"], 10.0);

        // 3. 首次无完整快照且已有过往失败记录、退避到期后：走后台异步刷新返回 refreshing=true，不同步阻塞。
        service.quota_snapshots.clear(&binding, &initial.scope);
        service.quota_usage_cache.lock().await.insert(
            instance.clone(),
            CachedQuotaUsage {
                config: cfg.clone(),
                scope: initial.scope.clone(),
                checked: Instant::now() - FAILURE_RETRY - Duration::from_secs(1),
                retained: None,
                failure: crate::cache::failure("query_failed", "tui timeout"),
                tier_probe: None,
                cli_usage_unsupported: false,
            },
        );
        let async_retry = tokio::time::timeout(
            Duration::from_millis(500),
            service.subscription_usage(cfg.clone(), true, false, false),
        )
        .await
        .expect("首次无快照且已有失败记录时应转入后台异步刷新而不阻塞")
        .unwrap();
        assert_eq!(async_retry["refreshing"], true);
        assert!(async_retry["usage"].is_null());

        service.release().await;
    }

    #[tokio::test]
    async fn explicit_logout_clears_persisted_quota_snapshot_and_switch_back_refreshes_changed_at() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        let set_user = |who: &str| {
            std::fs::write(
                &app,
                json!({"agy.onboarding.lastLoginUsername": who}).to_string(),
            )
            .unwrap();
        };
        let cfg = EnvConfig {
            executable: root
                .join("missing-agy-for-test.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let binding = crate::quota_snapshot::binding("antigravity", &cfg);
        let service = Antigravity::new(root).unwrap();

        // 1. 账号 A 登录并写入 SQLite 持久化完整额度快照。
        set_user("alice@example.test");
        let id_a = service.quota_identity(&cfg).await;
        let id_a = service
            .update_quota_identity(
                &cfg,
                Some((
                    &id_a.scope,
                    Some("alice@example.test".to_owned()),
                    Some("Google AI Pro"),
                    false,
                )),
            )
            .await;
        let scope_a = id_a.scope.clone();
        let old_changed_at_a = id_a.changed_at;
        let now = now_ms();
        let snap_a = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 20.0, "resetsAt": null},
                "sevenDay": {"usedPercentage": 10.0, "resetsAt": null}
            }]
        });
        service.quota_snapshots.publish(&binding, &scope_a, &snap_a, false);
        assert!(
            service
                .quota_snapshots
                .persisted_record_for_scope(&binding, &scope_a)
                .is_some(),
            "账号 A 快照应已持久化到 SQLite"
        );

        // 2. 切到账号 B 并写入账号 B 的快照，保证同实例两账号共存。
        set_user("bob@example.test");
        let id_b = service.quota_identity(&cfg).await;
        let id_b = service
            .update_quota_identity(
                &cfg,
                Some((
                    &id_b.scope,
                    Some("bob@example.test".to_owned()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        let scope_b = id_b.scope.clone();
        assert_ne!(scope_a, scope_b);
        service.quota_snapshots.publish(&binding, &scope_b, &snap_a, false);
        assert!(
            service
                .quota_snapshots
                .persisted_record_for_scope(&binding, &scope_b)
                .is_some()
        );

        // 3. 切回历史账号 A（经 switched_to_stored）：必须更新 restored.changed_at 并持久化，
        //    确保切换前账号 B 产生的本地窗口被 local_windows 过滤掉。
        tokio::time::sleep(Duration::from_millis(15)).await;
        let before_switch_back = now_ms();
        set_user("alice@example.test");
        let back_to_a = service.quota_identity(&cfg).await;
        assert_eq!(back_to_a.email.as_deref(), Some("alice@example.test"));
        assert_eq!(back_to_a.scope, scope_a);
        assert!(
            back_to_a.changed_at >= before_switch_back && back_to_a.changed_at > old_changed_at_a,
            "多账号切回历史账号时必须刷新 changed_at: old={old_changed_at_a}, new={}",
            back_to_a.changed_at
        );
        let persisted_a =
            crate::account_profile::read_active_account(root, &cfg.instance_id())
                .unwrap()
                .unwrap();
        assert_eq!(
            persisted_a.metadata["changedAt"].as_u64(),
            Some(back_to_a.changed_at),
            "刷新后的 changed_at 必须持久化到 SQLite"
        );
        // 跨越切换时刻的旧 5h 窗口起点早于 back_to_a.changed_at，必须被 local_windows 过滤，防跨账号混算。
        let cross_window_end = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (back_to_a.changed_at + 4 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let cross_usage = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": back_to_a.changed_at,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 30.0, "resetsAt": cross_window_end},
                "sevenDay": {"usedPercentage": 10.0, "resetsAt": null}
            }]
        });
        assert!(
            local_windows(&cross_usage, back_to_a.changed_at).is_empty(),
            "跨越切回时刻的窗口不得使用本地转录推算"
        );

        // 4. 账号 A 显式登出：必须清除原 scope_a 的 SQLite 持久化额度快照，同时保留账号 B 的快照。
        let logged_out = service
            .update_quota_identity(&cfg, Some((&back_to_a.scope, None, None, true)))
            .await;
        assert!(logged_out.signed_out);
        assert_ne!(logged_out.scope, scope_a);
        assert!(
            service
                .quota_snapshots
                .persisted_record_for_scope(&binding, &scope_a)
                .is_none(),
            "显式登出必须清除退出前原账号的 SQLite 持久化额度快照"
        );
        assert!(
            service
                .quota_snapshots
                .persisted_record_for_scope(&binding, &scope_b)
                .is_some(),
            "显式登出账号 A 不得误删同实例账号 B 的持久化快照"
        );

        service.release().await;
    }

    #[tokio::test]
    async fn local_quota_cache_hits_when_five_hour_expired_and_seven_day_active() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cfg = EnvConfig {
            executable: root
                .join("missing-agy-for-local-cache-test.exe")
                .to_string_lossy()
                .into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();
        let mut owner = service.quota_identity(&cfg).await;
        let now = now_ms();
        owner.changed_at = now.saturating_sub(8 * 24 * 60 * 60 * 1000);
        let five_expired = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now - 60_000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let seven_active = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 3 * 24 * 60 * 60 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let usage = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now - 6 * 60 * 60 * 1000,
            "historical": true,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 80.0, "resetsAt": five_expired},
                "sevenDay": {"usedPercentage": 25.0, "resetsAt": seven_active}
            }]
        });

        assert_eq!(local_windows(&usage, owner.changed_at).len(), 2);
        let active_specs = active_local_window_specs(&usage, owner.changed_at, now);
        assert_eq!(active_specs.len(), 1);
        assert_eq!(active_specs[0].window_key, "sevenDay");

        let metrics = json!({
            "gemini:sevenDay": {
                "source": "antigravity-local-transcript",
                "usedTokens": 12345,
                "usedCostUsd": 0.42
            }
        });
        let usage_observed_at = usage["observedAtMs"].as_u64().unwrap();
        service.local_quota_cache.lock().await.insert(
            cfg.instance_id(),
            CachedLocalQuotaMetrics {
                config: cfg.clone(),
                scope: owner.scope.clone(),
                checked: Instant::now(),
                windows: serialize_window_specs(&active_specs),
                usage_observed_at,
                succeeded: true,
                retained: Some((now, metrics.clone())),
            },
        );

        assert_eq!(
            service.cached_local_quota_usage(&cfg, &owner, &usage).await,
            Some(metrics.clone()),
            "5h 已过期、7d 仍活跃时 cached_local_quota_usage 必须命中活跃窗口签名缓存"
        );
        assert_eq!(
            service
                .local_quota_usage(&cfg, &owner, &usage, true)
                .await,
            metrics,
            "60 秒内且官方快照未推进时再次调用 local_quota_usage 必须命中缓存而不触发重扫"
        );
        assert_eq!(
            service
                .local_quota_usage(&cfg, &owner, &usage, false)
                .await,
            metrics
        );
        assert!(
            !crate::public_prices::requested(root),
            "命中本地窗口缓存时不得请求公开价格表"
        );

        service.release().await;
    }

    #[test]
    fn cli_usage_unauthenticated_classifier_ignores_boot_warnings_on_success() {
        let ok = json!({"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}});
        assert!(
            !is_cli_usage_unauthenticated(
                Some(&ok),
                "W1204 12:52:39 error getting token source: You are not logged into Antigravity.",
                true,
            ),
            "agy 启动初期 stderr 固定会出现登录前告警，状态为 SUCCESS 且正常退出时不得误判未登录"
        );
        let err401 = json!({"status":"ERROR","error":{"code":401,"status":"UNAUTHENTICATED"}});
        assert!(is_cli_usage_unauthenticated(Some(&err401), "", true));
        let err_msg = json!({"status":"ERROR","error":{"message":"You are not logged into Antigravity."}});
        assert!(is_cli_usage_unauthenticated(Some(&err_msg), "", false));
        assert!(is_cli_usage_unauthenticated(
            None,
            "error: You are not logged into Antigravity.",
            false
        ));
        assert!(!is_cli_usage_unauthenticated(None, "transient network error", false));
    }

    // 旧版 agy 不认识 `usage` 子命令时要识别出来并给出版本要求，而不是当成普通失败。
    #[test]
    fn old_agy_without_usage_subcommand_is_recognized() {
        assert!(cli_usage_subcommand_unsupported("error: unexpected argument \"usage\" found\n"));
        assert!(!cli_usage_subcommand_unsupported("temporary print failure"));
        assert!(!cli_usage_subcommand_unsupported(""));
    }

    #[test]
    fn cli_usage_stderr_summary_prefers_errors_and_redacts_tokens() {
        let stderr = "I1206 10:00:00.123456 1234 boot.go:10] booting\nE1206 10:00:01.000000 1234 net.go:42] request failed Bearer ya29.secret-token token=abc123\n";
        let summary = cli_usage_stderr_summary(stderr).unwrap();
        assert!(summary.contains("net.go:42"), "{summary}");
        assert!(summary.contains("Bearer [REDACTED]"), "{summary}");
        assert!(!summary.contains("ya29.secret-token"), "{summary}");
        assert!(!summary.contains("abc123"), "{summary}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn quota_falls_back_to_print_usage_when_tui_fails_or_returns_incomplete() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername":"fallback@example.test"}).to_string(),
        )
        .unwrap();
        let cli = root.join("fake-agy.cmd");
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"acp\" goto :acp\r\nif /I \"%~1\"==\"usage\" goto :usage\r\n>>\"%~dp0tui-starts.txt\" echo %AGY_CLI_DISABLE_AUTO_UPDATE%\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-tui.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:acp\r\n>>\"%~dp0acusage-calls.txt\" echo acp\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:usage\r\n>>\"%~dp0usage-calls.txt\" echo %~1 %~2 %AGY_CLI_DISABLE_AUTO_UPDATE%\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\"\r\nexit /b %ERRORLEVEL%\r\n",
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
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-pro'; name='Google AI Pro' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("fake-usage.ps1"),
            r#"
$mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-mode.txt'))).Trim()
if ($mode -eq 'fail') {
  [Console]::Error.WriteLine('temporary print failure')
  exit 1
}
if ($mode -eq 'unauth') {
  [Console]::Out.WriteLine('{"status":"ERROR","error":{"code":401,"status":"UNAUTHENTICATED"}}')
  exit 1
}
$payload = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-reply.json'))
[Console]::Out.WriteLine($payload)
exit 0
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("fake-tui.ps1"),
            r#"
$script:boot = $true
function Publish-Tui {
  $mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'tui-mode.txt'))).Trim()
  if ($mode -eq 'error') { [Console]::WriteLine('Statusline Error'); return }
  $email = if ($mode -eq 'unauth') { '' } else { 'fallback@example.test' }
  $quota = if ($mode -eq 'incomplete') {
    @{ 'gemini-5h' = @{ remaining_fraction = 0.8; reset_time = '1970-01-01T00:00:00Z' } }
  } else {
    @{
      'gemini-5h' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.5; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  $data = @{ email = $email; agent_state = 'idle'; conversation_id = ''; quota = $quota }
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Tui
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Tui
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
        )
        .unwrap();

        let now_utc = chrono::Utc::now();
        let future_rfc3339 = |delta: chrono::Duration| {
            (now_utc + delta).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        };
        let p_valid = json!({
            "conversation_id": "",
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.72, "reset_time": future_rfc3339(chrono::Duration::hours(3))},
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.65, "reset_time": future_rfc3339(chrono::Duration::days(5))}
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {"id": "3p-5h", "window": "5h", "remaining_fraction": 0.9, "reset_time": future_rfc3339(chrono::Duration::hours(2))},
                                {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.8, "reset_time": future_rfc3339(chrono::Duration::days(4))}
                            ]
                        }
                    ]
                }
            }
        });
        std::fs::write(root.join("usage-reply.json"), p_valid.to_string()).unwrap();
        let set_tui = |m: &str| std::fs::write(root.join("tui-mode.txt"), m).unwrap();
        let set_p = |m: &str| std::fs::write(root.join("usage-mode.txt"), m).unwrap();
        let lines = |name: &str| {
            std::fs::read_to_string(root.join(name))
                .unwrap_or_default()
                .lines()
                .map(str::trim)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };

        let cfg = EnvConfig {
            executable: cli.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();
        let wait_settled = || {
            let service = service.clone();
            let cfg = cfg.clone();
            async move {
                for _ in 0..100 {
                    let res = service
                        .subscription_usage(cfg.clone(), true, false, false)
                        .await
                        .unwrap();
                    if res["refreshing"] != true {
                        return res;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                panic!("AGY 后台刷新未在预期时间内完成")
            }
        };

        // 1. TUI 报 Statusline Error 时，自动通过 `agy usage --json` 兜底成功并补齐 ACP 订阅等级。
        set_tui("error");
        set_p("ok");
        let first = service
            .subscription_usage(cfg.clone(), true, false, false)
            .await
            .unwrap();
        assert_eq!(first["refreshing"], false);
        assert!(first["cacheStatus"]["error"].is_null(), "兜底成功后不应残留错误: {first}");
        assert!((first["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 28.0).abs() < 1e-6);
        assert_eq!(first["usage"]["accountEmail"], "fallback@example.test");
        assert_eq!(first["usage"]["subscriptionType"], "Google AI Pro");
        assert_eq!(lines("usage-calls.txt"), vec!["usage --json true".to_owned()], "兜底必须以 `usage --json` 触发一次且禁用自动更新");
        assert_eq!(lines("tui-starts.txt"), vec!["true".to_owned()], "TUI 必须禁用自动更新");

        // 2. TUI 恢复正常后，因尚未确认原生邮箱（native_at=0），本次先走 TUI 确认邮箱并落盘 native_at。
        set_tui("ok");
        service
            .quota_usage_cache
            .lock()
            .await
            .get_mut(&cfg.instance_id())
            .unwrap()
            .checked = Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let via_tui = wait_settled().await;
        assert!(via_tui["cacheStatus"]["error"].is_null());
        assert!((via_tui["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 40.0).abs() < 1e-6);
        assert_eq!(lines("usage-calls.txt").len(), 1, "首次确认邮箱阶段 TUI 正常时不调用 usage 兜底");

        // 3. 邮箱已确认后，稳态到期刷新升级为直接走 `agy usage --json` 主通道（不触发 TUI）。
        set_tui("error");
        set_p("ok");
        service
            .quota_usage_cache
            .lock()
            .await
            .get_mut(&cfg.instance_id())
            .unwrap()
            .checked = Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let via_cli_primary = wait_settled().await;
        assert!(via_cli_primary["cacheStatus"]["error"].is_null(), "稳态 usage 主通道应成功: {via_cli_primary}");
        assert!((via_cli_primary["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 28.0).abs() < 1e-6);
        assert_eq!(lines("usage-calls.txt").len(), 2, "邮箱确认后应直接走 usage 主通道");

        // 4. 稳态 usage 主通道失败（非 401）时，自动回退 TUI；若 TUI 也失败，合并报错并带出脱敏 stderr 摘要。
        set_tui("error");
        set_p("fail");
        service
            .quota_usage_cache
            .lock()
            .await
            .get_mut(&cfg.instance_id())
            .unwrap()
            .checked = Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let both_failed = wait_settled().await;
        let err_msg = both_failed["cacheStatus"]["error"]["message"]
            .as_str()
            .unwrap_or("");
        assert!(
            err_msg.contains("temporary print failure") && err_msg.contains("TUI 兜底"),
            "错误须同时反映 usage 主通道 stderr 原因与 TUI 兜底失败: {err_msg}"
        );
        assert_eq!(both_failed["usage"]["observedAtMs"], via_cli_primary["usage"]["observedAtMs"]);
        assert_eq!(lines("usage-calls.txt").len(), 3);

        // 5. 稳态 usage 主通道明确返回 401 未登录时，立即进入 unauthenticated 并清空快照，不回退 TUI。
        set_tui("ok");
        set_p("unauth");
        service
            .quota_usage_cache
            .lock()
            .await
            .get_mut(&cfg.instance_id())
            .unwrap()
            .checked = Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let unauth = wait_settled().await;
        assert_eq!(unauth["cacheStatus"]["error"]["kind"], "unauthenticated");
        assert!(unauth["usage"].is_null());
        assert_eq!(lines("usage-calls.txt").len(), 4, "usage 主通道已明确 401 时不得再回退 TUI");

        // 6. 登出态恢复重探时优先走 TUI；TUI 明确返回 401 未登录时，不回退 usage 兜底。
        set_tui("unauth");
        set_p("ok");
        service
            .quota_usage_cache
            .lock()
            .await
            .get_mut(&cfg.instance_id())
            .unwrap()
            .checked = Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let tui_unauth = wait_settled().await;
        assert_eq!(tui_unauth["cacheStatus"]["error"]["kind"], "unauthenticated");
        assert!(tui_unauth["usage"].is_null());
        assert_eq!(lines("usage-calls.txt").len(), 4, "TUI 已明确 401 未登录时不得再走 usage 兜底");

        service.release().await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn quota_cli_unsupported_falls_back_to_tui_and_caches_until_version_invalidated() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let app = root.join("fixture-agy/app_storage.json");
        std::fs::create_dir(app.parent().unwrap()).unwrap();
        std::fs::write(
            &app,
            json!({"agy.onboarding.lastLoginUsername":"legacy@example.test"}).to_string(),
        )
        .unwrap();
        let cli = root.join("fake-agy.cmd");
        std::fs::write(
            &cli,
            "@echo off\r\nif /I \"%~1\"==\"acp\" goto :acp\r\nif /I \"%~1\"==\"usage\" goto :usage\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-tui.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:acp\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-acp.ps1\"\r\nexit /b %ERRORLEVEL%\r\n:usage\r\n>>\"%~dp0usage-calls.txt\" echo usage\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -File \"%~dp0fake-usage.ps1\"\r\nexit /b %ERRORLEVEL%\r\n",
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
    $resp = @{ jsonrpc='2.0'; id=$req.id; result=@{ _meta=@{ antigravity=@{ tier=@{ id='g1-pro'; name='Google AI Pro' } } } } }
  } else { continue }
  [Console]::Out.WriteLine(($resp | ConvertTo-Json -Depth 10 -Compress))
  [Console]::Out.Flush()
}
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("fake-usage.ps1"),
            r#"
$mode = ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-mode.txt'))).Trim()
if ($mode -eq 'unsupported') {
  [Console]::Error.WriteLine('Error: unexpected argument "usage" found')
  exit 2
}
$payload = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'usage-reply.json'))
[Console]::Out.WriteLine($payload)
exit 0
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("fake-tui.ps1"),
            r#"
$script:boot = $true
function Publish-Tui {
  $data = @{
    email = 'legacy@example.test'
    agent_state = 'idle'
    conversation_id = ''
    quota = @{
      'gemini-5h' = @{ remaining_fraction = 0.6; reset_time = '1970-01-01T00:00:00Z' }
      'gemini-weekly' = @{ remaining_fraction = 0.5; reset_time = '1970-01-01T00:00:00Z' }
    }
  }
  if ($script:boot) { $data.quota = [pscustomobject]@{}; $data.email = ''; $script:boot = $false }
  [IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, ($data | ConvertTo-Json -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
}
[IO.File]::WriteAllText($env:ELVES_AGY_QUOTA_STATUS, '{"agent_state":"authenticating"}')
Start-Sleep -Milliseconds 120
Publish-Tui
$text = ''
while ($true) {
  $key = [Console]::ReadKey($true)
  if ([int]$key.KeyChar -eq 3) { exit }
  if ([int]$key.KeyChar -in 21,27) { $text = ''; continue }
  if ($key.Key -eq 'Enter') {
    if ($text -eq '/usage') {
      Publish-Tui
      [Console]::WriteLine('Models & Quota')
    }
    $text = ''
  } else { $text += $key.KeyChar }
}
"#,
        )
        .unwrap();
        let now_utc = chrono::Utc::now();
        let future = |d: chrono::Duration| {
            (now_utc + d).to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        };
        std::fs::write(
            root.join("usage-reply.json"),
            json!({
                "conversation_id": "",
                "status": "SUCCESS",
                "command": {
                    "name": "usage",
                    "data": {
                        "groups": [{
                            "name": "Gemini Models",
                            "buckets": [
                                {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.85, "reset_time": future(chrono::Duration::hours(3))},
                                {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.75, "reset_time": future(chrono::Duration::days(5))}
                            ]
                        }]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(root.join("usage-mode.txt"), "unsupported").unwrap();

        let cfg = EnvConfig {
            executable: cli.to_string_lossy().into_owned(),
            ..Default::default()
        };
        let service = Antigravity::new(root).unwrap();
        let wait_settled = || {
            let service = service.clone();
            let cfg = cfg.clone();
            async move {
                for _ in 0..100 {
                    let res = service
                        .subscription_usage(cfg.clone(), true, false, false)
                        .await
                        .unwrap();
                    if res["refreshing"] != true {
                        return res;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                panic!("AGY 后台刷新未在预期时间内完成")
            }
        };
        let usage_calls = || {
            std::fs::read_to_string(root.join("usage-calls.txt"))
                .unwrap_or_default()
                .lines()
                .count()
        };

        // 1. 首次走 TUI 确认邮箱（40% 已用）。
        let first = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        assert!((first["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 40.0).abs() < 1e-6);
        assert_eq!(usage_calls(), 0);

        // 2. 第二次尝试 usage 主通道，遇到旧版 `unexpected argument "usage"` 自动回退 TUI 并缓存不支持标记。
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked =
            Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let second = wait_settled().await;
        assert!(second["cacheStatus"]["error"].is_null());
        assert_eq!(usage_calls(), 1);

        // 3. 第三次到期刷新不再浪费冷启 `agy usage`，直接走 TUI。
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked =
            Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let third = wait_settled().await;
        assert!(third["cacheStatus"]["error"].is_null());
        assert_eq!(usage_calls(), 1, "已标记旧版不支持时不应重复调用 `agy usage`");

        // 4. 模拟 `agy update` 升级后失效版本缓存，再次刷新重新切回 `agy usage --json` 主通道（15% 已用）。
        std::fs::write(root.join("usage-mode.txt"), "ok").unwrap();
        service.invalidate_version_caches(&cfg.instance_id()).await;
        service.quota_usage_cache.lock().await.get_mut(&cfg.instance_id()).unwrap().checked =
            Instant::now() - USAGE_REFRESH;
        let _ = service.subscription_usage(cfg.clone(), true, false, false).await.unwrap();
        let fourth = wait_settled().await;
        assert!(fourth["cacheStatus"]["error"].is_null());
        assert!((fourth["usage"]["fiveHour"]["usedPercentage"].as_f64().unwrap() - 15.0).abs() < 1e-6);
        assert_eq!(usage_calls(), 2, "升级清理版本缓存后应恢复 `agy usage --json` 主通道");

        service.release().await;
    }

    #[tokio::test]
    async fn token_001_first_email_discovery_keeps_changed_at_zero_while_real_switch_updates() {
        let dir = tempfile::tempdir().unwrap();
        let ag = Antigravity::new(dir.path()).unwrap();
        let cfg = EnvConfig {
            distribution: "wsl-test".into(),
            user: "tester".into(),
            executable: "/usr/bin/agy".into(),
        };
        // 1. WSL / 纯 CLI 实例无桌面邮箱文件，首次由 CLI 确认邮箱（None -> Some）不应视作换号，changed_at 保持 0。
        let initial = ag.quota_identity(&cfg).await;
        let first = ag
            .update_quota_identity(
                &cfg,
                Some((
                    initial.scope.as_str(),
                    Some("wsl@example.test".into()),
                    Some("Google AI Pro"),
                    false,
                )),
            )
            .await;
        assert_eq!(first.email.as_deref(), Some("wsl@example.test"));
        assert_eq!(
            first.changed_at, 0,
            "首次确认登录邮箱不能设置 changed_at，否则长达 7 天的活跃窗口全被过滤"
        );
        let five_reset = (chrono::Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
        let seven_reset = (chrono::Utc::now() + chrono::Duration::days(1)).to_rfc3339();
        let usage = json!({
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 10.0, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 20.0, "resetsAt": seven_reset}
            }]
        });
        assert_eq!(local_windows(&usage, first.changed_at).len(), 2);

        // 2. 真正切换到另一账号时，changed_at 必须刷新到当前时间以过滤旧账号历史窗口。
        let switched = ag
            .update_quota_identity(
                &cfg,
                Some((
                    first.scope.as_str(),
                    Some("other@example.test".into()),
                    Some("Google AI Pro"),
                    false,
                )),
            )
            .await;
        assert!(switched.changed_at > 0);
        assert!(local_windows(&usage, switched.changed_at).is_empty());

        // 3. 显式登出并重新登录同一账号时，changed_at 仍必须刷新。
        let logged_out = ag
            .update_quota_identity(&cfg, Some((switched.scope.as_str(), None, None, true)))
            .await;
        assert!(logged_out.signed_out);
        assert!(logged_out.changed_at > 0);
        let relogin = ag
            .update_quota_identity(
                &cfg,
                Some((
                    logged_out.scope.as_str(),
                    Some("other@example.test".into()),
                    Some("Google AI Pro"),
                    false,
                )),
            )
            .await;
        assert!(!relogin.signed_out);
        assert!(relogin.changed_at >= logged_out.changed_at);
    }

    #[test]
    fn token_001_local_transcript_window_scan_dedup_rewind_stale_dir_unreachable_and_pricing() {
        let dir = tempfile::tempdir().unwrap();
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
            "gemini/gemini-4-neon": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5,
                "output_cost_per_reasoning_token": 1.5e-5,
                "cache_read_input_token_cost": 1.5e-7
            },
            "claude-no-cache-price": {
                "input_cost_per_token": 3e-6,
                "output_cost_per_token": 1.5e-5
            }
        });

        // 1. 不可达根目录绝不能伪造 0 Token / $0.00。
        let missing_root = dir.path().join("unreachable-gemini");
        assert!(scan_local_transcript_windows(&missing_root, &specs, &prices, now).is_null());

        // 2. 旧/空的 antigravity 目录不能遮盖较新的 antigravity-cli 转录；
        //    同分支重复 step_index 覆写去重，/rewind 后复用的 step_index 分别计入物理消耗；
        //    空/未知模型不归入 gemini 污染计费。
        let gemini = dir.path().join(".gemini");
        let stale_logs = gemini
            .join("antigravity")
            .join("brain")
            .join("sess-dup")
            .join(".system_generated")
            .join("logs");
        let cli_logs = gemini
            .join("antigravity-cli")
            .join("brain")
            .join("sess-dup")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&stale_logs).unwrap();
        std::fs::create_dir_all(&cli_logs).unwrap();
        let stale_path = stale_logs.join("transcript_full.jsonl");
        std::fs::write(&stale_path, "{\"type\":\"USER_INPUT\",\"step_index\":0,\"content\":\"old\"}\n").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&stale_path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now - 3_600_000))
            .unwrap();

        let cli_path = cli_logs.join("transcript_full.jsonl");
        let cli_rows = [
            // 首轮：step 1 先落盘流式半行（缺 output_tokens），再落盘完整终态行（1000+2000+100=3100），
            // 后行必须能治愈先行，绝不误杀整个 5h/7d 活跃窗口；再重放更小流式快照也不得覆盖。
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-26T14:00:00Z","content":"hi"}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:01Z","model":"gemini-4-neon-high","input_tokens":1000}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:02Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":10}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:00:03Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":2000,"output_tokens":100}"#,
            // /rewind 回到 step 0 后重发：新分支的 step 1 是独立物理 API 调用（500+0+50=550），不能覆盖旧分支 step 1
            r#"{"type":"USER_INPUT","step_index":0,"created_at":"2026-11-26T14:05:00Z","content":"hi edited"}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":1,"created_at":"2026-11-26T14:05:02Z","model":"google/gemini-4-neon-high","input_tokens":500,"cache_read_tokens":0,"output_tokens":50}"#,
            // 空/未知模型不得误归 gemini 组
            r#"{"type":"PLANNER_RESPONSE","step_index":2,"created_at":"2026-11-26T14:06:00Z","model":"","input_tokens":9999,"cache_read_tokens":0,"output_tokens":1}"#,
            r#"{"type":"PLANNER_RESPONSE","step_index":3,"created_at":"2026-11-26T14:06:05Z","model":"unknown-model-x","input_tokens":9999,"cache_read_tokens":0,"output_tokens":1}"#,
            // 缺失 cache_read_input_token_cost 的模型带 cache_read>0 时，计费必须返回 null（绝不按 input 单价 10 倍高估）
            r#"{"type":"PLANNER_RESPONSE","step_index":4,"created_at":"2026-11-26T14:07:00Z","model":"claude-no-cache-price","input_tokens":100,"cache_read_tokens":500,"output_tokens":20}"#,
        ];
        std::fs::write(&cli_path, cli_rows.join("\n") + "\n").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&cli_path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now))
            .unwrap();

        let scanned = scan_local_transcript_windows(&gemini, &specs, &prices, now);
        assert_eq!(scanned["gemini:fiveHour"]["usedTokens"], 3100 + 550);
        let expected_gemini_cost =
            (1000.0 * 3e-6 + 2000.0 * 1.5e-7 + 100.0 * 1.5e-5) + (500.0 * 3e-6 + 50.0 * 1.5e-5);
        let actual_gemini_cost = scanned["gemini:fiveHour"]["usedCostUsd"].as_f64().unwrap();
        assert!((actual_gemini_cost - expected_gemini_cost).abs() < 1e-12);
        // thirdParty 仅计入 claude-no-cache-price 的 620 Token，且因缺失 cache_read 单价，费用必须为 null
        assert_eq!(scanned["thirdParty:fiveHour"]["usedTokens"], 620);
        assert!(scanned["thirdParty:fiveHour"]["usedCostUsd"].is_null());

        // 3. 路由与 Bedrock 前缀分类、CHECKPOINT 摘要计入，以及历史坏行仅隔离 7d 而不毒化 5h。
        assert_eq!(classify_model_group("models/gemini-4-neon"), Some("gemini"));
        assert_eq!(classify_model_group("us.anthropic.claude-sonnet-4-5-v1:0"), Some("thirdParty"));
        let bad_old_logs = gemini
            .join("antigravity-cli")
            .join("brain")
            .join("sess-old-bad")
            .join(".system_generated")
            .join("logs");
        std::fs::create_dir_all(&bad_old_logs).unwrap();
        let bad_old_path = bad_old_logs.join("transcript_full.jsonl");
        std::fs::write(&bad_old_path, "{\"type\":\"PLANNER_RESPONSE\", corrupted\n").unwrap();
        // 坏文件 mtime 设为 2 天前（在 7d 窗口内、早于 5h 窗口起点）
        let two_days_ago = now - 2 * 24 * 3600 * 1000;
        std::fs::OpenOptions::new()
            .write(true)
            .open(&bad_old_path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(two_days_ago))
            .unwrap();
        let seven_end = end_ms + 3 * 24 * 3600 * 1000;
        let specs_both = vec![
            ActiveWindowSpec {
                group_id: "gemini".into(),
                window_key: "fiveHour".into(),
                start_ms: end_ms - 5 * 3600 * 1000,
                end_ms,
            },
            ActiveWindowSpec {
                group_id: "gemini".into(),
                window_key: "sevenDay".into(),
                start_ms: seven_end - 7 * 24 * 3600 * 1000,
                end_ms: seven_end,
            },
        ];
        // 在 cli_path 追加一条 DONE CHECKPOINT（200 input + 50 output = 250）
        let mut appended = std::fs::OpenOptions::new().append(true).open(&cli_path).unwrap();
        use std::io::Write as _;
        writeln!(
            appended,
            r#"{{"type":"CHECKPOINT","step_index":5,"status":"DONE","created_at":"2026-11-26T14:08:00Z","model":"models/gemini-4-neon","input_tokens":200,"cache_read_tokens":0,"output_tokens":50}}"#
        )
        .unwrap();
        drop(appended);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&cli_path)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(now))
            .unwrap();
        let scanned_both = scan_local_transcript_windows(&gemini, &specs_both, &prices, now);
        assert_eq!(
            scanned_both["gemini:fiveHour"]["usedTokens"],
            3100 + 550 + 250,
            "2 天前的旧坏文件不得毒化今日 5h 窗口，且 DONE CHECKPOINT 应纳入统计"
        );
        assert!(
            scanned_both["gemini:sevenDay"].is_null(),
            "包含 2 天前坏文件的 7d 窗口仍必须诚实返回未知"
        );
    }

    #[tokio::test]
    async fn agy_006_changed_reason_persists_and_legacy_single_wsl_profile_heals_without_weakening_isolation() {
        let now = now_ms();
        let legacy_changed_at = now.saturating_sub(2 * 24 * 3600 * 1000);
        let five_reset = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 2 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let seven_reset = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 4 * 24 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let usage = json!({
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 10.0, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 25.0, "resetsAt": seven_reset}
            }]
        });

        // 1. 存量旧库唯一 WSL 活跃档案（desktop=null、无 changedReason、changedAt>0）：冷启动加载时自动归零并持久化。
        let legacy_dir = tempfile::tempdir().unwrap();
        let wsl_cfg = EnvConfig {
            distribution: "claude-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let scope_only = format!("agy:{}:email:only@example.test", wsl_cfg.instance_id());
        crate::account_profile::upsert_active_account(
            legacy_dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &scope_only,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: scope_only,
                email: Some("only@example.test".to_owned()),
                plan: Some("Ultra".to_owned()),
                subscription_type: Some("Google AI Ultra".to_owned()),
                status: "active".to_owned(),
                observed_at: legacy_changed_at,
                rpc_verified_at: legacy_changed_at,
                last_used_at: legacy_changed_at,
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "legacy-wsl-scope-1",
                    "nativeAt": legacy_changed_at,
                    "tier": "Google AI Ultra",
                    "tierAt": legacy_changed_at,
                    "changedAt": legacy_changed_at
                }),
            },
        )
        .unwrap();
        let legacy_service = Antigravity::new(legacy_dir.path()).unwrap();
        let healed = legacy_service.quota_identity(&wsl_cfg).await;
        assert_eq!(healed.email.as_deref(), Some("only@example.test"));
        assert_eq!(
            healed.changed_at, 0,
            "旧版单账号 WSL 档案首次发现邮箱误写的 changedAt 须保守自愈归零"
        );
        assert!(healed.changed_reason.is_none());
        assert_eq!(
            local_windows(&usage, healed.changed_at).len(),
            2,
            "自愈后早于旧 changedAt 开始的 7d 窗口须恢复可统计"
        );
        let persisted_healed =
            crate::account_profile::read_active_account(legacy_dir.path(), &wsl_cfg.instance_id())
                .unwrap()
                .unwrap();
        assert_eq!(persisted_healed.metadata["changedAt"].as_u64(), Some(0));

        // 2. 真实换号与显式登出必须写入结构化 changedReason，且重启加载后不得被误清。
        let switched = legacy_service
            .update_quota_identity(
                &wsl_cfg,
                Some((
                    healed.scope.as_str(),
                    Some("second@example.test".into()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        assert!(switched.changed_at > 0);
        assert_eq!(
            switched.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Switch)
        );
        let persisted_switched =
            crate::account_profile::read_active_account(legacy_dir.path(), &wsl_cfg.instance_id())
                .unwrap()
                .unwrap();
        assert_eq!(
            persisted_switched.metadata["changedReason"].as_str(),
            Some("switch")
        );

        let logged_out = legacy_service
            .update_quota_identity(&wsl_cfg, Some((switched.scope.as_str(), None, None, true)))
            .await;
        assert!(logged_out.signed_out);
        assert_eq!(
            logged_out.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        let relogin = legacy_service
            .update_quota_identity(
                &wsl_cfg,
                Some((
                    logged_out.scope.as_str(),
                    Some("second@example.test".into()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        assert!(!relogin.signed_out);
        assert!(relogin.changed_at >= logged_out.changed_at);
        assert_eq!(
            relogin.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        legacy_service.release().await;

        // 3. 存量旧库若同实例已有多个历史账号档案（曾换号），即使无 changedReason 也绝不能清空 changedAt。
        let multi_dir = tempfile::tempdir().unwrap();
        let scope_old = format!("agy:{}:email:old@example.test", wsl_cfg.instance_id());
        let scope_new = format!("agy:{}:email:new@example.test", wsl_cfg.instance_id());
        crate::account_profile::upsert_active_account(
            multi_dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &scope_old,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: scope_old,
                email: Some("old@example.test".to_owned()),
                plan: Some("Pro".to_owned()),
                subscription_type: Some("Google AI Pro".to_owned()),
                status: "active".to_owned(),
                observed_at: legacy_changed_at.saturating_sub(3600_000),
                rpc_verified_at: legacy_changed_at.saturating_sub(3600_000),
                last_used_at: legacy_changed_at.saturating_sub(3600_000),
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "legacy-multi-1",
                    "nativeAt": legacy_changed_at.saturating_sub(3600_000),
                    "tier": "Google AI Pro",
                    "tierAt": legacy_changed_at.saturating_sub(3600_000),
                    "changedAt": 0
                }),
            },
        )
        .unwrap();
        crate::account_profile::upsert_active_account(
            multi_dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &scope_new,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: scope_new,
                email: Some("new@example.test".to_owned()),
                plan: Some("Ultra".to_owned()),
                subscription_type: Some("Google AI Ultra".to_owned()),
                status: "active".to_owned(),
                observed_at: legacy_changed_at,
                rpc_verified_at: legacy_changed_at,
                last_used_at: legacy_changed_at,
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "legacy-multi-2",
                    "nativeAt": legacy_changed_at,
                    "tier": "Google AI Ultra",
                    "tierAt": legacy_changed_at,
                    "changedAt": legacy_changed_at
                }),
            },
        )
        .unwrap();
        let multi_service = Antigravity::new(multi_dir.path()).unwrap();
        let kept_multi = multi_service.quota_identity(&wsl_cfg).await;
        assert_eq!(
            kept_multi.changed_at, legacy_changed_at,
            "存在多账号历史档案时必须保留旧 changedAt，严禁削弱跨账号隔离"
        );
        multi_service.release().await;

        // 4. 即使仅有单一档案，只要携带显式 changedReason（如 logout），重启后绝不得归零。
        let logout_dir = tempfile::tempdir().unwrap();
        let scope_logout = format!("agy:{}:email:relogin@example.test", wsl_cfg.instance_id());
        crate::account_profile::upsert_active_account(
            logout_dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &scope_logout,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: scope_logout,
                email: Some("relogin@example.test".to_owned()),
                plan: Some("Ultra".to_owned()),
                subscription_type: Some("Google AI Ultra".to_owned()),
                status: "active".to_owned(),
                observed_at: legacy_changed_at,
                rpc_verified_at: legacy_changed_at,
                last_used_at: legacy_changed_at,
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "single-logout-scope",
                    "nativeAt": legacy_changed_at,
                    "tier": "Google AI Ultra",
                    "tierAt": legacy_changed_at,
                    "changedAt": legacy_changed_at,
                    "changedReason": "logout"
                }),
            },
        )
        .unwrap();
        let logout_service = Antigravity::new(logout_dir.path()).unwrap();
        let kept_logout = logout_service.quota_identity(&wsl_cfg).await;
        assert_eq!(
            kept_logout.changed_at, legacy_changed_at,
            "带显式 changedReason=logout 的单账号档案重启后必须保留 changedAt"
        );
        assert_eq!(
            kept_logout.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        logout_service.release().await;

        // 5. 旧库 signed_out 且无 changedReason 的单账号档案，经无邮箱通道（native=None，如 ACP 等级或无 stderr 邮箱 usage 兜底）
        //    恢复登录再由 TUI 补齐原邮箱后，必须推进 changed_at 并写入 changedReason="logout"，重启后不得被误自愈归零。
        let legacy_signed_out_dir = tempfile::tempdir().unwrap();
        let scope_so = format!("agy:{}:email:only@example.test", wsl_cfg.instance_id());
        let old_logout_at = now.saturating_sub(24 * 3600 * 1000);
        crate::account_profile::upsert_active_account(
            legacy_signed_out_dir.path(),
            crate::account_profile::AccountProfileRecord {
                profile_id: crate::account_profile::account_profile_id(
                    &wsl_cfg.instance_id(),
                    &scope_so,
                ),
                backend: "antigravity".to_owned(),
                instance_id: wsl_cfg.instance_id(),
                account_scope: scope_so,
                email: None,
                plan: None,
                subscription_type: None,
                status: "signed_out".to_owned(),
                observed_at: old_logout_at,
                rpc_verified_at: 0,
                last_used_at: old_logout_at,
                metadata: json!({
                    "config": wsl_cfg,
                    "desktop": null,
                    "scope": "legacy-so-scope",
                    "nativeAt": 0,
                    "tier": null,
                    "tierAt": 0,
                    "changedAt": old_logout_at
                }),
            },
        )
        .unwrap();
        crate::account_profile::mark_active_account_signed_out(
            legacy_signed_out_dir.path(),
            &wsl_cfg.instance_id(),
            "antigravity",
            json!({
                "config": wsl_cfg,
                "desktop": null,
                "scope": "legacy-so-scope",
                "nativeAt": 0,
                "tier": null,
                "tierAt": 0,
                "changedAt": old_logout_at
            }),
        )
        .unwrap();
        let so_service = Antigravity::new(legacy_signed_out_dir.path()).unwrap();
        let so_loaded = so_service.quota_identity(&wsl_cfg).await;
        assert!(so_loaded.signed_out);
        assert_eq!(so_loaded.changed_at, old_logout_at);
        let before_relogin = now_ms();
        let so_recovered = so_service
            .update_quota_identity(
                &wsl_cfg,
                Some((so_loaded.scope.as_str(), None, Some("Google AI Ultra"), false)),
            )
            .await;
        assert!(!so_recovered.signed_out);
        assert!(
            so_recovered.changed_at >= before_relogin && so_recovered.changed_at > old_logout_at,
            "无邮箱通道退出 signed_out 时须将 changed_at 推进至重登时刻"
        );
        assert_eq!(
            so_recovered.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        let so_confirmed = so_service
            .update_quota_identity(
                &wsl_cfg,
                Some((
                    so_recovered.scope.as_str(),
                    Some("only@example.test".into()),
                    None,
                    false,
                )),
            )
            .await;
        assert_eq!(so_confirmed.email.as_deref(), Some("only@example.test"));
        assert_eq!(so_confirmed.tier(), Some("Google AI Ultra"));
        assert_eq!(
            so_confirmed.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        so_service.release().await;

        let so_restarted = Antigravity::new(legacy_signed_out_dir.path()).unwrap();
        let so_after_restart = so_restarted.quota_identity(&wsl_cfg).await;
        assert_eq!(
            so_after_restart.changed_at, so_confirmed.changed_at,
            "带 Logout 原因的重登档案重启后绝不得被存量自愈误清"
        );
        assert_eq!(
            so_after_restart.changed_reason,
            Some(super::super::quota_identity::ChangedReason::Logout)
        );
        so_restarted.release().await;
    }

    #[tokio::test]
    async fn agy_006_refreshing_skips_stale_local_scan_and_new_snapshot_invalidates_local_cache() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let gemini = root.join("gemini-root");
        let conv_id = "0ca20056-4ad5-4157-b61e-f47ca84d9cd4";
        let logs_dir = gemini
            .join("antigravity-cli/brain")
            .join(conv_id)
            .join(".system_generated/logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let transcript = logs_dir.join("transcript_full.jsonl");

        let cfg = EnvConfig {
            distribution: "claude-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let service = Antigravity::new(root).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini.clone());
        let initial = service.quota_identity(&cfg).await;
        let owner = service
            .update_quota_identity(
                &cfg,
                Some((
                    initial.scope.as_str(),
                    Some("wsl@example.test".into()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        assert_eq!(owner.changed_at, 0);

        let now = now_ms();
        let step_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now.saturating_sub(60_000)) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let five_reset = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 4 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let seven_reset = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 6 * 24 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        std::fs::write(
            &transcript,
            format!(
                r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":49000,"cache_read_tokens":0,"output_tokens":1000}}"#
            ) + "\n",
        )
        .unwrap();

        let binding = crate::quota_snapshot::binding("antigravity", &cfg);
        let instance = cfg.instance_id();

        // 1. 后台官方刷新在途（持锁模拟 refreshing=true）且现有快照为陈旧百分比 0.05%：
        //    展开弹层（include_local=true）不得用新转录 50,000 去除以旧 0.05% 污染 lastForecast，也不得写本地 60s 缓存。
        let stale_obs = now.saturating_sub(180_000);
        let stale_usage = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": stale_obs,
            "hostLocal": false,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 0.05, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 0.50, "resetsAt": seven_reset}
            }]
        });
        service
            .quota_snapshots
            .publish(&binding, &owner.scope, &stale_usage, false);
        let usage_lock = service.lock(&format!("quota-usage:{instance}")).await;
        let held = usage_lock.clone().lock_owned().await;
        let during_refresh = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert_eq!(during_refresh["refreshing"], true);
        assert!(
            during_refresh["usage"]["groups"][0]["fiveHour"]["metrics"].is_null(),
            "refreshing=true 时不得拿最新转录去配对陈旧百分比"
        );
        assert!(
            during_refresh["usage"]["groups"][0]["fiveHour"]["lastForecast"].is_null(),
            "refreshing=true 时不得生成基于旧百分比的失真 lastForecast"
        );
        assert!(service.local_quota_cache.lock().await.get(&instance).is_none());

        // 2. 后台刷新发布新官方快照（1.0%），释放锁后前端 5 秒复查带 include_local=true：
        //    立刻按最新 1.0% 配对 50,000 Token，得到准确预估 5,000,000。
        let fresh_obs_1 = now.saturating_sub(1_000);
        let fresh_usage_1 = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": fresh_obs_1,
            "hostLocal": false,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 1.0, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 1.5, "resetsAt": seven_reset}
            }]
        });
        service
            .quota_snapshots
            .publish(&binding, &owner.scope, &fresh_usage_1, false);
        service.quota_usage_cache.lock().await.insert(
            instance.clone(),
            CachedQuotaUsage {
                config: cfg.clone(),
                scope: owner.scope.clone(),
                checked: Instant::now(),
                retained: Some(fresh_usage_1),
                failure: Value::Null,
                tier_probe: None,
                cli_usage_unsupported: false,
            },
        );
        drop(held);

        let synced_1 = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert_eq!(synced_1["refreshing"], false);
        assert_eq!(
            synced_1["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"],
            50_000
        );
        assert_eq!(
            synced_1["usage"]["groups"][0]["fiveHour"]["metrics"]["tokensUsedPercentage"],
            1.0
        );
        let forecast_1 = synced_1["usage"]["groups"][0]["fiveHour"]["lastForecast"]["tokens"]
            .as_f64()
            .unwrap();
        assert!(
            (forecast_1 - 5_000_000.0).abs() < 1.0,
            "刷新后预估应基于新 1.0% 计算为 5,000,000，实际 {forecast_1}"
        );

        // 3. 60 秒内官方快照再次推进（相同 resetsAt、observedAtMs 增大且比例升至 2.0%）并新增 50,000 Token：
        //    必须自动失效本地缓存立刻重算，不再被旧 60 秒本地缓存锁死。
        tokio::time::sleep(Duration::from_millis(10)).await;
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        writeln!(
            f,
            r#"{{"type":"PLANNER_RESPONSE","step_index":2,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":49000,"cache_read_tokens":0,"output_tokens":1000}}"#
        )
        .unwrap();
        drop(f);

        let fresh_obs_2 = now_ms();
        assert!(fresh_obs_2 > fresh_obs_1);
        let fresh_usage_2 = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": fresh_obs_2,
            "hostLocal": false,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 2.0, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 2.5, "resetsAt": seven_reset}
            }]
        });
        service
            .quota_snapshots
            .publish(&binding, &owner.scope, &fresh_usage_2, false);
        service.quota_usage_cache.lock().await.insert(
            instance.clone(),
            CachedQuotaUsage {
                config: cfg.clone(),
                scope: owner.scope.clone(),
                checked: Instant::now(),
                retained: Some(fresh_usage_2),
                failure: Value::Null,
                tier_probe: None,
                cli_usage_unsupported: false,
            },
        );
        let synced_2 = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert_eq!(
            synced_2["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"],
            100_000,
            "新官方快照发布后即使在 60 秒内也须立刻重扫最新转录"
        );
        assert_eq!(
            synced_2["usage"]["groups"][0]["fiveHour"]["metrics"]["tokensUsedPercentage"],
            2.0
        );

        service.release().await;
    }

    #[tokio::test]
    async fn agy_006_local_scan_transient_failure_uses_short_backoff_instead_of_60s() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let gemini = root.join("wsl-gemini-transient");
        let cfg = EnvConfig {
            distribution: "claude-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let service = Antigravity::new(root).unwrap();
        *service.test_gemini_root.lock().unwrap() = Some(gemini.clone());
        let initial = service.quota_identity(&cfg).await;
        let owner = service
            .update_quota_identity(
                &cfg,
                Some((
                    initial.scope.as_str(),
                    Some("wsl@example.test".into()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        let now = now_ms();
        let five_reset = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now + 4 * 3600 * 1000) as i64,
        )
        .unwrap()
        .to_rfc3339();
        let usage = json!({
            "source": "antigravity-native-usage",
            "observedAtMs": now,
            "hostLocal": false,
            "groups": [{
                "id": "gemini",
                "fiveHour": {"usedPercentage": 5.0, "resetsAt": five_reset},
                "sevenDay": {"usedPercentage": 5.0, "resetsAt": null}
            }]
        });
        let binding = crate::quota_snapshot::binding("antigravity", &cfg);
        let instance = cfg.instance_id();
        service
            .quota_snapshots
            .publish(&binding, &owner.scope, &usage, false);
        service.quota_usage_cache.lock().await.insert(
            instance.clone(),
            CachedQuotaUsage {
                config: cfg.clone(),
                scope: owner.scope.clone(),
                checked: Instant::now(),
                retained: Some(usage.clone()),
                failure: Value::Null,
                tier_probe: None,
                cli_usage_unsupported: false,
            },
        );

        // 1. 首次通过真实 subscription_usage 展开（includeLocal=true、manualRefresh=false）时目录尚未就绪：
        //    官方查询仍成功（cacheStatus.error=null），但 retryAfterMs 收敛为 <=15s（本地失败自动复查），而非 60s。
        let first_resp = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert_eq!(first_resp["refreshing"], false);
        assert!(first_resp["cacheStatus"]["error"].is_null());
        let retry_ms = first_resp["cacheStatus"]["retryAfterMs"]
            .as_u64()
            .expect("本地扫盘瞬时失败时须回传 <=15s 的 retryAfterMs 驱动弹层自动复查");
        assert!(
            retry_ms > 0 && retry_ms <= FAILURE_RETRY.as_millis() as u64,
            "retryAfterMs 应控制在 15 秒失败退避内，实际 {retry_ms}"
        );
        {
            let cache = service.local_quota_cache.lock().await;
            let entry = cache.get(&instance).expect("失败后应写入短退避缓存");
            assert!(!entry.succeeded);
            assert_eq!(local_quota_cache_cooldown(entry), MANUAL_FAILURE_RETRY);
        }

        // 2. 构造合法目录与转录：5 秒防抖期内重开弹层仍命中失败缓存；超过 5 秒后无需 manualRefresh=true 即立即恢复。
        let logs_dir = gemini
            .join("antigravity-cli/brain/0ca20056-4ad5-4157-b61e-f47ca84d9cd4/.system_generated/logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        let step_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
            (now.saturating_sub(30_000)) as i64,
        )
        .unwrap()
        .to_rfc3339();
        std::fs::write(
            logs_dir.join("transcript_full.jsonl"),
            format!(
                r#"{{"type":"PLANNER_RESPONSE","step_index":1,"status":"DONE","created_at":"{step_ts}","model":"gemini-4-neon-xhigh","input_tokens":12000,"cache_read_tokens":0,"output_tokens":345}}"#
            ) + "\n",
        )
        .unwrap();
        let within_debounce = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert!(
            within_debounce["usage"]["groups"][0]["fiveHour"]["metrics"].is_null(),
            "5 秒防抖期内不得重复扫盘"
        );

        {
            let mut cache = service.local_quota_cache.lock().await;
            let entry = cache.get_mut(&instance).unwrap();
            entry.checked = Instant::now() - MANUAL_FAILURE_RETRY - Duration::from_secs(1);
        }
        let recovered = service
            .subscription_usage(cfg.clone(), true, true, false)
            .await
            .unwrap();
        assert_eq!(
            recovered["usage"]["groups"][0]["fiveHour"]["metrics"]["usedTokens"], 12_345,
            "超过 5 秒后用户再次展开弹层（真实前端不带 manualRefresh）须立即恢复扫描，无需苦等 60 秒"
        );
        assert!(
            service
                .local_quota_cache
                .lock()
                .await
                .get(&instance)
                .unwrap()
                .succeeded
        );
        service.release().await;
    }

    #[test]
    fn redact_stderr_tokens_hides_embedded_urls_json_and_quoted_credentials() {
        let url_err = r#"Post "https://generativelanguage.googleapis.com/v1/models?key=AIzaSyD12345Secret": dial tcp timeout"#;
        let redacted_url = redact_stderr_tokens(url_err);
        assert!(!redacted_url.contains("AIzaSyD12345Secret"), "{redacted_url}");
        assert!(redacted_url.contains("dial tcp timeout"), "{redacted_url}");

        let quoted_bearer = r#"Authorization: "Bearer super_secret_token""#;
        let redacted_bearer = redact_stderr_tokens(quoted_bearer);
        assert!(!redacted_bearer.contains("super_secret_token"), "{redacted_bearer}");
        assert!(redacted_bearer.contains("Bearer [REDACTED]"), "{redacted_bearer}");

        let json_tokens = r#"{"access_token":"ya29.a0SecretAccess","refresh_token":"1//0gSecretRefresh"}"#;
        let redacted_json = redact_stderr_tokens(json_tokens);
        assert!(!redacted_json.contains("ya29."), "{redacted_json}");
        assert!(!redacted_json.contains("1//0gSecretRefresh"), "{redacted_json}");

        let spaced_json = r#""access_token": "opaque_secret_val" status=503"#;
        let redacted_spaced = redact_stderr_tokens(spaced_json);
        assert!(!redacted_spaced.contains("opaque_secret_val"), "{redacted_spaced}");
        assert!(redacted_spaced.contains("status=503"), "{redacted_spaced}");

        // 覆盖 `=` 分隔后置值、无空格 authorization、Go http.Header 粘连方案与 Basic/OAuth/SAPISIDHASH 等全部认证方案。
        for (raw, leak) in [
            ("access_token= opaque_eq_secret done", "opaque_eq_secret"),
            ("api_key= secret_after_eq ok", "secret_after_eq"),
            ("authorization= secret_auth_eq ok", "secret_auth_eq"),
            (r#"{"authorization":"inline_auth_secret"}"#, "inline_auth_secret"),
            (r#"{"authorization":"Basic dXNlcjpwYXNzMTIz"}"#, "dXNlcjpwYXNzMTIz"),
            (r#"Authorization="OAuth oauth_quoted_tok""#, "oauth_quoted_tok"),
            ("Authorization:[Bearer eyJhbGciOiJIUzI1NiJ9.payload]", "eyJhbGciOiJIUzI1NiJ9"),
            ("Authorization:[Basic dXNlcjpwYXNzMTIz]", "dXNlcjpwYXNzMTIz"),
            ("Authorization:[OAuth oauth_secret_999]", "oauth_secret_999"),
            ("Authorization:[SAPISIDHASH 1700000000_abcdef]", "1700000000_abcdef"),
            ("Authorization: Basic dXNlcjpwYXNzMTIz timeout", "dXNlcjpwYXNzMTIz"),
            ("Authorization: OAuth oauth_secret_999 failed", "oauth_secret_999"),
            (r#"Authorization: Bearer "quoted_second_secret""#, "quoted_second_secret"),
            (r#"Authorization: Basic "quoted_basic_secret""#, "quoted_basic_secret"),
            (r#"\"access_token\":\"escaped_json_secret\""#, "escaped_json_secret"),
            (r#"\"authorization\":\"Basic escaped_basic_secret\""#, "escaped_basic_secret"),
            (r#"Bearer \"escaped_bearer_secret\""#, "escaped_bearer_secret"),
            (r#"access_token=\"escaped_eq_secret\""#, "escaped_eq_secret"),
            (r#"{"token": "json_bare_token_secret"}"#, "json_bare_token_secret"),
            // 多字节 UTF-8 字符落在第 6 字节边界时绝不能 panic 且须完整脱敏。
            (r#"authorization="a中文b""#, "中文"),
            (r#"{"token":"1中文啊"}"#, "中文啊"),
            ("Authorization:[1234中x]", "1234中x"),
        ] {
            let redacted = redact_stderr_tokens(raw);
            assert!(!redacted.contains(leak), "凭据 `{leak}` 泄漏：{redacted}");
        }

        let benign = "HTTP 503 upstream overloaded; basic digest invalid key: missing monkey=1";
        assert_eq!(redact_stderr_tokens(benign), benign);
    }

    #[test]
    fn cli_usage_edge_cases_detect_exit0_auth_and_error_json() {
        // 退出码 0 但 stdout 非 JSON 且 stderr 声明未登录时，必须直接识别为 401。
        assert!(is_cli_usage_unauthenticated(
            None,
            "Error: not logged into antigravity",
            true
        ));
        assert!(!is_cli_usage_unauthenticated(
            Some(&json!({"status": "SUCCESS"})),
            "warning: unauthenticated cache ignored",
            true
        ));
        // 已完成 OAuth 认证（含合法 thread_id 字段，确认 authenticated_email 实际命中）后偶发 503/断网退出，
        // 即使认证行前出现非 glog 未登录文本，也不得误判 401；若认证行后才出现真实未登录则必须判 401。
        let auth_ok_line = "I1204 12:52:40.000000 12345 server_oauth.go:226] OAuth: authenticated successfully as user@example.test";
        assert_eq!(
            crate::antigravity::quota_identity::authenticated_email(auth_ok_line).as_deref(),
            Some("user@example.test")
        );
        let boot_then_503_stderr = format!(
            "Error: You are not logged into Antigravity.\n{auth_ok_line}\nE1204 12:52:41 rpc error: code = Unavailable desc = upstream 503\n"
        );
        assert!(
            !is_cli_usage_unauthenticated(
                Some(&json!({"status": "ERROR", "error": {"code": 503, "message": "unavailable"}})),
                &boot_then_503_stderr,
                false,
            ),
            "结构化 503 错误 JSON 与已完成认证后的偶发断网不得误判 401"
        );
        assert!(
            !is_cli_usage_unauthenticated(None, &boot_then_503_stderr, false),
            "OAuth 成功认证行之后的非 401 错误不得因认证前文本误判 401"
        );
        assert!(
            is_cli_usage_unauthenticated(
                None,
                &format!("{auth_ok_line}\nError: Unauthenticated token revoked\n"),
                false,
            ),
            "OAuth 成功认证行之后若又出现真实 Unauthenticated，必须判 401"
        );
        assert!(
            !is_cli_usage_unauthenticated(
                None,
                "W1204 12:52:39 error getting token source: You are not logged into Antigravity.\nE1204 12:52:40 dial tcp timeout\n",
                false,
            ),
            "纯启动前 glog token source 告警 + 网络超时不得误判 401"
        );
        // 统一错误提取器必须覆盖 message / command.error.* / 字符串 "401" / 小写 unauthenticated，
        // 且退出码 0 返回裸 `{"status":"ERROR"}` 配合 stderr 401 也不得被漏判。
        assert!(is_cli_usage_unauthenticated(
            Some(&json!({"status": "ERROR", "message": "You are not logged into Antigravity."})),
            "",
            false,
        ));
        assert!(is_cli_usage_unauthenticated(
            Some(&json!({"status": "ERROR", "command": {"error": {"code": "401", "status": "unauthenticated"}}})),
            "",
            true,
        ));
        assert!(is_cli_usage_unauthenticated(
            Some(&json!({"status": "ERROR"})),
            "Error: You are not logged into Antigravity.\n",
            true,
        ));

        let err_doc = json!({
            "status": "ERROR",
            "error": { "message": "upstream failed with key=AIzaSySecret123" }
        });
        let detail = cli_usage_json_error_detail(&err_doc).expect("错误 JSON 必须返回诊断错误");
        assert!(detail.contains("ERROR"), "{detail}");
        assert!(!detail.contains("AIzaSySecret123"), "错误 JSON 详情同样必须脱敏：{detail}");
        assert!(cli_usage_json_error_detail(&json!({"status": "SUCCESS"})).is_none());
    }

    #[test]
    fn redact_stderr_tokens_handles_nested_go_percent_q_escaped_quotes() {
        let nested_cookie = r#"\"cookie\":\"sid=\\\"super_secret_cookie\\\"\""#;
        let out_cookie = redact_stderr_tokens(nested_cookie);
        assert!(
            !out_cookie.contains("super_secret_cookie"),
            "Go %q 嵌套转义引号内的 Cookie 绝不能漏脱敏：{out_cookie}"
        );
        let nested_auth = r#"\"authorization\":\"Basic \\\"user:secret_pass\\\"\""#;
        let out_auth = redact_stderr_tokens(nested_auth);
        assert!(
            !out_auth.contains("secret_pass") && !out_auth.contains("user:"),
            "Go %q 嵌套转义引号内的 Basic 凭据绝不能漏脱敏：{out_auth}"
        );
        let nested_secret = r#"\"client_secret\":\"pre\\\"secret_tail\" ok=true"#;
        let out_secret = redact_stderr_tokens(nested_secret);
        assert!(
            !out_secret.contains("secret_tail") && out_secret.contains("ok=true"),
            "Go %q 内层转义引号后半段须完整脱敏且不吞后续字段：{out_secret}"
        );
        // 含字面反斜杠结尾的 %q 字符串（5 个反斜杠 + 引号）须正确闭合且不吞后续文本。
        let trailing_bs = r#"\"token\":\"val\\\\\" after=ok"#;
        let out_bs = redact_stderr_tokens(trailing_bs);
        assert!(
            !out_bs.contains("val") && out_bs.contains("after=ok"),
            "5 反斜杠闭合的 %q 字符串须准确闭合：{out_bs}"
        );
    }

    #[tokio::test]
    async fn observe_quota_identity_reports_scope_mismatch_after_concurrent_switch() {
        let tmp = tempfile::tempdir().unwrap();
        let service = Antigravity::new(tmp.path()).unwrap();
        let config = EnvConfig {
            executable: tmp.path().join("agy.exe").to_string_lossy().into_owned(),
            ..Default::default()
        };
        let initial = service.quota_identity(&config).await;
        // 进入无邮箱待定态（模拟登出或 WSL 尚未确认邮箱态）
        let pending = service
            .update_quota_identity(&config, Some((&initial.scope, None, None, true)))
            .await;
        let stale_scope = pending.scope.clone();
        // 模拟外部并发切号至新账号 B
        let (switched, matched_first) = service
            .observe_quota_identity(
                &config,
                Some((&stale_scope, Some("b@example.com".to_owned()), None, false)),
            )
            .await;
        assert!(matched_first);
        assert_eq!(switched.email.as_deref(), Some("b@example.com"));
        assert_ne!(switched.scope, stale_scope);
        // 随后旧探测持旧 stale_scope 带着同名 b@example.com 回写，必须原子返回 scope_matched == false，防止跨账号污染。
        let (after, matched_stale) = service
            .observe_quota_identity(
                &config,
                Some((
                    &stale_scope,
                    Some("b@example.com".to_owned()),
                    Some("Google AI Ultra"),
                    false,
                )),
            )
            .await;
        assert!(!matched_stale, "旧 scope 回写必须报告 scope_matched = false");
        assert_eq!(after.scope, switched.scope);
        assert!(after.tier().is_none(), "被拒绝的旧观测不得写入新账号 tier");
    }

    #[tokio::test]
    async fn read_pipe_bounded_drains_oversized_stream_without_deadlock() {
        let (mut writer, reader) = tokio::io::duplex(256);
        let payload = vec![b'x'; 128 * 1024];
        let writer_task = tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            writer.write_all(&payload).await.unwrap();
            writer.shutdown().await.unwrap();
        });
        let (buf, overflow) = read_pipe_bounded(reader, 1024).await.unwrap();
        writer_task.await.unwrap();
        assert!(overflow);
        assert_eq!(buf.len(), 1024);
    }
}
