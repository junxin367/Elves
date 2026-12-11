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
/// 方案 C（2026-12-09）：用户主动点击打开额度弹窗时，距上次邮箱核对超过 5 分钟才顺带走一次 TUI 核对邮箱；
/// 自动 60 秒轮询保持纯轻量 `agy usage --json`，不触发 TUI。
const MANUAL_EMAIL_REVALIDATE_MS: u64 = 5 * 60 * 1000;
/// 终端登录等待窗口（5 分钟）：期间跳过 60s 认证冷却与未登录态 30s TUI 阻塞。
const LOGIN_WATCH_TTL: Duration = Duration::from_secs(300);
/// ACP 返回订阅等级变化（无邮箱）触发后台 TUI 邮箱核对的防抖周期（成功确认 5 分钟，瞬时失败 30 秒退避）。
const TIER_CHANGE_REPROBE_COOLDOWN: Duration = Duration::from_secs(300);
const TIER_CHANGE_REPROBE_FAILURE_COOLDOWN: Duration = Duration::from_secs(30);
const MAX_TRANSCRIPT_LINE_BYTES: usize = 16 * 1024 * 1024;
const TIMEZONE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_TIMEZONE_PROBE_BYTES: usize = 16 * 1024;
const TIMEZONE_PROBE: &str = r#"printf '__ELVES_TZ__%s\n' "${TZ-}"; printf '__ELVES_DATE__%s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z %z' 2>/dev/null || true)"; printf '__ELVES_LOCALTIME__%s\n' "$(readlink -f /etc/localtime 2>/dev/null || true)""#;

/// 按实例合并的高优先级账号/额度探测意图，消除 `try_lock` 静默丢弃强探的架构缺陷。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct PendingQuotaProbe {
    pub(super) force_tui_email: bool,
    pub(super) force_tier_refresh: bool,
    pub(super) tier_conflict_origin: bool,
}

impl PendingQuotaProbe {
    fn merge(&mut self, other: Self) {
        self.force_tui_email |= other.force_tui_email;
        self.force_tier_refresh |= other.force_tier_refresh;
        self.tier_conflict_origin |= other.tier_conflict_origin;
    }
}

pub(super) struct CachedQuotaUsage {
    pub(super) config: EnvConfig,
    scope: String,
    /// `None` 表示冷却已被显式清零（或尚无实际查询），彻底消除 Windows 开机不足 11 分钟时 `Instant::checked_sub` 下溢反转为“刚刷新”的问题。
    pub(super) checked: Option<Instant>,
    pub(super) retained: Option<Value>,
    failure: Value,
    tier_probe: Option<(String, Instant)>,
    /// 记录当前 CLI 版本实测不支持 `agy usage`（`< 1.5.22`），避免稳态刷新反复冷启失败子进程；
    /// CLI 配置变化或 `agy update` 成功后自动清零重新探测。
    pub(super) cli_usage_unsupported: bool,
    /// 记录当前 CLI 版本实测不支持 `agy login --status`（`< 1.5.28`），避免反复冷启失败子进程；
    /// CLI 配置变化或 `agy update` 成功后自动清零重新探测。
    pub(super) cli_login_status_unsupported: bool,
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
    #[cfg(test)]
    pub(crate) async fn session_subscription_usage_for(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
        bootstrap_group: Option<&str>,
    ) -> anyhow::Result<Value> {
        self.session_subscription_usage_for_request(
            id,
            allow_probe,
            include_local,
            manual_refresh,
            bootstrap_group,
            false,
        )
        .await
    }

    pub(crate) async fn session_subscription_usage_for_request(
        self: &Arc<Self>,
        id: &str,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
        bootstrap_group: Option<&str>,
        verify_account: bool,
    ) -> anyhow::Result<Value> {
        let parent = super::subagents::parse_id(id).map(|(parent, _)| parent);
        let c = self.conversation(parent.as_deref().unwrap_or(id)).await?;
        self.subscription_usage_for_request(
            c.config,
            allow_probe,
            include_local,
            manual_refresh,
            bootstrap_group,
            verify_account,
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
    #[cfg(test)]
    pub(crate) async fn subscription_usage_for(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
        bootstrap_group: Option<&str>,
    ) -> anyhow::Result<Value> {
        self.subscription_usage_for_request(
            config,
            allow_probe,
            include_local,
            manual_refresh,
            bootstrap_group,
            false,
        )
        .await
    }
    pub(crate) async fn subscription_usage_for_request(
        self: &Arc<Self>,
        config: EnvConfig,
        allow_probe: bool,
        include_local: bool,
        manual_refresh: bool,
        _bootstrap_group: Option<&str>,
        verify_account: bool,
    ) -> anyhow::Result<Value> {
        config.validate()?;
        let initial = self.quota_identity(&config).await;
        let request_scope = initial.scope.clone();
        let binding = crate::quota_snapshot::binding("antigravity", &config);
        let instance = config.instance_id();
        let mut refreshing = false;
        let mut allow_immediate_local = true;
        // 用户要求 AGY 额度查询与 Claude 对齐采用“缓存优先 + 后台异步刷新”，避免 TUI 30 秒超时阻塞弹窗或轮询；
        // 单次失败按短退避（15 秒，手动展开 5 秒后允许重试）快速恢复，并回传 retryAfterMs 防止前端点击顺延退避。
        let owner = if allow_probe && self.is_accepting() {
            let lock = self.lock(&format!("quota-usage:{instance}")).await;
            match lock.try_lock_owned() {
                Ok(guard) => {
                    // 持锁后再复核最新身份（包括同 scope 刚更新的 native_at）、完整快照与缓存新鲜度，消除 TOCTOU 竞态。
                    let latest_owner = self
                        .quota_identities
                        .lock()
                        .await
                        .get(&instance)
                        .cloned()
                        .unwrap_or(initial);
                    let cached_usage = self.quota_snapshots.get(&binding, &latest_owner.scope);
                    let (raw_fresh, has_prior_failure) = {
                        let cache = self.quota_usage_cache.lock().await;
                        let entry = cache.get(&instance);
                        let (fresh, _) =
                            cached_quota_usage(entry, &config, &latest_owner.scope, manual_refresh);
                        let prior_failure = entry.is_some_and(|e| {
                            e.config == config
                                && e.scope == latest_owner.scope
                                && !e.failure.is_null()
                        });
                        (fresh, prior_failure)
                    };
                    // 方案 C（2026-12-09）：仅对「已登录、已有邮箱、且当前无未恢复失败」的稳态账号，
                    // 用户主动点击展开额度弹窗且距上次邮箱核对超 5 分钟时，后台异步走一次 TUI 核对邮箱+额度；
                    // 严禁借此绕过未登录 60s 退避或失败 5s/15s 退避。
                    let force_tui_email = verify_account
                        && !latest_owner.signed_out
                        && latest_owner.email.is_some()
                        && !has_prior_failure
                        && latest_owner.email_stale_for(MANUAL_EMAIL_REVALIDATE_MS);
                    let fresh = raw_fresh && !force_tui_email;
                    if fresh {
                        drop(guard);
                        crate::cache::hit(crate::cache::Kind::AntigravityQuota);
                        latest_owner
                    } else if cached_usage.is_object() || has_prior_failure {
                        // 已有完整快照，或首次无快照但已有失败记录时，统一转入后台异步刷新并立即返回 refreshing: true，
                        // 避免首次失败后每 15 秒轮询同步阻塞 HTTP 连接长达 30 秒。
                        refreshing = true;
                        // 用户要求（2026-12-10）：当 60 秒官方百分比缓存本身新鲜（raw_fresh=true 且无未恢复失败），
                        // 仅因方案 C（超过 5 分钟）后台拉起 TUI 核对邮箱时，允许本次展开立即用新鲜百分比扫盘展示消耗与预测，
                        // 不再因后台邮箱核对连带阻塞首次本地统计；快照本身已过期（!raw_fresh）时仍遵守 AGY-006 跳过。
                        allow_immediate_local = raw_fresh
                            && force_tui_email
                            && !has_prior_failure
                            && cached_usage.is_object();
                        if include_local {
                            self.mark_pending_local_quota_scan(&instance);
                        }
                        let (service, cfg, request_owner) =
                            (self.clone(), config.clone(), latest_owner.clone());
                        tokio::spawn(async move {
                            service
                                .run_quota_usage_with_pending_drain(
                                    guard,
                                    &cfg,
                                    &request_owner,
                                    manual_refresh,
                                    PendingQuotaProbe {
                                        force_tui_email,
                                        force_tier_refresh: false,
                                        tier_conflict_origin: false,
                                    },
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
                                .run_quota_usage_with_pending_drain(
                                    guard,
                                    &cfg,
                                    &request_owner,
                                    manual_refresh,
                                    PendingQuotaProbe {
                                        force_tui_email,
                                        force_tier_refresh: false,
                                        tier_conflict_origin: false,
                                    },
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
                    allow_immediate_local = false;
                    if include_local {
                        self.mark_pending_local_quota_scan(&instance);
                    }
                    initial
                }
            }
        } else {
            initial
        };
        let scope = &owner.scope;
        let mut usage = self.quota_snapshots.get(&binding, scope);
        if usage.is_object() {
            // 用户确认（AGY-006 + 2026-12-10 优化）：
            // - 后台官方刷新在途（refreshing=true）且当前百分比本身陈旧/未知（!allow_immediate_local）时，
            //   仅复用已有缓存明细，避免拿最新转录除以旧百分比污染 lastForecast 并锁死 60 秒本地缓存；
            //   同时已登记 pending_local_quota_scans，待新官方快照发布后在后台立即补扫并落盘。
            // - 若 60 秒官方百分比本身新鲜（allow_immediate_local=true，仅顺带走 5 分钟 TUI 邮箱核对），
            //   立即执行本地扫盘并展示当期消耗与预测，待 TUI 完成后再由后台补扫更新为最新百分比。
            let metrics = if include_local && (!refreshing || allow_immediate_local) {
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
                    entry.config == config && entry.scope == current.scope && !entry.succeeded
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
        let failure = if failure.is_null() {
            &storage_error
        } else {
            &failure
        };
        let cache_status =
            crate::cache::usage_status_with_retry(&usage, failure, refreshing, retry_after);
        Ok(
            json!({"ok":true,"backend":"antigravity","instanceId":instance,
            "accountScope":current.scope,"profile":profile,"usage":usage,"refreshing":refreshing,
            "cacheStatus":cache_status,
            "bootstrapChanged":current.scope!=request_scope && !current.signed_out && usage.is_null()}),
        )
    }

    /// 清除该实例的额度/登录探测时间冷却与 ACP 认证失败冷却，同时保留旧版 CLI 的 `cli_usage_unsupported` 与 `retained` 快照。
    pub async fn clear_login_probe_cooldown(&self, instance_id: &str) {
        if let Some(entry) = self.quota_usage_cache.lock().await.get_mut(instance_id) {
            entry.checked = None;
            entry.failure = Value::Null;
            entry.tier_probe = None;
        }
        self.auth_failure_cooldowns.lock().await.remove(instance_id);
    }

    /// 终端登录开始时同步清理冷却缓存并进入 5 分钟登录等待窗口，返回本次代次 token 防多次点击互相干扰。
    pub async fn begin_login_watch(&self, instance_id: &str) -> u64 {
        self.clear_login_probe_cooldown(instance_id).await;
        let token = self
            .login_watch_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        if let Ok(mut map) = self.login_watch_until.lock() {
            map.insert(
                instance_id.to_owned(),
                (token, Instant::now() + LOGIN_WATCH_TTL),
            );
        }
        token
    }

    pub(crate) fn clear_login_watch(&self, instance_id: &str) {
        if let Ok(mut map) = self.login_watch_until.lock() {
            map.remove(instance_id);
        }
    }

    pub(crate) fn clear_login_watch_if_token(&self, instance_id: &str, token: u64) {
        if let Ok(mut map) = self.login_watch_until.lock()
            && map.get(instance_id).is_some_and(|(cur, _)| *cur == token)
        {
            map.remove(instance_id);
        }
    }

    pub(crate) fn is_in_login_watch(&self, instance_id: &str) -> bool {
        let Ok(mut map) = self.login_watch_until.lock() else {
            return false;
        };
        let now = Instant::now();
        match map.get(instance_id).copied() {
            Some((_, until)) if now < until => true,
            Some(_) => {
                map.remove(instance_id);
                false
            }
            None => false,
        }
    }

    pub(crate) fn is_login_watch_token_active(&self, instance_id: &str, token: u64) -> bool {
        let Ok(mut map) = self.login_watch_until.lock() else {
            return false;
        };
        let now = Instant::now();
        match map.get(instance_id).copied() {
            Some((cur, until)) if cur == token && now < until => true,
            Some((_, until)) if now >= until => {
                map.remove(instance_id);
                false
            }
            _ => false,
        }
    }

    pub(super) fn can_trigger_tier_change_reprobe(&self, instance_id: &str) -> bool {
        let Ok(map) = self.tier_change_reprobe_at.lock() else {
            return false;
        };
        let now = Instant::now();
        !map.get(instance_id).is_some_and(|&(at, succeeded)| {
            let ttl = if succeeded {
                TIER_CHANGE_REPROBE_COOLDOWN
            } else {
                TIER_CHANGE_REPROBE_FAILURE_COOLDOWN
            };
            now.saturating_duration_since(at) < ttl
        })
    }

    pub(super) fn record_tier_change_reprobe_result(&self, instance_id: &str, succeeded: bool) {
        if let Ok(mut map) = self.tier_change_reprobe_at.lock() {
            map.insert(instance_id.to_owned(), (Instant::now(), succeeded));
        }
    }

    fn mark_pending_local_quota_scan(&self, instance_id: &str) {
        if let Ok(mut pending) = self.pending_local_quota_scans.lock() {
            pending.insert(instance_id.to_owned());
        }
    }

    fn take_pending_local_quota_scan(&self, instance_id: &str) -> bool {
        self.pending_local_quota_scans
            .lock()
            .ok()
            .is_some_and(|mut pending| pending.remove(instance_id))
    }

    /// 供设置页查询当前实例是否正在后台执行邮箱/额度探测（`quota-usage` 并发锁被占用或有合并排队意图）。
    pub async fn is_email_probing(&self, instance_id: &str) -> bool {
        let lock = self.lock(&format!("quota-usage:{instance_id}")).await;
        if lock.try_lock().is_err() {
            return true;
        }
        self.pending_quota_probes
            .lock()
            .ok()
            .is_some_and(|map| map.contains_key(instance_id))
    }

    /// 单一按实例合并的后台账号/额度探测编排入口：
    /// 若 `quota-usage:{instance}` 锁正被常规 60s 刷新占用，将高优先级意图合并存入 `pending_quota_probes`，
    /// 由当前持锁者在释放锁前以最新身份接续排空执行，绝不因 `try_lock` 失败而静默丢弃强探。
    pub(super) async fn schedule_quota_probe(
        self: &Arc<Self>,
        config: &EnvConfig,
        owner: &Identity,
        intent: PendingQuotaProbe,
    ) {
        if !self.is_accepting() || config.validate().is_err() {
            return;
        }
        let instance = config.instance_id();
        let lock = self.lock(&format!("quota-usage:{instance}")).await;
        if let Ok(guard) = lock.try_lock_owned() {
            let (service, cfg, request_owner) = (Arc::clone(self), config.clone(), owner.clone());
            tokio::spawn(async move {
                service
                    .run_quota_usage_with_pending_drain(
                        guard,
                        &cfg,
                        &request_owner,
                        intent.force_tui_email,
                        intent,
                    )
                    .await;
            });
        } else if let Ok(mut pending) = self.pending_quota_probes.lock() {
            pending
                .entry(instance)
                .and_modify(|existing| existing.merge(intent))
                .or_insert(intent);
        }
    }

    /// 在单次 `quota-usage:{instance}` 锁生命周期内执行当前探测并排空期间合并的高优先级意图（有界最多补跑 1 轮）；
    /// 若以“已登录但缺邮箱”进入且最终仍未取得邮箱，释放锁后主动广播设置变更，确保前端撤除「正在读取账号邮箱…」。
    async fn run_quota_usage_with_pending_drain(
        self: &Arc<Self>,
        guard: tokio::sync::OwnedMutexGuard<()>,
        config: &EnvConfig,
        initial_owner: &Identity,
        initial_manual_refresh: bool,
        initial_intent: PendingQuotaProbe,
    ) -> Value {
        let instance = config.instance_id();
        let started_missing_email = !initial_owner.signed_out && initial_owner.email.is_none();
        let mut last = self
            .read_quota_account_usage_locked_with_options(
                &guard,
                config,
                initial_owner,
                initial_manual_refresh,
                initial_intent,
            )
            .await;
        // 排空在途期间由「重新读取」/等级冲突/登录后补邮箱合并写入的高优先级意图。
        if self.is_accepting()
            && let Some(follow_up) = self
                .pending_quota_probes
                .lock()
                .ok()
                .and_then(|mut map| map.remove(&instance))
        {
            if follow_up.force_tui_email {
                self.clear_login_probe_cooldown(&instance).await;
            }
            let latest = self.quota_identity(config).await;
            last = self
                .read_quota_account_usage_locked_with_options(
                    &guard,
                    config,
                    &latest,
                    follow_up.force_tui_email,
                    follow_up,
                )
                .await;
        }
        drop(guard);
        // 用户要求（2026-12-10）：若后台刷新在途期间有弹层请求过本地消耗明细（pending_local_quota_scans），
        // 且本次官方刷新已成功落盘新鲜快照，释放 quota-usage 锁后立即顺手补扫一次本地转录并持久化，
        // 避免用户关闭或打开弹层后还需干等下一轮复查才产出消耗与预测。
        if self.take_pending_local_quota_scan(&instance) && self.is_accepting() {
            let latest = self.quota_identity(config).await;
            if !latest.signed_out {
                let official_succeeded = self
                    .quota_usage_cache
                    .lock()
                    .await
                    .get(&instance)
                    .is_some_and(|entry| {
                        entry.config == *config
                            && entry.scope == latest.scope
                            && entry.failure.is_null()
                            && entry.checked.is_some_and(|at| at.elapsed() < USAGE_REFRESH)
                    });
                if official_succeeded {
                    let binding = crate::quota_snapshot::binding("antigravity", config);
                    let mut latest_usage = self.quota_snapshots.get(&binding, &latest.scope);
                    if latest_usage.is_object() {
                        let metrics = self
                            .local_quota_usage(config, &latest, &latest_usage, true)
                            .await;
                        if metrics.is_object()
                            && self.quota_identity(config).await.scope == latest.scope
                        {
                            attach_group_metrics(&mut latest_usage, &metrics);
                            let _ = self.quota_snapshots.publish(
                                &binding,
                                &latest.scope,
                                &latest_usage,
                                true,
                            );
                        }
                    }
                }
            }
        }
        if started_missing_email {
            let still_missing = self
                .quota_identities
                .lock()
                .await
                .get(&instance)
                .is_some_and(|id| !id.signed_out && id.email.is_none());
            if still_missing
                && let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
            {
                controller
                    .engines
                    .shared_settings
                    .instance_settings_changed(&controller, &instance, &serde_json::json!({}));
            }
        }
        last
    }

    /// 从目录缓存的 `agent_info.version` 检查当前实例是否已知为 `agy 1.5.28+`（未知时返回 `None`）。
    pub(crate) async fn cached_cli_supports_1_5_28(&self, instance_id: &str) -> Option<bool> {
        let cat = self.catalog_store.get_fresh(instance_id).await?;
        super::projection::agent_info_supports_1_5_28(&cat.agent_info)
    }

    async fn is_cli_login_status_marked_unsupported(&self, config: &EnvConfig) -> bool {
        let instance = config.instance_id();
        self.quota_usage_cache
            .lock()
            .await
            .get(&instance)
            .filter(|entry| entry.config == *config)
            .is_some_and(|entry| entry.cli_login_status_unsupported)
    }

    async fn mark_cli_login_status_unsupported(&self, config: &EnvConfig, version_epoch: u64) {
        if self
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire)
            != version_epoch
        {
            return;
        }
        let instance = config.instance_id();
        let mut cache = self.quota_usage_cache.lock().await;
        if let Some(entry) = cache
            .get_mut(&instance)
            .filter(|entry| entry.config == *config)
        {
            entry.cli_login_status_unsupported = true;
        } else {
            cache.insert(
                instance,
                CachedQuotaUsage {
                    config: config.clone(),
                    scope: String::new(),
                    checked: None,
                    retained: None,
                    failure: Value::Null,
                    tier_probe: None,
                    cli_usage_unsupported: false,
                    cli_login_status_unsupported: true,
                },
            );
        }
    }

    /// 终端 `agy login` / `agy acp --login` 或交互式纯 `agy` 引导终端结束后调用：
    /// - 优先直接采用终端输出提取的邮箱；若未提取到（例如交互式纯 `agy` 引导终端或无管道降级），
    ///   且 CLI 支持 `agy login --status`（1.5.28+），优先经无窗口 `agy login --status`（~1.2s，无 TUI）
    ///   获取精确登录态与邮箱；
    /// - 随后执行轻量 ACP 目录/订阅探测（约 2 秒，确定登录态与订阅等级 tier）；
    /// - 仅在旧版 CLI 或仍缺邮箱且 ACP 未明确报未登录时，才回退到后台 TUI 邮箱补齐。
    pub async fn on_terminal_login_completed(
        self: &Arc<Self>,
        config: &EnvConfig,
        watch_token: u64,
        terminal_email: Option<String>,
    ) {
        if !self.is_accepting() || config.validate().is_err() {
            return;
        }
        let instance = config.instance_id();
        self.clear_login_watch_if_token(&instance, watch_token);
        self.clear_login_probe_cooldown(&instance).await;
        let mut resolved_email = terminal_email
            .as_deref()
            .and_then(super::quota_identity::email);
        if resolved_email.is_none()
            && !self.is_cli_login_status_marked_unsupported(config).await
            && self.cached_cli_supports_1_5_28(&instance).await != Some(false)
        {
            let version_epoch = self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire);
            match native_cli_login_status(config).await {
                CliLoginStatus::Authenticated { email: Some(email) } => {
                    resolved_email = Some(email);
                }
                CliLoginStatus::Unauthenticated(_) => {
                    // 用户未完成登录即退出终端或原登录凭据已失效：若当前仍记录为已登录则收敛为登出态，
                    // 再直接收尾不再拉起 ACP/TUI 探测。
                    for _ in 0..2 {
                        let current = self.quota_identity(config).await;
                        if current.signed_out {
                            break;
                        }
                        let (out, matched) = self
                            .observe_quota_identity(
                                config,
                                Some((&current.scope, None, None, true)),
                            )
                            .await;
                        if matched || out.signed_out {
                            break;
                        }
                    }
                    return;
                }
                CliLoginStatus::Unsupported => {
                    self.mark_cli_login_status_unsupported(config, version_epoch)
                        .await;
                }
                CliLoginStatus::Authenticated { email: None } | CliLoginStatus::Failed(_) => {}
            }
        }
        if let Some(email) = resolved_email {
            for _ in 0..2 {
                let current = self.quota_identity(config).await;
                let (_, matched) = self
                    .observe_quota_identity(
                        config,
                        Some((&current.scope, Some(email.clone()), None, false)),
                    )
                    .await;
                if matched {
                    break;
                }
            }
        }
        let probe_result = self
            .probe_catalog_with_options(config, "", true, false)
            .await;
        if matches!(&probe_result, Err(err) if super::acp::needs_login(err)) {
            return;
        }
        let latest = self.quota_identity(config).await;
        if latest.email.is_none() {
            self.clear_login_probe_cooldown(&instance).await;
            self.schedule_quota_probe(
                config,
                &latest,
                PendingQuotaProbe {
                    force_tui_email: true,
                    force_tier_refresh: false,
                    tier_conflict_origin: false,
                },
            )
            .await;
        }
    }

    /// 通过 `agy 1.5.28+` 原生无窗口 `agy logout` 清除目标实例保存的 OAuth 凭据，
    /// 并同步排空该实例的共享 ACP 宿主、关闭后台 `quota_tui`、清理认证缓存并将原账号降为 `inactive` 保留档案。
    pub(crate) async fn logout_cli_account(
        self: &Arc<Self>,
        config: &EnvConfig,
    ) -> Result<(), crate::ApiError> {
        config
            .validate()
            .map_err(|err| crate::ApiError::new(400, format!("Antigravity 实例配置无效：{err}")))?;
        let instance = config.instance_id();
        // 串行化同实例退出登录请求，避免并发登出与进程回收竞态。
        let gate = self.lock(&format!("logout:{instance}")).await;
        let _guard = gate.lock().await;
        if self.active_session_count(&instance).await > 0 {
            return Err(crate::ApiError::new(
                409,
                "当前实例存在运行中的会话，请先停止后再退出登录",
            ));
        }
        // 登出前先优雅分离空闲 ACP 运行时、关闭空共享宿主并关闭后台 quota_tui，
        // 避免残留旧认证态的共享宿主或租约与 `agy logout` 竞争；若仍有活跃会话/租约立即返回 409。
        if self.prepare_manual_upgrade(&instance).await.is_err()
            || self.active_session_count(&instance).await > 0
        {
            return Err(crate::ApiError::new(
                409,
                "当前实例存在运行中的会话，请先停止后再退出登录",
            ));
        }
        native_cli_logout(config).await?;
        self.clear_login_watch(&instance);
        self.clear_login_probe_cooldown(&instance).await;
        self.acp_pool
            .drain_hosts_by_instance(&instance, None, "logout");
        self.quota_tui.close_instance(&instance).await;
        {
            let mut cache = self.quota_usage_cache.lock().await;
            if let Some(entry) = cache.get_mut(&instance) {
                entry.checked = None;
                entry.retained = None;
                entry.failure = Value::Null;
                entry.tier_probe = None;
            }
        }
        self.local_quota_cache.lock().await.remove(&instance);
        for _ in 0..2 {
            let current = self.quota_identity(config).await;
            if current.signed_out {
                break;
            }
            let (out, matched) = self
                .observe_quota_identity(config, Some((&current.scope, None, None, true)))
                .await;
            if matched || out.signed_out {
                break;
            }
        }
        self.catalog_store.soft_invalidate(&instance, || {}).await;
        if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade) {
            controller
                .engines
                .shared_settings
                .instance_settings_changed(&controller, &instance, &json!({}));
        }
        Ok(())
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

    /// 支持在用户手动强刷（「重新读取」）或终端登录后跳过冷却与 24 小时缓存，立即触发一次所属实例官方通道账号复核。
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
        // 用户确认方案 C（2026-12-09）：点击设置页「重新读取」（force_reprobe=true）时无条件穿透 24 小时邮箱缓存与冷却，
        // 强制走官方 TUI statusLine + ACP 重新核对当前 CLI 真实邮箱与订阅等级，解决外部 CLI 退出/换号后仍展示旧账号的问题。
        if force_reprobe {
            self.clear_login_probe_cooldown(&instance).await;
        }
        let should_probe_full = if force_reprobe {
            true
        } else if identity.signed_out {
            // 终端登录等待期内不拉起未登录态 30 秒超时的后台 TUI（也不触发 600 秒退避），
            // 由轻量 ACP 探测或登录完成信号第一时间确认登录态后再触发邮箱补齐。
            !self.is_in_login_watch(&instance)
                && identity.has_desktop_login()
                && !self
                    .quota_usage_cache
                    .lock()
                    .await
                    .get(&instance)
                    .is_some_and(|c| {
                        c.config == *config
                            && c.checked.is_some_and(|at| at.elapsed() < TIER_PROBE_RETRY)
                    })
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
                            && c.checked.is_some_and(|at| at.elapsed() < USAGE_REFRESH)
                    });
            if !recent {
                self.schedule_quota_probe(
                    config,
                    &identity,
                    PendingQuotaProbe {
                        force_tui_email: force_reprobe,
                        force_tier_refresh: force_reprobe,
                        tier_conflict_origin: false,
                    },
                )
                .await;
            }
        } else if identity.needs_tier_revalidate() {
            self.spawn_tier_revalidate(
                config,
                &identity.scope,
                identity.email.clone(),
                !force_reprobe,
            )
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
        let (service, cfg, scope) = (Arc::clone(self), config.clone(), expected_scope.to_owned());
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
                            checked: None,
                            retained: None,
                            failure: Value::Null,
                            tier_probe: Some((scope.clone(), now)),
                            cli_usage_unsupported: false,
                            cli_login_status_unsupported: false,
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

    #[cfg(test)]
    async fn read_quota_account_usage(
        self: &Arc<Self>,
        config: &EnvConfig,
        owner: &Identity,
    ) -> Value {
        self.read_quota_account_usage_with_mode(config, owner, false)
            .await
    }

    #[cfg(test)]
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

    #[cfg(test)]
    async fn read_quota_account_usage_locked(
        self: &Arc<Self>,
        guard: tokio::sync::OwnedMutexGuard<()>,
        config: &EnvConfig,
        owner: &Identity,
        manual_refresh: bool,
    ) -> Value {
        self.read_quota_account_usage_locked_with_options(
            &guard,
            config,
            owner,
            manual_refresh,
            PendingQuotaProbe::default(),
        )
        .await
    }

    async fn read_quota_account_usage_locked_with_options(
        self: &Arc<Self>,
        _guard: &tokio::sync::OwnedMutexGuard<()>,
        config: &EnvConfig,
        owner: &Identity,
        manual_refresh: bool,
        intent: PendingQuotaProbe,
    ) -> Value {
        let force_tui_email = intent.force_tui_email;
        let force_tier_refresh = intent.force_tier_refresh;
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
        if !force_tui_email && fresh {
            crate::cache::hit(crate::cache::Kind::AntigravityQuota);
            return previous;
        }
        let mut expected = scope.clone();
        let mut retain_on_error = true;
        let mut failure = Value::Null;
        let mut tui_email_verified = false;
        let (
            mut tier_probe,
            mut cli_usage_unsupported,
            mut cli_login_status_unsupported,
            version_epoch,
        ) = {
            let cache = self.quota_usage_cache.lock().await;
            let epoch = self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire);
            let state = cache
                .get(&instance)
                .filter(|entry| entry.config == *config)
                .map(|entry| {
                    (
                        entry.tier_probe.clone(),
                        entry.cli_usage_unsupported,
                        entry.cli_login_status_unsupported,
                    )
                })
                .unwrap_or((None, false, false));
            (state.0, state.1, state.2, epoch)
        };
        crate::cache::load(crate::cache::Kind::AntigravityQuota);
        // 1.5.28+ 优化（用户要求 2026-12-10）：当需要核验邮箱/登录态（首次、超 24h、强刷或已登出重探）
        // 且 CLI 支持 `agy usage` 与 `agy login --status` 时，优先走无窗口秒级 `agy login --status`（~1.2s），
        // 直接拿到精确邮箱或未登录态，彻底避开脆弱的后台 ConPTY/WSL PTY `quota_tui` 启动与未引导超时；
        // `< 1.5.28` 旧版收到 `unexpected argument "login"` 后记入缓存并无缝回落原有 `QuotaChannel` 策略。
        let needs_email_check =
            force_tui_email || owner.needs_email_revalidate() || owner.signed_out;
        let mut cli_verified_email_now = false;
        let mut cli_confirmed_signed_out = false;
        if needs_email_check
            && !cli_usage_unsupported
            && !cli_login_status_unsupported
            && self.cached_cli_supports_1_5_28(&instance).await != Some(false)
        {
            match native_cli_login_status(config).await {
                CliLoginStatus::Authenticated { email: Some(email) } => {
                    let (updated, matched) = self
                        .observe_quota_identity(config, Some((&expected, Some(email), None, false)))
                        .await;
                    if !matched {
                        return Value::Null;
                    }
                    expected = updated.scope;
                    cli_verified_email_now = true;
                    tui_email_verified = true;
                }
                CliLoginStatus::Unauthenticated(err_msg) => {
                    crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.quota_query_failed",
                        json!({
                            "instanceId": instance,
                            "unauthenticated": true,
                            "source": "cli_login_status",
                            "error": err_msg,
                        }),
                    );
                    let Some(out_scope) = self
                        .mark_quota_unauthenticated(
                            config,
                            &expected,
                            err_msg,
                            &mut failure,
                            &mut retain_on_error,
                        )
                        .await
                    else {
                        return Value::Null;
                    };
                    expected = out_scope;
                    cli_confirmed_signed_out = true;
                }
                CliLoginStatus::Unsupported => {
                    cli_login_status_unsupported = true;
                }
                CliLoginStatus::Authenticated { email: None } | CliLoginStatus::Failed(_) => {}
            }
        }
        // 通道选择策略：
        // - 若 `agy login --status` 已确认邮箱，直接走纯无 TUI 的 `QuotaChannel::Cli`（`agy usage --json` + ACP 等级）；
        // - 已登出态且 CLI 支持 `agy usage --json` 时，优先走秒级 CLI 探测是否仍未登录（1~2 秒识别 401，避免 30 秒 TUI 卡死）；
        // - 已登录且邮箱在 24 小时有效期内、无需强制核对邮箱且支持 `agy usage` 时，稳态走轻量 CLI；
        // - 其余情况（旧版 CLI 不支持 `agy login --status` 且需核验邮箱，或旧版不支持 `agy usage`）走官方 TUI `statusLine`。
        let signed_out_cli_probe =
            !cli_verified_email_now && owner.signed_out && !cli_usage_unsupported;
        let primary = if cli_verified_email_now {
            QuotaChannel::Cli
        } else if signed_out_cli_probe {
            QuotaChannel::Cli
        } else if !force_tui_email
            && !owner.needs_email_revalidate()
            && !owner.signed_out
            && !cli_usage_unsupported
        {
            QuotaChannel::Cli
        } else {
            QuotaChannel::Tui
        };
        let secondary = primary.fallback();
        let effective_signed_out = owner.signed_out && !cli_verified_email_now;
        let effective_force_tier =
            force_tier_refresh || (cli_verified_email_now && owner.signed_out);
        let usage = if cli_confirmed_signed_out {
            Value::Null
        } else {
            match self
                .probe_quota_channel(
                    primary,
                    config,
                    &instance,
                    &expected,
                    effective_signed_out,
                    &mut tier_probe,
                    effective_force_tier,
                    signed_out_cli_probe,
                    cli_verified_email_now,
                )
                .await
            {
                QuotaChannelOutcome::StaleIdentity => return Value::Null,
                QuotaChannelOutcome::Complete {
                    expected: next_expected,
                    mut usage,
                } => {
                    expected = next_expected;
                    if primary == QuotaChannel::Tui {
                        tui_email_verified = true;
                    }
                    // 已登出态经秒级 `agy usage --json` 证实已重新登录但尚缺邮箱时，
                    // 延迟到此处统一走一次官方 TUI 补邮箱与单次 ACP 等级，并完整处理 401/失活/失败全部 5 分支。
                    let mut final_usage = usage.clone();
                    if signed_out_cli_probe
                        && self
                            .quota_identities
                            .lock()
                            .await
                            .get(&instance)
                            .is_some_and(|id| !id.signed_out && id.email.is_none())
                    {
                        match self
                            .probe_quota_channel(
                                QuotaChannel::Tui,
                                config,
                                &instance,
                                &expected,
                                false,
                                &mut tier_probe,
                                force_tier_refresh,
                                false,
                                false,
                            )
                            .await
                        {
                            QuotaChannelOutcome::StaleIdentity => return Value::Null,
                            QuotaChannelOutcome::Complete {
                                expected: tui_expected,
                                usage: tui_usage,
                            } => {
                                expected = tui_expected;
                                final_usage = tui_usage;
                                tui_email_verified = true;
                            }
                            QuotaChannelOutcome::Unauthenticated {
                                expected: tui_expected,
                                error: tui_err,
                            } => {
                                crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                                let _ = crate::diagnostic_log::append_diagnostic_log(
                                    "antigravity.quota_query_failed",
                                    json!({
                                        "instanceId": instance,
                                        "unauthenticated": true,
                                        "error": format!("{tui_err:#}"),
                                    }),
                                );
                                let Some(out_scope) = self
                                    .mark_quota_unauthenticated(
                                        config,
                                        &tui_expected,
                                        format!("{tui_err:#}"),
                                        &mut failure,
                                        &mut retain_on_error,
                                    )
                                    .await
                                else {
                                    return Value::Null;
                                };
                                expected = out_scope;
                                final_usage = Value::Null;
                            }
                            QuotaChannelOutcome::Incomplete {
                                expected: tui_expected,
                                ..
                            }
                            | QuotaChannelOutcome::Failed {
                                expected: tui_expected,
                                ..
                            } => {
                                // TUI 补邮箱瞬时失败/不完整：仅在此退化路径为 Cli 快照补齐单次 ACP 等级与 WSL 时区。
                                expected = tui_expected;
                                let current = self.quota_identity(config).await;
                                if current.scope == expected && !current.signed_out {
                                    expected = self
                                        .ensure_quota_tier_synced(
                                            config,
                                            &instance,
                                            &current,
                                            &mut tier_probe,
                                            false,
                                        )
                                        .await;
                                    if !config.is_local()
                                        && let Some(tz) = native_wsl_time_zone(config).await
                                    {
                                        usage["timeZone"] = json!(tz);
                                    }
                                    final_usage = usage;
                                } else {
                                    return Value::Null;
                                }
                            }
                        }
                    } else if signed_out_cli_probe {
                        // Cli 阶段已从 stderr 拿到邮箱（无需再跑 TUI），补齐一次 ACP 等级与 WSL 时区。
                        let current = self.quota_identity(config).await;
                        if current.scope == expected && !current.signed_out {
                            expected = self
                                .ensure_quota_tier_synced(
                                    config,
                                    &instance,
                                    &current,
                                    &mut tier_probe,
                                    force_tier_refresh,
                                )
                                .await;
                            if !config.is_local()
                                && let Some(tz) = native_wsl_time_zone(config).await
                            {
                                usage["timeZone"] = json!(tz);
                            }
                            final_usage = usage;
                        }
                    }
                    if !cli_usage_unsupported && (primary == QuotaChannel::Cli || force_tui_email) {
                        // 稳态 CLI 成功，或显式邮箱核对（force_tui_email）且 CLI 支持 `agy usage --json` 时，
                        // 受跟踪地异步释放后台 TUI 进程（首次冷启动普通 TUI 读暂留待下周期 CLI 确认版本后再回收，避免旧版 CLI 重复冷启）。
                        self.quota_tui.close_instance_detached(&instance).await;
                    }
                    final_usage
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
                    let (next_expected, next_signed_out, primary_error, reason) =
                        match primary_fallback {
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
                    let (trigger_event, success_event, fail_event, primary_err_key) =
                        match secondary {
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
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        trigger_event,
                        trigger_payload,
                    );

                    // 用户要求（2026-12-04/12-05）：主通道非 401 失败或不完整时，统一对称降级到备选官方通道；
                    // 任一通道明确返回 401 未登录时均立即标记登出并清空快照，不跨通道重试。
                    // TUI 失败回退到 Cli 时严禁透传 `force_tier_refresh`（避免未核对邮箱就用无邮箱 ACP 新等级覆写旧账号档案）。
                    let secondary_force_tier = if secondary == QuotaChannel::Tui {
                        effective_force_tier
                    } else {
                        false
                    };
                    match self
                        .probe_quota_channel(
                            secondary,
                            config,
                            &instance,
                            &expected,
                            next_signed_out,
                            &mut tier_probe,
                            secondary_force_tier,
                            false,
                            false,
                        )
                        .await
                    {
                        QuotaChannelOutcome::StaleIdentity => return Value::Null,
                        QuotaChannelOutcome::Complete {
                            expected: fb_expected,
                            usage,
                        } => {
                            expected = fb_expected;
                            if secondary == QuotaChannel::Tui {
                                tui_email_verified = true;
                            }
                            if secondary == QuotaChannel::Cli {
                                // 外部手动升级 CLI 后由 TUI 回退到 `agy usage --json` 成功时，自愈清零旧版不支持标记并异步回收空闲 TUI。
                                cli_usage_unsupported = false;
                                self.quota_tui.close_instance_detached(&instance).await;
                            }
                            let mut ok_payload = json!({
                                "instanceId": instance,
                                "reason": reason,
                            });
                            if let Some(err) = &primary_error {
                                ok_payload[primary_err_key] = json!(format!("{err:#}"));
                            }
                            let _ = crate::diagnostic_log::append_diagnostic_log(
                                success_event,
                                ok_payload,
                            );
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
                                .unwrap_or_else(|| {
                                    format!("{} 主通道未返回完整的分组额度", primary.label())
                                });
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
                                    format!(
                                        "{err:#}；{} 兜底未返回完整的分组额度",
                                        secondary.label()
                                    ),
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
                                .unwrap_or_else(|| {
                                    format!("{} 未返回完整的分组额度", primary.label())
                                });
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
                                format!(
                                    "{primary_desc}（{} 兜底亦失败：{fb_err:#}）",
                                    secondary.label()
                                ),
                            );
                            Value::Null
                        }
                    }
                }
            }
        };
        if intent.tier_conflict_origin {
            // 仅在真正执行完等级冲突核对后落位防抖：TUI 核实成功记 5 分钟防抖，瞬时失败仅 30 秒短退避。
            self.record_tier_change_reprobe_result(&instance, tui_email_verified);
        }
        if self.quota_identity(config).await.scope != expected {
            return Value::Null;
        }
        if failure.is_null() && !crate::quota_snapshot::complete(&usage) {
            failure = crate::cache::failure(
                "incomplete",
                "所属 Antigravity CLI 没有返回完整的分组额度，已保留上次记录",
            );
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
            let epoch_changed = self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire)
                != version_epoch;
            let effective_cli_unsupported = if epoch_changed {
                false
            } else {
                cli_usage_unsupported
            };
            let effective_login_status_unsupported = if epoch_changed {
                false
            } else {
                cli_login_status_unsupported
            };
            cache.insert(
                instance,
                CachedQuotaUsage {
                    config: config.clone(),
                    checked: Some(Instant::now()),
                    scope: expected,
                    retained: retained.is_object().then(|| retained.clone()),
                    failure,
                    tier_probe,
                    cli_usage_unsupported: effective_cli_unsupported,
                    cli_login_status_unsupported: effective_login_status_unsupported,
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
        force_tier_refresh: bool,
    ) -> Option<(String, Value)> {
        // 查询期间账号已切换时丢弃旧 TUI 回调，不将它绑定到新账号。
        if self.quota_identity(config).await.scope != *scope {
            return None;
        }
        let email = raw["email"].as_str().and_then(super::quota_identity::email);
        let tier = sanitize_subscription_type(raw["plan_tier"].as_str());
        let renewed = self
            .update_quota_identity(config, Some((scope, email.clone(), tier.as_deref(), false)))
            .await;
        if renewed.signed_out || renewed.email != email {
            return None;
        }
        let expected = self
            .ensure_quota_tier_synced(
                config,
                instance,
                &renewed,
                tier_probe,
                force_tier_refresh && tier.is_none(),
            )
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
        force_tier_refresh: bool,
        defer_cli_post_enrich: bool,
        email_verified_now: bool,
    ) -> QuotaChannelOutcome {
        match channel {
            QuotaChannel::Cli => match native_cli_usage(config).await {
                Ok((doc, stderr_email)) => match self
                    .apply_cli_usage_snapshot(
                        config,
                        expected_signed_out,
                        instance,
                        expected_scope,
                        &doc,
                        stderr_email,
                        tier_probe,
                        force_tier_refresh,
                        defer_cli_post_enrich,
                        email_verified_now,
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
                        .is_some_and(|e| e.is_backend_auth_required());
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
            },
            QuotaChannel::Tui => match self.quota_tui.read(config, expected_scope).await {
                Ok(raw) => match self
                    .apply_tui_usage_snapshot(
                        config,
                        instance,
                        expected_scope,
                        &raw,
                        tier_probe,
                        force_tier_refresh,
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
                        .is_some_and(|e| e.is_backend_auth_required());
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
        force_tier_refresh: bool,
        defer_post_enrich: bool,
        email_verified_now: bool,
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
                .observe_quota_identity(config, Some((scope, stderr_email.clone(), None, false)))
                .await;
            // 无邮箱且非登出恢复时 scope 必须不变；从 signed_out 恢复时会主动轮转新 scope 防在途 401 反写。
            if !scope_matched
                || updated.signed_out
                || (stderr_email.is_some() && updated.email != stderr_email)
                || (stderr_email.is_none() && !expected_signed_out && updated.scope != *scope)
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
        if defer_post_enrich {
            return Some((current.scope, normalized));
        }
        // 未从 CLI stderr 或前置 `agy login --status` 核验真实邮箱时，严禁借 `force_tier_refresh` 强行覆写旧账号的订阅等级。
        let cli_force_tier = force_tier_refresh && (stderr_email.is_some() || email_verified_now);
        let expected = self
            .ensure_quota_tier_synced(config, instance, &current, tier_probe, cli_force_tier)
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
        force_tier_refresh: bool,
    ) -> String {
        let mut expected = renewed.scope.clone();
        // 用户明确要求通过两个官方通道分别补齐账号和版本：
        // - 首次缺等级或显式要求刷新等级（如「重新读取」/等级冲突核实后）时同步补齐一次；
        // - 已有等级但距上次自然更新超过 24 小时定期复核周期时，先继续返回已有等级不阻塞展示，并在后台静默复核更新。
        if renewed.tier().is_none() || force_tier_refresh {
            let in_cooldown = !force_tier_refresh
                && tier_probe.as_ref().is_some_and(|(probed_scope, at)| {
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
                scan_local_transcript_windows_detailed(
                    &gemini_root,
                    &specs_for_scan,
                    &prices,
                    scan_now,
                )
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
    if !config.is_local() && super::wsl_lifecycle::check_wsl_backoff(&config.distribution).is_some()
    {
        return None;
    }
    // 登记到命令结束：`agy update` 看到有进程在运行就让路；登记不加锁、不等待，不会拖住这次查询。
    let _lease = super::agy_update::lease_helper(config);
    let (mut cmd, wsl_token) = build_graceful_isolated_cli_command(config, &["models"]).ok()?;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let job = super::wsl_lifecycle::OptionalProcessJob::attach(&child);
    // 用 WslCommandDropGuard 托管 child + job：即便外层异步 Future 被取消提前 drop，
    // WSL 实例也会移交后台任务走 Linux 侧优雅收敛后再释放 job（AGY-012）。
    let mut guard =
        super::wsl_lifecycle::WslCommandDropGuard::new(config.clone(), wsl_token, child, job);
    let outcome = tokio::time::timeout(Duration::from_secs(10), async {
        let child = guard.child_mut();
        let stdout = child.stdout.take().context("stdout 不可用")?;
        let stderr = child.stderr.take().context("stderr 不可用")?;
        let (out_res, err_res) = tokio::join!(
            read_pipe_bounded(stdout, 64 * 1024),
            read_pipe_bounded(stderr, 16 * 1024),
        );
        let (stdout_bytes, _) = out_res?;
        let (stderr_bytes, _) = err_res.unwrap_or_default();
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status, stdout_bytes, stderr_bytes))
    })
    .await;
    let (status, stdout_bytes, stderr_bytes) = match outcome {
        Ok(Ok(res)) => {
            guard.finish_normal();
            res
        }
        _ => {
            guard.finalize(true).await;
            return None;
        }
    };
    let stdout_text = super::wsl_lifecycle::decode_wsl_output(&stdout_bytes);
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
    if !config.is_local() {
        let wsl_err = super::wsl_lifecycle::extract_wsl_system_error(&stdout_bytes, &stderr_bytes);
        if wsl_err.is_some()
            || (!status.success()
                && (super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stdout_text,
                    status.code(),
                ) || super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stderr_text,
                    status.code(),
                )))
        {
            let detail = wsl_err
                .or_else(|| cli_usage_stderr_summary(&stderr_text))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{status}）"));
            super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, detail);
            return None;
        }
        super::wsl_lifecycle::record_wsl_success(&config.distribution);
    }
    if !status.success() {
        return None;
    }
    parse_agy_models_stdout(&stdout_text)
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

// 向后兼容保留：本机路径直接复用本构造器；WSL 短命令生产路径已切换至 `wsl_lifecycle::build_wsl_graceful_command`
// （含独立进程组优雅收敛与 `ELVES_AGY_CMD_TOKEN`），保留本函数 WSL 分支以维持现有 `usage::tests` 契约兼容，
// 计划待 `usage/tests.rs` 契约测试同步迁移至 `wsl_lifecycle` 后于 v0.2.x 移除 WSL 兼容分支。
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

/// 构造隔离的官方短命令：本机直起 `agy`，WSL 经 `wsl_lifecycle` 单行进程组优雅退出包装，
/// 防止慢退出/阻塞 Windows Interop MCP 子进程因 Windows 侧 `ProcessJob` 强杀导致 Linux 孤儿与 VMBus 泄漏（AGY-012）。
fn build_graceful_isolated_cli_command(
    config: &EnvConfig,
    program_args: &[&str],
) -> anyhow::Result<(Command, Option<String>)> {
    if config.is_local() {
        let mut cmd = build_isolated_cli_command(config)?;
        cmd.args(program_args);
        Ok((cmd, None))
    } else {
        let token = super::wsl_lifecycle::next_wsl_cmd_token();
        let cmd = super::wsl_lifecycle::build_wsl_graceful_command(config, &token, program_args)?;
        Ok((cmd, Some(token)))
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
    // 实机 agy 1.5.27 未登录执行 `agy usage` / `agy models` 输出：
    // `Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.`
    lower.contains("not logged into antigravity")
        || lower.contains("authentication required")
        || lower.contains("unauthenticated")
        || lower.contains("please sign in")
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
            if fields
                .messages
                .iter()
                .any(|msg| is_unauthenticated_message(msg))
            {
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
    bytes.len() > 7
        && bytes[..6].eq_ignore_ascii_case(b"bearer")
        && matches!(bytes[6], b' ' | b'\t')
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
    if bytes[start] == b'\\' && start + 1 < bytes.len() && matches!(bytes[start + 1], b'"' | b'\'')
    {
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
                            return Some((open_str, start + 2, j + k, Some(raw_close), j + k + 1));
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
            let matched = SENSITIVE_KEYS
                .iter()
                .find_map(|&(key, require_eq_unless_quoted)| {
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
                if p + 1 < bytes.len() && bytes[p] == b'\\' && matches!(bytes[p + 1], b'"' | b'\'')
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
        Some(msg) if !msg.is_empty() => {
            format!("Antigravity usage 返回错误状态（{status}）：{msg}")
        }
        _ => format!("Antigravity usage 返回错误状态（{status}）"),
    })
}

/// 经目标实例官方无窗口 `agy usage --json` 获取账户额度（1.5.22+ 稳态主通道及 TUI 失败兜底共用）。
/// 用户要求（2026-12-05）：不再回退到 `agy -p "/usage"`，低版本不认识该子命令时以 `CliUsageUnsupportedError` 明确标识。
async fn native_cli_usage(config: &EnvConfig) -> anyhow::Result<(Value, Option<String>)> {
    if !config.is_local()
        && let Some((remaining, last_err)) =
            super::wsl_lifecycle::check_wsl_backoff(&config.distribution)
    {
        anyhow::bail!(
            "{}",
            super::wsl_lifecycle::format_wsl_backoff_error(
                &config.distribution,
                remaining,
                &last_err
            )
        );
    }
    // 登记到命令结束：`agy update` 看到有进程在运行就让路；登记不加锁、不等待，不会拖住这次查询。
    let _lease = super::agy_update::lease_helper(config);
    let (mut cmd, wsl_token) = build_graceful_isolated_cli_command(config, &["usage", "--json"])?;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("无法启动 Antigravity usage 兜底进程")?;
    // 绑定 Windows Job Object 仅作为最后兜底，并由 WslCommandDropGuard 提供 Future 取消保护：
    // 正常路径由 Linux 包装器先收敛全部子进程并待 wsl.exe 退出后再释放；
    // 超时/取消/异常路径先向 Linux 侧精准发 POSIX TERM -> KILL，绝不先硬杀 Windows 端制造 VMBus 通道泄漏（AGY-012）。
    let job = super::wsl_lifecycle::OptionalProcessJob::attach(&child);
    let mut guard =
        super::wsl_lifecycle::WslCommandDropGuard::new(config.clone(), wsl_token, child, job);
    let outcome = tokio::time::timeout(CLI_USAGE_FALLBACK_TIMEOUT, async {
        let child = guard.child_mut();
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
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status, stdout_bytes, stderr_bytes, stdout_overflow))
    })
    .await;
    let (status, stdout_bytes, stderr_bytes, stdout_overflow) = match outcome {
        Ok(Ok(tuple)) => {
            guard.finish_normal();
            tuple
        }
        Ok(Err(err)) => {
            guard.finalize(true).await;
            return Err(err);
        }
        Err(_) => {
            guard.finalize(true).await;
            anyhow::bail!("Antigravity usage 兜底读取超时");
        }
    };
    anyhow::ensure!(!stdout_overflow, "Antigravity usage 输出超过大小限制");
    let success = status.success();
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
    let text = super::wsl_lifecycle::decode_wsl_output(&stdout_bytes);
    if !config.is_local() {
        let wsl_system_err =
            super::wsl_lifecycle::extract_wsl_system_error(&stdout_bytes, &stderr_bytes);
        let is_wsl_sys = wsl_system_err.is_some()
            || (!success
                && (super::wsl_lifecycle::is_wsl_service_resource_error(&text, status.code())
                    || super::wsl_lifecycle::is_wsl_service_resource_error(
                        &stderr_text,
                        status.code(),
                    )));
        if is_wsl_sys {
            let detail = wsl_system_err
                .or_else(|| cli_usage_stderr_summary(&stderr_text))
                .or_else(|| cli_usage_stderr_summary(&text))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{status}）"));
            super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, &detail);
            anyhow::bail!("Antigravity usage WSL 系统异常（{status}）：{detail}");
        }
        super::wsl_lifecycle::record_wsl_success(&config.distribution);
    }
    let stderr_email = stderr_text
        .lines()
        .find_map(super::quota_identity::authenticated_email);
    let json_slice = text
        .find('{')
        .map(|idx| &text[idx..])
        .unwrap_or(text.as_str());
    let doc = serde_json::from_str::<Value>(json_slice.trim());
    // 先判定旧版不支持 `agy usage` 子命令，避免旧版 stderr 夹带登录前告警时被误判为 401 登出。
    if (!success || doc.is_err()) && cli_usage_subcommand_unsupported(&stderr_text) {
        return Err(anyhow::Error::new(CliUsageUnsupportedError));
    }
    if is_cli_usage_unauthenticated(doc.as_ref().ok(), &stderr_text, success) {
        return Err(super::ApiError::backend_auth_required("Antigravity 当前实例未登录").into());
    }
    if !success {
        if let Some(summary) = cli_usage_stderr_summary(&stderr_text).or_else(|| {
            doc.is_err()
                .then(|| cli_usage_stderr_summary(&text))
                .flatten()
        }) {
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
    Ok((doc, stderr_email))
}

const CLI_LOGIN_STATUS_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_CLI_AUTH_OUTPUT: usize = 64 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum CliLoginStatus {
    Authenticated { email: Option<String> },
    Unauthenticated(String),
    Unsupported,
    Failed(String),
}

/// 解析 `agy login --status`（1.5.28+）的退出码与输出。
/// 实测旧版 `1.5.27` 会返回退出码 `0` 并在 stderr 打印 `Error: unexpected argument "login".`，
/// 因此必须优先识别不支持提示，绝不能仅凭退出码 `0` 误判已登录。
pub(super) fn parse_cli_login_status(
    success: bool,
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
) -> CliLoginStatus {
    let clean_stdout = super::quota_identity::strip_ansi_sequences(stdout);
    let clean_stderr = super::quota_identity::strip_ansi_sequences(stderr);
    let combined = if clean_stderr.is_empty() {
        clean_stdout.clone()
    } else if clean_stdout.is_empty() {
        clean_stderr.clone()
    } else {
        format!("{clean_stdout}\n{clean_stderr}")
    };
    let lower_combined = combined.to_ascii_lowercase();
    if lower_combined.contains("unexpected argument \"login\"")
        || lower_combined.contains("unknown command \"login\"")
        || lower_combined.contains("unknown flag: --status")
        || lower_combined.contains("flag provided but not defined: -status")
    {
        return CliLoginStatus::Unsupported;
    }
    // 必须先判定否定语义再判定肯定子串，避免退出码 0 时 `"Not signed in"` 包含 `"signed in"` 被误判为已登录。
    if lower_combined.contains("not signed in")
        || lower_combined.contains("not logged in")
        || lower_combined.contains("not authenticated")
        || lower_combined.contains("no saved credentials")
        || lower_combined.contains("unauthenticated")
        || lower_combined.contains("please sign in")
    {
        return CliLoginStatus::Unauthenticated("Antigravity 当前实例未登录".to_owned());
    }
    let found_email = super::quota_identity::extract_terminal_login_email(&combined);
    let lower_stdout = clean_stdout.to_ascii_lowercase();
    if success {
        if found_email.is_some()
            || lower_stdout.contains("signed in")
            || lower_stdout.contains("logged in")
            || lower_stdout.contains("authenticated")
        {
            return CliLoginStatus::Authenticated { email: found_email };
        }
        return CliLoginStatus::Failed(
            cli_usage_stderr_summary(&clean_stderr)
                .unwrap_or_else(|| "Antigravity login --status 未返回有效认证信息".to_owned()),
        );
    }
    let looks_like_runtime_error = lower_combined.contains("timeout")
        || lower_combined.contains("timed out")
        || lower_combined.contains("connection refused")
        || lower_combined.contains("dns")
        || lower_combined.contains("dial tcp")
        || lower_combined.contains("eof")
        || lower_combined.contains("failed to")
        || lower_combined.contains("error:");
    if exit_code == Some(1) && !looks_like_runtime_error {
        return CliLoginStatus::Unauthenticated("Antigravity 当前实例未登录".to_owned());
    }
    CliLoginStatus::Failed(
        cli_usage_stderr_summary(&combined)
            .unwrap_or_else(|| format!("Antigravity login --status 退出异常（{exit_code:?}）")),
    )
}

/// 通过官方无窗口 `agy login --status`（1.5.28+）查询登录态与官方邮箱，耗时约 1.2s，
/// 不受未完成首次引导（`onboardingComplete: false`）阻挡且无需启动后台 TUI。
async fn native_cli_login_status(config: &EnvConfig) -> CliLoginStatus {
    if !config.is_local()
        && let Some((remaining, last_err)) =
            super::wsl_lifecycle::check_wsl_backoff(&config.distribution)
    {
        return CliLoginStatus::Failed(super::wsl_lifecycle::format_wsl_backoff_error(
            &config.distribution,
            remaining,
            &last_err,
        ));
    }
    let _lease = super::agy_update::lease_helper(config);
    let (mut cmd, wsl_token) =
        match build_graceful_isolated_cli_command(config, &["login", "--status"]) {
            Ok(pair) => pair,
            Err(err) => {
                return CliLoginStatus::Failed(format!(
                    "无法构造 agy login --status 命令：{err:#}"
                ));
            }
        };
    let child = match cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(err) => return CliLoginStatus::Failed(format!("无法启动 agy login --status：{err}")),
    };
    let job = super::wsl_lifecycle::OptionalProcessJob::attach(&child);
    let mut guard =
        super::wsl_lifecycle::WslCommandDropGuard::new(config.clone(), wsl_token, child, job);
    let outcome = tokio::time::timeout(CLI_LOGIN_STATUS_TIMEOUT, async {
        let child = guard.child_mut();
        let stdout = child.stdout.take().context("stdout 不可用")?;
        let stderr = child.stderr.take().context("stderr 不可用")?;
        let (out_res, err_res) = tokio::join!(
            read_pipe_bounded(stdout, MAX_CLI_AUTH_OUTPUT),
            read_pipe_bounded(stderr, MAX_CLI_AUTH_OUTPUT),
        );
        let (stdout_bytes, _) = out_res.unwrap_or_default();
        let (stderr_bytes, _) = err_res.unwrap_or_default();
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status, stdout_bytes, stderr_bytes))
    })
    .await;
    let (status, stdout_bytes, stderr_bytes) = match outcome {
        Ok(Ok(tuple)) => {
            guard.finish_normal();
            tuple
        }
        Ok(Err(err)) => {
            guard.finalize(true).await;
            return CliLoginStatus::Failed(format!("读取 agy login --status 输出失败：{err:#}"));
        }
        Err(_) => {
            guard.finalize(true).await;
            return CliLoginStatus::Failed("Antigravity login --status 读取超时".to_owned());
        }
    };
    let stdout_text = super::wsl_lifecycle::decode_wsl_output(&stdout_bytes);
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
    if !config.is_local() {
        let wsl_system_err =
            super::wsl_lifecycle::extract_wsl_system_error(&stdout_bytes, &stderr_bytes);
        if wsl_system_err.is_some()
            || (!status.success()
                && (super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stdout_text,
                    status.code(),
                ) || super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stderr_text,
                    status.code(),
                )))
        {
            let detail = wsl_system_err
                .or_else(|| cli_usage_stderr_summary(&stderr_text))
                .or_else(|| cli_usage_stderr_summary(&stdout_text))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{status}）"));
            super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, &detail);
            return CliLoginStatus::Failed(format!(
                "Antigravity login --status WSL 系统异常（{status}）：{detail}"
            ));
        }
        super::wsl_lifecycle::record_wsl_success(&config.distribution);
    }
    parse_cli_login_status(status.success(), status.code(), &stdout_text, &stderr_text)
}

/// 通过官方无窗口 `agy logout`（1.5.28+）清除当前实例保存的 OAuth 凭据。
async fn native_cli_logout(config: &EnvConfig) -> Result<(), crate::ApiError> {
    let _lease = super::agy_update::lease_helper(config);
    let (mut cmd, wsl_token) = build_graceful_isolated_cli_command(config, &["logout"])
        .map_err(|err| crate::ApiError::new(500, format!("无法构造 agy logout 命令：{err:#}")))?;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|err| crate::ApiError::new(500, format!("无法启动 agy logout：{err}")))?;
    let job = super::wsl_lifecycle::OptionalProcessJob::attach(&child);
    let mut guard =
        super::wsl_lifecycle::WslCommandDropGuard::new(config.clone(), wsl_token, child, job);
    let outcome = tokio::time::timeout(CLI_LOGIN_STATUS_TIMEOUT, async {
        let child = guard.child_mut();
        let stdout = child.stdout.take().context("stdout 不可用")?;
        let stderr = child.stderr.take().context("stderr 不可用")?;
        let (out_res, err_res) = tokio::join!(
            read_pipe_bounded(stdout, MAX_CLI_AUTH_OUTPUT),
            read_pipe_bounded(stderr, MAX_CLI_AUTH_OUTPUT),
        );
        let (stdout_bytes, _) = out_res.unwrap_or_default();
        let (stderr_bytes, _) = err_res.unwrap_or_default();
        let status = child.wait().await?;
        Ok::<_, anyhow::Error>((status, stdout_bytes, stderr_bytes))
    })
    .await;
    let (status, stdout_bytes, stderr_bytes) = match outcome {
        Ok(Ok(tuple)) => {
            guard.finish_normal();
            tuple
        }
        Ok(Err(err)) => {
            guard.finalize(true).await;
            return Err(crate::ApiError::new(
                500,
                format!("执行 agy logout 失败：{err:#}"),
            ));
        }
        Err(_) => {
            guard.finalize(true).await;
            return Err(crate::ApiError::new(504, "执行 agy logout 超时"));
        }
    };
    let stdout_text = super::wsl_lifecycle::decode_wsl_output(&stdout_bytes);
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
    if !config.is_local() {
        let wsl_system_err =
            super::wsl_lifecycle::extract_wsl_system_error(&stdout_bytes, &stderr_bytes);
        if wsl_system_err.is_some()
            || (!status.success()
                && (super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stdout_text,
                    status.code(),
                ) || super::wsl_lifecycle::is_wsl_service_resource_error(
                    &stderr_text,
                    status.code(),
                )))
        {
            let detail = wsl_system_err
                .or_else(|| cli_usage_stderr_summary(&stderr_text))
                .or_else(|| cli_usage_stderr_summary(&stdout_text))
                .unwrap_or_else(|| format!("wsl.exe 异常退出（{status}）"));
            super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, &detail);
            return Err(crate::ApiError::new(
                503,
                format!("退出登录失败（WSL 系统异常）：{detail}"),
            ));
        }
        super::wsl_lifecycle::record_wsl_success(&config.distribution);
    }
    let clean_stdout = super::quota_identity::strip_ansi_sequences(&stdout_text);
    let clean_stderr = super::quota_identity::strip_ansi_sequences(&stderr_text);
    let lower = format!("{clean_stdout}\n{clean_stderr}").to_ascii_lowercase();
    if lower.contains("unexpected argument \"logout\"")
        || lower.contains("unknown command \"logout\"")
    {
        return Err(crate::ApiError::new(
            409,
            "当前 Antigravity CLI 版本不支持命令行退出登录（需要 agy 1.5.28 及以上），请先升级后重试",
        ));
    }
    if !status.success() {
        let detail = cli_usage_stderr_summary(&clean_stderr)
            .or_else(|| cli_usage_stderr_summary(&clean_stdout))
            .unwrap_or_else(|| format!("退出码 {:?}", status.code()));
        return Err(crate::ApiError::new(502, format!("退出登录失败：{detail}")));
    }
    Ok(())
}

fn normalize_tui_usage(raw: &Value, observed_at: u64, host_local: bool) -> Value {
    let Some(quotas) = raw["quota"].as_object() else {
        return Value::Null;
    };
    let mut groups = std::collections::BTreeMap::<String, Vec<Value>>::new();
    for (id, bucket) in quotas {
        let Some((group, window)) = id.rsplit_once('-') else {
            continue;
        };
        if !matches!(window, "5h" | "weekly" | "7d") {
            continue;
        }
        let mut bucket = bucket.clone();
        if !bucket.is_object() {
            continue;
        }
        bucket["id"] = json!(id);
        bucket["window"] = json!(window);
        groups.entry(group.to_owned()).or_default().push(bucket);
    }
    let groups: Vec<_> = groups
        .into_iter()
        .map(|(id, buckets)| {
            let name = match id.as_str() {
                "gemini" => "Gemini Models",
                "3p" => "Claude and GPT models",
                _ => &id,
            };
            json!({"name":name,"buckets":buckets})
        })
        .collect();
    normalize_cli_usage(
        &json!({"status":"SUCCESS","command":{"data":{"groups":groups}}}),
        observed_at,
        host_local,
    )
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
        let id = if slug.is_empty() {
            "default".into()
        } else {
            slug
        };
        let label = name.trim().chars().take(24).collect::<String>();
        (
            id,
            if label.is_empty() {
                "默认".into()
            } else {
                label
            },
        )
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

pub(crate) fn normalize_cli_usage(raw: &Value, observed_at: u64, host_local: bool) -> Value {
    if raw["status"] != "SUCCESS" {
        return Value::Null;
    }
    let Some(raw_groups) = raw["command"]["data"]["groups"].as_array() else {
        return Value::Null;
    };
    let mut groups = Vec::new();
    for group in raw_groups {
        let Some(name) = group["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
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
    let checked = cached.checked?;
    let cooldown = quota_cache_cooldown(cached, false);
    cooldown
        .checked_sub(checked.elapsed())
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
    let recent = cached.is_some_and(|c| {
        c.checked
            .is_some_and(|at| at.elapsed() < quota_cache_cooldown(c, manual_refresh))
    });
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

fn active_local_window_specs(usage: &Value, changed_at: u64, now: u64) -> Vec<ActiveWindowSpec> {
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
            let contains_bytes =
                |needle: &[u8]| line_buf.windows(needle.len()).any(|w| w == needle);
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
            file_bad_at_ms = file_bad_at_ms.max(if mtime_ms > 0 {
                mtime_ms
            } else {
                observed_at_ms
            });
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
            if let Some(v) = row[&long_key]
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
            {
                return Some(v);
            }
        }
        row[base_key]
            .as_f64()
            .filter(|n| n.is_finite() && *n >= 0.0)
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

fn build_native_wsl_time_zone_command(config: &EnvConfig) -> tokio::process::Command {
    // 时区补读同样是后台命令，不能因仅调用 sh/date 就遗漏 WSL 宿主的隐藏设置与 kill_on_drop 清理保护。
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command
        .args([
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
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn native_wsl_time_zone(config: &EnvConfig) -> Option<String> {
    if config.is_local() || !cfg!(windows) {
        return None;
    }
    if super::wsl_lifecycle::check_wsl_backoff(&config.distribution).is_some() {
        return None;
    }
    let mut command = build_native_wsl_time_zone_command(config);
    let child = command.spawn().ok()?;
    // 复用有界并发读取与超时强杀回收，避免超时/取消后遗留 `wsl.exe` 子进程泄漏 VMBus 通道。
    let output = crate::wsl_python::run_child_with_stdin(
        child,
        Vec::new(),
        TIMEZONE_PROBE_TIMEOUT,
        MAX_TIMEZONE_PROBE_BYTES,
        4 * 1024,
    )
    .await
    .ok()?;
    let stdout_text = super::wsl_lifecycle::decode_wsl_output(&output.stdout);
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&output.stderr);
    let wsl_err = super::wsl_lifecycle::extract_wsl_system_error(&output.stdout, &output.stderr);
    if wsl_err.is_some()
        || (!output.status.success()
            && (super::wsl_lifecycle::is_wsl_service_resource_error(
                &stdout_text,
                output.status.code(),
            ) || super::wsl_lifecycle::is_wsl_service_resource_error(
                &stderr_text,
                output.status.code(),
            )))
    {
        let detail = wsl_err.unwrap_or_else(|| format!("wsl.exe 异常退出（{}）", output.status));
        super::wsl_lifecycle::record_wsl_system_failure(&config.distribution, detail);
        return None;
    }
    super::wsl_lifecycle::record_wsl_success(&config.distribution);
    if !output.status.success() || output.stdout.len() > MAX_TIMEZONE_PROBE_BYTES {
        return None;
    }
    time_zone_from_probe(&stdout_text)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod timezone_probe_command_tests {
    use super::*;

    #[test]
    fn native_wsl_time_zone_command_uses_login_shell_and_kill_on_drop() {
        let config = EnvConfig {
            distribution: "wsl-cc-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let cmd = build_native_wsl_time_zone_command(&config);
        assert_eq!(cmd.as_std().get_program(), "wsl.exe");
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            &args[..12],
            [
                "--distribution",
                "wsl-cc-us",
                "--user",
                "junes",
                "--cd",
                "~",
                "--exec",
                "/bin/bash",
                "-lc",
                "exec \"$@\"",
                "--",
                "sh",
            ]
        );
        assert_eq!(args[12], "-c");
        assert_eq!(args[13], TIMEZONE_PROBE);
    }
}
