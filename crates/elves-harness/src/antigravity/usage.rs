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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::Context;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::acp::EnvConfig;
use super::wsl_lifecycle::CliHomeMode;
use super::{Antigravity, local_store, quota_identity::Identity};
use elves_core::now_ms;

const USAGE_REFRESH: Duration = crate::cache::QUOTA_REFRESH;
const FAILURE_RETRY: Duration = crate::cache::QUOTA_FAILURE_RETRY;
const MANUAL_FAILURE_RETRY: Duration = crate::cache::QUOTA_MANUAL_FAILURE_RETRY;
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
/// AGY-019：真 `cli_incomplete`（`agy usage --json` 退出码 0 返回合法 JSON 但分组为空或损坏）
/// 触发 ConPTY TUI 兜底的独立冷却周期（5 分钟），严禁随 15s 失败重试高频拉起 ConPTY TUI。
const CLI_INCOMPLETE_TUI_FALLBACK_COOLDOWN: Duration = Duration::from_secs(300);
const MAX_TRANSCRIPT_LINE_BYTES: usize = 16 * 1024 * 1024;
/// OPT-060：7 天本地转录单文件增量解析缓存严格 LRU 上限（仅存轻量步骤摘要，严禁存原始 JSON 行）。
const TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY: usize = 1_024;

/// 按实例合并的高优先级账号/额度探测意图，消除 `try_lock` 静默丢弃强探的架构缺陷。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct PendingQuotaProbe {
    pub(super) force_tui_email: bool,
    pub(super) force_tier_refresh: bool,
    pub(super) tier_conflict_origin: bool,
    pub(super) allow_wake: bool,
}

impl PendingQuotaProbe {
    fn merge(&mut self, other: Self) {
        self.force_tui_email |= other.force_tui_email;
        self.force_tier_refresh |= other.force_tier_refresh;
        self.tier_conflict_origin |= other.tier_conflict_origin;
        self.allow_wake |= other.allow_wake;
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
    /// AGY-019：记录本实例最近一次因真 `cli_incomplete` 尝试 TUI 兜底的时刻，用于 300s 独立退避。
    pub(super) cli_incomplete_tui_fallback_at: Option<Instant>,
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
    /// 实际扫描本地转录的下界（跨换号窗口时钳位为 `start_ms.max(changed_at)`，隔离旧账号消耗；
    /// 输出 JSON 的 `windowStartMs` 仍保持完整窗口起点 `start_ms` 以匹配前端与快照校验）。
    scan_start_ms: u64,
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
    /// 汇总目标 WSL 发行版在 Antigravity 内的活跃宿主/会话与最近轮次时间（用于 OPT-046 决策 1A）。
    fn agy_wsl_quota_activity(&self, config: &EnvConfig) -> (bool, u64) {
        let mut has_active = false;
        let mut latest_updated_at = 0u64;
        let mut distro_instance_ids = std::collections::HashSet::new();
        distro_instance_ids.insert(config.instance_id());
        {
            let snapshot = self.saved.read_snapshot();
            for conv in snapshot.conversations.values() {
                if conv.deleted
                    || conv.config.is_local()
                    || !conv
                        .config
                        .distribution
                        .eq_ignore_ascii_case(&config.distribution)
                {
                    continue;
                }
                distro_instance_ids.insert(conv.config.instance_id());
                if conv.active() || conv.compacting() {
                    has_active = true;
                }
                latest_updated_at = latest_updated_at.max(conv.updated_at);
            }
        }
        if !has_active {
            has_active = self
                .acp_pool
                .snapshot_non_exited_hosts()
                .iter()
                .any(|host| {
                    distro_instance_ids.contains(&host.key.instance_id)
                        || host.gemini_root.as_deref().is_some_and(|root| {
                            crate::wsl_gateway::extract_wsl_unc_distro(root)
                                .is_some_and(|d| d.eq_ignore_ascii_case(&config.distribution))
                        })
                });
        }
        (has_active, latest_updated_at)
    }

    /// 用户拍板（2026-12-28 OPT-046 决策 1A）：AGY WSL 后台额度探测停机零唤醒与 5 分钟空闲静默保眠门控（委托公共唯一实现）。
    async fn allow_wsl_quota_probe(
        &self,
        config: &EnvConfig,
        interactive: bool,
        cached_usage: &Value,
    ) -> bool {
        crate::preferences::allow_wsl_quota_probe_shared(
            &config.distribution,
            config.is_local(),
            interactive,
            cached_usage,
            || async { self.agy_wsl_quota_activity(config) },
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
        crate::instances::validate_instance_env_config(&config)?;
        let interactive = manual_refresh || include_local || verify_account;
        if !config.is_local() && interactive {
            crate::wsl_gateway::record_foreground_activity(&config.distribution);
        }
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
                    } else if !self
                        .allow_wsl_quota_probe(&config, interactive, &cached_usage)
                        .await
                    {
                        drop(guard);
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
                        let _ = self.spawn_quota_usage_refresh(
                            guard,
                            &config,
                            &latest_owner,
                            manual_refresh,
                            force_tui_email,
                            interactive,
                        );
                        latest_owner
                    } else {
                        // 首次无完整快照且尚无失败记录时同步等待一次读取，避免首次展示空等。
                        self.spawn_quota_usage_refresh(
                            guard,
                            &config,
                            &latest_owner,
                            manual_refresh,
                            force_tui_email,
                            interactive,
                        )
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
                    let retry = (!refreshing)
                        .then(|| {
                            entry.checked.and_then(|checked| {
                                crate::cache::retry_after_ms(
                                    checked,
                                    quota_cache_cooldown(entry, false),
                                )
                            })
                        })
                        .flatten();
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
            entry.cli_incomplete_tui_fallback_at = None;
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

    fn spawn_quota_usage_refresh(
        self: &Arc<Self>,
        guard: tokio::sync::OwnedMutexGuard<()>,
        config: &EnvConfig,
        owner: &Identity,
        manual_refresh: bool,
        force_tui_email: bool,
        allow_wake: bool,
    ) -> tokio::task::JoinHandle<()> {
        let (service, cfg, request_owner) = (self.clone(), config.clone(), owner.clone());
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
                        allow_wake: allow_wake || manual_refresh || force_tui_email,
                    },
                )
                .await;
        })
    }

    fn active_login_watch_token(&self, instance_id: &str) -> Option<u64> {
        let Ok(mut map) = self.login_watch_until.lock() else {
            return None;
        };
        let now = Instant::now();
        match map.get(instance_id).copied() {
            Some((cur, until)) if now < until => Some(cur),
            Some(_) => {
                map.remove(instance_id);
                None
            }
            None => None,
        }
    }

    pub(crate) fn is_in_login_watch(&self, instance_id: &str) -> bool {
        self.active_login_watch_token(instance_id).is_some()
    }

    pub(crate) fn is_login_watch_token_active(&self, instance_id: &str, token: u64) -> bool {
        self.active_login_watch_token(instance_id) == Some(token)
    }

    async fn converge_quota_identity_signed_out(&self, config: &EnvConfig) {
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
        if !self.is_accepting() || crate::instances::validate_instance_env_config(config).is_err() {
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
                    .shared_settings()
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
                    cli_incomplete_tui_fallback_at: None,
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
        if !self.is_accepting() || crate::instances::validate_instance_env_config(config).is_err() {
            return;
        }
        let instance = config.instance_id();
        self.clear_login_watch_if_token(&instance, watch_token);
        self.clear_login_probe_cooldown(&instance).await;
        let mut resolved_email = terminal_email
            .as_deref()
            .and_then(crate::account_profile::normalize_email);
        if resolved_email.is_none()
            && !self.is_cli_login_status_marked_unsupported(config).await
            && self.cached_cli_supports_1_5_28(&instance).await != Some(false)
        {
            let version_epoch = self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire);
            match native_cli_login_status(
                config,
                crate::wsl_gateway::WakePolicy::AllowWake(
                    crate::wsl_gateway::WakeReason::ExplicitCliLoginOrTerminal,
                ),
            )
            .await
            {
                CliLoginStatus::Authenticated { email: Some(email) } => {
                    resolved_email = Some(email);
                }
                CliLoginStatus::Unauthenticated(_) => {
                    // 用户未完成登录即退出终端或原登录凭据已失效：若当前仍记录为已登录则收敛为登出态，
                    // 再直接收尾不再拉起 ACP/TUI 探测。
                    self.converge_quota_identity_signed_out(config).await;
                    return;
                }
                CliLoginStatus::Unsupported => {
                    self.mark_cli_login_status_unsupported(config, version_epoch)
                        .await;
                }
                CliLoginStatus::Authenticated { email: None } | CliLoginStatus::Failed(_) => {}
            }
        }
        // 用户要求修复“登录后先显示邮箱、无订阅标识的时差”：
        // 携带已确认邮箱一起执行 ACP 目录与订阅探测，成功时邮箱与 tier 在 remember_quota_login_with_email 中原子落盘并仅广播一次；
        // 仅在非 401 探测失败时兜底补写已确认邮箱，防止账号信息丢失，同时避免 401 态覆盖未登录状态。
        let probe_result = self
            .probe_catalog_with_login_email(config, "", true, false, resolved_email.as_deref())
            .await;
        if matches!(&probe_result, Err(err) if super::acp::needs_login(err)) {
            return;
        }
        if probe_result.is_err()
            && let Some(email) = resolved_email
        {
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
                    allow_wake: true,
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
        crate::instances::validate_instance_env_config(config)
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
                entry.cli_incomplete_tui_fallback_at = None;
            }
        }
        self.local_quota_cache.lock().await.remove(&instance);
        self.converge_quota_identity_signed_out(config).await;
        self.catalog_store.soft_invalidate(&instance, || {}).await;
        // OPT-061（H-4 / MUST-2）：登出时经统一失效入口清理内存与磁盘命令快照，防止旧账号命令从磁盘复活。
        self.invalidate_instance_command_caches(&instance).await;
        if let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade) {
            controller
                .engines
                .shared_settings()
                .instance_auth_changed(&controller, &instance);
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
        if !allow_probe
            || !self.is_accepting()
            || crate::instances::validate_instance_env_config(config).is_err()
        {
            return profile;
        }
        let instance = config.instance_id();
        // 用户确认方案 C（2026-12-09）：点击设置页「重新读取」（force_reprobe=true）时无条件穿透 24 小时邮箱缓存与冷却，
        // 强制走官方 TUI statusLine + ACP 重新核对当前 CLI 真实邮箱与订阅等级，解决外部 CLI 退出/换号后仍展示旧账号的问题。
        if force_reprobe {
            self.clear_login_probe_cooldown(&instance).await;
        } else if !config.is_local()
            && crate::wsl_gateway::check_wsl_wake(
                &config.distribution,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .is_err()
        {
            // OPT-046（R2-MUST-4）：被动设置页查询（force_reprobe=false）遇 Stopped WSL 严禁触发
            // schedule_quota_probe 或 spawn_tier_revalidate 后台冷唤醒，直接零唤醒返回缓存档案。
            return profile;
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
                        allow_wake: force_reprobe,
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
                            cli_incomplete_tui_fallback_at: None,
                        },
                    );
                }
            }
            if let Some((acp_email, acp_tier)) = probe_quota_tier_acp_logged(
                &cfg,
                &instance,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            {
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
        let (
            tier_probe,
            cli_usage_unsupported,
            cli_login_status_unsupported,
            cli_incomplete_tui_fallback,
            version_epoch,
        ) = self
            .load_quota_probe_cache_state(&instance, config, scope)
            .await;
        let has_usable_cache = previous.is_object()
            || self
                .quota_snapshots
                .get(
                    &crate::quota_snapshot::binding("antigravity", config),
                    scope,
                )
                .is_object();
        let wake_policy =
            if manual_refresh || intent.allow_wake || force_tui_email || force_tier_refresh {
                crate::wsl_gateway::WakePolicy::AllowWake(
                    crate::wsl_gateway::WakeReason::UserManualRefresh,
                )
            } else {
                crate::wsl_gateway::WakePolicy::RequireRunning
            };
        let mut session = QuotaProbeSession {
            config,
            instance,
            expected: scope.clone(),
            tier_probe,
            cli_usage_unsupported,
            cli_login_status_unsupported,
            cli_incomplete_tui_fallback,
            has_usable_cache,
            tui_email_verified: false,
            failure: Value::Null,
            retain_on_error: true,
            wake_policy,
        };
        crate::cache::load(crate::cache::Kind::AntigravityQuota);
        let needs_email_check =
            force_tui_email || owner.needs_email_revalidate() || owner.signed_out;
        let Some(precheck) = self
            .precheck_cli_login_status(&mut session, needs_email_check)
            .await
        else {
            return Value::Null;
        };
        let cli_verified_email_now = matches!(precheck, CliLoginPrecheck::VerifiedEmail);
        let cli_confirmed_signed_out = matches!(precheck, CliLoginPrecheck::ConfirmedSignedOut);
        // 通道选择策略：
        // - 若 `agy login --status` 已确认邮箱，直接走纯无 TUI 的 `QuotaChannel::Cli`（`agy usage --json` + ACP 等级）；
        // - 已登出态且 CLI 支持 `agy usage --json` 时，优先走秒级 CLI 探测是否仍未登录（1~2 秒识别 401，避免 30 秒 TUI 卡死）；
        // - 已登录且邮箱在 24 小时有效期内、无需强制核对邮箱且支持 `agy usage` 时，稳态走轻量 CLI；
        // - 其余情况（旧版 CLI 不支持 `agy login --status` 且需核验邮箱，或旧版不支持 `agy usage`）走官方 TUI `statusLine`。
        let signed_out_cli_probe =
            !cli_verified_email_now && owner.signed_out && !session.cli_usage_unsupported;
        let primary = if cli_verified_email_now || signed_out_cli_probe {
            QuotaChannel::Cli
        } else if !force_tui_email
            && !owner.needs_email_revalidate()
            && !owner.signed_out
            && !session.cli_usage_unsupported
        {
            QuotaChannel::Cli
        } else {
            QuotaChannel::Tui
        };
        let effective_signed_out = owner.signed_out && !cli_verified_email_now;
        let effective_force_tier =
            force_tier_refresh || (cli_verified_email_now && owner.signed_out);
        let usage = if cli_confirmed_signed_out {
            Value::Null
        } else {
            match self
                .probe_quota_channel(
                    primary,
                    session.config,
                    &session.instance,
                    &session.expected,
                    effective_signed_out,
                    &mut session.tier_probe,
                    effective_force_tier,
                    signed_out_cli_probe,
                    cli_verified_email_now,
                    session.wake_policy,
                )
                .await
            {
                QuotaChannelOutcome::StaleIdentity => return Value::Null,
                QuotaChannelOutcome::Complete {
                    expected: next_expected,
                    usage,
                } => {
                    session.expected = next_expected;
                    let Some(final_usage) = self
                        .finalize_primary_complete(
                            &mut session,
                            primary,
                            usage,
                            PrimaryCompleteOpts {
                                signed_out_cli_probe,
                                force_tui_email,
                                force_tier_refresh,
                            },
                        )
                        .await
                    else {
                        return Value::Null;
                    };
                    final_usage
                }
                QuotaChannelOutcome::Unauthenticated {
                    expected: next_expected,
                    error,
                } => {
                    if !self
                        .handle_primary_unauthenticated(&mut session, &next_expected, &error)
                        .await
                    {
                        return Value::Null;
                    }
                    Value::Null
                }
                primary_fallback @ (QuotaChannelOutcome::Incomplete { .. }
                | QuotaChannelOutcome::Failed { .. }) => {
                    let Some(fb_usage) = self
                        .fallback_to_secondary_channel(
                            &mut session,
                            primary,
                            primary_fallback,
                            effective_force_tier,
                        )
                        .await
                    else {
                        return Value::Null;
                    };
                    fb_usage
                }
            }
        };
        self.publish_and_cache_quota_usage(
            session,
            usage,
            previous,
            QuotaCacheCommitOpts {
                original_scope: scope,
                version_epoch,
                tier_conflict_origin: intent.tier_conflict_origin,
            },
        )
        .await
    }

    async fn load_quota_probe_cache_state(
        &self,
        instance: &str,
        config: &EnvConfig,
        scope: &str,
    ) -> (
        Option<(String, Instant)>,
        bool,
        bool,
        Option<(String, Instant)>,
        u64,
    ) {
        let cache = self.quota_usage_cache.lock().await;
        let epoch = self
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let state = cache
            .get(instance)
            .filter(|entry| entry.config == *config)
            .map(|entry| {
                let tui_fallback = (entry.scope == scope)
                    .then_some(entry.cli_incomplete_tui_fallback_at)
                    .flatten()
                    .map(|at| (entry.scope.clone(), at));
                (
                    entry.tier_probe.clone(),
                    entry.cli_usage_unsupported,
                    entry.cli_login_status_unsupported,
                    tui_fallback,
                )
            })
            .unwrap_or((None, false, false, None));
        (state.0, state.1, state.2, state.3, epoch)
    }

    /// 1.5.28+ 优化（用户要求 2026-12-10）：当需要核验邮箱/登录态（首次、超 24h、强刷或已登出重探）
    /// 且 CLI 支持 `agy usage` 与 `agy login --status` 时，优先走无窗口秒级 `agy login --status`（~1.2s），
    /// 直接拿到精确邮箱或未登录态，彻底避开脆弱的后台 ConPTY/WSL PTY `quota_tui` 启动与未引导超时；
    /// `< 1.5.28` 旧版收到 `unexpected argument "login"` 后记入缓存并无缝回落原有 `QuotaChannel` 策略。
    async fn precheck_cli_login_status(
        self: &Arc<Self>,
        session: &mut QuotaProbeSession<'_>,
        needs_email_check: bool,
    ) -> Option<CliLoginPrecheck> {
        if !needs_email_check
            || session.cli_usage_unsupported
            || session.cli_login_status_unsupported
            || self.cached_cli_supports_1_5_28(&session.instance).await == Some(false)
        {
            return Some(CliLoginPrecheck::Proceed);
        }
        match native_cli_login_status(session.config, session.wake_policy).await {
            CliLoginStatus::Authenticated { email: Some(email) } => {
                let (updated, matched) = self
                    .observe_quota_identity(
                        session.config,
                        Some((&session.expected, Some(email), None, false)),
                    )
                    .await;
                if !matched {
                    return None;
                }
                session.expected = updated.scope;
                session.tui_email_verified = true;
                Some(CliLoginPrecheck::VerifiedEmail)
            }
            CliLoginStatus::Unauthenticated(err_msg) => {
                crate::cache::failed(crate::cache::Kind::AntigravityQuota);
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_query_failed",
                    json!({
                        "instanceId": session.instance,
                        "unauthenticated": true,
                        "source": "cli_login_status",
                        "error": err_msg,
                    }),
                );
                let out_scope = self
                    .mark_quota_unauthenticated(
                        session.config,
                        &session.expected,
                        err_msg,
                        &mut session.failure,
                        &mut session.retain_on_error,
                    )
                    .await?;
                session.expected = out_scope;
                Some(CliLoginPrecheck::ConfirmedSignedOut)
            }
            CliLoginStatus::Unsupported => {
                session.cli_login_status_unsupported = true;
                Some(CliLoginPrecheck::Proceed)
            }
            CliLoginStatus::Authenticated { email: None } | CliLoginStatus::Failed(_) => {
                Some(CliLoginPrecheck::Proceed)
            }
        }
    }

    async fn handle_primary_unauthenticated(
        self: &Arc<Self>,
        session: &mut QuotaProbeSession<'_>,
        next_expected: &str,
        error: &anyhow::Error,
    ) -> bool {
        crate::cache::failed(crate::cache::Kind::AntigravityQuota);
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "antigravity.quota_query_failed",
            json!({
                "instanceId": session.instance,
                "unauthenticated": true,
                "error": format!("{error:#}"),
            }),
        );
        let Some(out_scope) = self
            .mark_quota_unauthenticated(
                session.config,
                next_expected,
                format!("{error:#}"),
                &mut session.failure,
                &mut session.retain_on_error,
            )
            .await
        else {
            return false;
        };
        session.expected = out_scope;
        true
    }

    async fn finalize_primary_complete(
        self: &Arc<Self>,
        session: &mut QuotaProbeSession<'_>,
        primary: QuotaChannel,
        mut usage: Value,
        opts: PrimaryCompleteOpts,
    ) -> Option<Value> {
        if primary == QuotaChannel::Tui {
            session.tui_email_verified = true;
        }
        // 已登出态经秒级 `agy usage --json` 证实已重新登录但尚缺邮箱时，
        // 延迟到此处统一走一次官方 TUI 补邮箱与单次 ACP 等级，并完整处理 401/失活/失败全部 5 分支。
        let mut final_usage = usage.clone();
        if opts.signed_out_cli_probe
            && self
                .quota_identities
                .lock()
                .await
                .get(&session.instance)
                .is_some_and(|id| !id.signed_out && id.email.is_none())
        {
            match self
                .probe_quota_channel(
                    QuotaChannel::Tui,
                    session.config,
                    &session.instance,
                    &session.expected,
                    false,
                    &mut session.tier_probe,
                    opts.force_tier_refresh,
                    false,
                    false,
                    session.wake_policy,
                )
                .await
            {
                QuotaChannelOutcome::StaleIdentity => return None,
                QuotaChannelOutcome::Complete {
                    expected: tui_expected,
                    usage: tui_usage,
                } => {
                    session.expected = tui_expected;
                    final_usage = tui_usage;
                    session.tui_email_verified = true;
                }
                QuotaChannelOutcome::Unauthenticated {
                    expected: tui_expected,
                    error: tui_err,
                } => {
                    if !self
                        .handle_primary_unauthenticated(session, &tui_expected, &tui_err)
                        .await
                    {
                        return None;
                    }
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
                    session.expected = tui_expected;
                    if !self
                        .enrich_deferred_cli_usage(session, &mut usage, false)
                        .await
                    {
                        return None;
                    }
                    final_usage = usage;
                }
            }
        } else if opts.signed_out_cli_probe {
            // Cli 阶段已从 stderr 拿到邮箱（无需再跑 TUI），补齐一次 ACP 等级与 WSL 时区；
            // R27-Q3a 统一口径：身份失配或已登出时直接早退 None，避免发布旧身份快照。
            if !self
                .enrich_deferred_cli_usage(session, &mut usage, opts.force_tier_refresh)
                .await
            {
                return None;
            }
            final_usage = usage;
        }
        if !session.cli_usage_unsupported && (primary == QuotaChannel::Cli || opts.force_tui_email)
        {
            // 稳态 CLI 成功，或显式邮箱核对（force_tui_email）且 CLI 支持 `agy usage --json` 时，
            // 受跟踪地异步释放后台 TUI 进程（首次冷启动普通 TUI 读暂留待下周期 CLI 确认版本后再回收，避免旧版 CLI 重复冷启）。
            self.quota_tui
                .close_instance_detached(&session.instance)
                .await;
        }
        Some(final_usage)
    }

    async fn fallback_to_secondary_channel(
        self: &Arc<Self>,
        session: &mut QuotaProbeSession<'_>,
        primary: QuotaChannel,
        primary_fallback: QuotaChannelOutcome,
        effective_force_tier: bool,
    ) -> Option<Value> {
        let secondary = primary.fallback();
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
                    session.cli_usage_unsupported = true;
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
        session.expected = next_expected;
        // 用户要求（AGY-019）：真 `cli_incomplete`（CLI 退出码 0 返回合法 JSON 但分组为空或残缺）严禁随 15s 重试高频拉起 ConPTY TUI；
        // 按当前已确认 `session.expected` 绑定 300s 独立冷却，仅首次遇到或距上次 TUI 兜底尝试已满 300s 时允许尝试 1 次，
        // 冷却期内无论有无旧缓存一律跳过 TUI（防止无缓存账号落入 15s ConPTY 风暴）并记录诊断日志。
        if reason == "cli_incomplete" {
            let now = Instant::now();
            let scoped_last = session
                .cli_incomplete_tui_fallback
                .as_ref()
                .filter(|(s, _)| s == &session.expected)
                .map(|(_, at)| *at);
            if !allow_cli_incomplete_tui_fallback(scoped_last, now) {
                record_cli_incomplete_tui_fallback_skipped(session, scoped_last, now);
                return Some(Value::Null);
            }
            session.cli_incomplete_tui_fallback = Some((session.expected.clone(), now));
        }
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
            "instanceId": session.instance,
            "reason": reason,
        });
        if let Some(err) = &primary_error {
            trigger_payload[primary_err_key] = json!(format!("{err:#}"));
        }
        let _ = crate::diagnostic_log::append_diagnostic_log(trigger_event, trigger_payload);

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
                session.config,
                &session.instance,
                &session.expected,
                next_signed_out,
                &mut session.tier_probe,
                secondary_force_tier,
                false,
                false,
                session.wake_policy,
            )
            .await
        {
            QuotaChannelOutcome::StaleIdentity => None,
            QuotaChannelOutcome::Complete {
                expected: fb_expected,
                usage,
            } => {
                session.expected = fb_expected;
                if secondary == QuotaChannel::Tui {
                    session.tui_email_verified = true;
                }
                if secondary == QuotaChannel::Cli {
                    // 外部手动升级 CLI 后由 TUI 回退到 `agy usage --json` 成功时，自愈清零旧版不支持标记并异步回收空闲 TUI。
                    session.cli_usage_unsupported = false;
                    self.quota_tui
                        .close_instance_detached(&session.instance)
                        .await;
                }
                let mut ok_payload = json!({
                    "instanceId": session.instance,
                    "reason": reason,
                });
                if let Some(err) = &primary_error {
                    ok_payload[primary_err_key] = json!(format!("{err:#}"));
                }
                let _ = crate::diagnostic_log::append_diagnostic_log(success_event, ok_payload);
                Some(usage)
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
                        "instanceId": session.instance,
                        "unauthenticated": true,
                        "error": primary_desc,
                        "fallbackError": format!("{fb_err:#}"),
                    }),
                );
                let out_scope = self
                    .mark_quota_unauthenticated(
                        session.config,
                        &fb_expected,
                        format!("{fb_err:#}"),
                        &mut session.failure,
                        &mut session.retain_on_error,
                    )
                    .await?;
                session.expected = out_scope;
                Some(Value::Null)
            }
            QuotaChannelOutcome::Incomplete {
                expected: fb_expected,
                ..
            } => record_secondary_channel_degraded(
                session,
                fb_expected,
                primary,
                primary_error.as_ref(),
                (fail_event, reason),
                None,
            ),
            QuotaChannelOutcome::Failed {
                expected: fb_expected,
                error: fb_err,
                cli_unsupported,
                ..
            } => record_secondary_channel_degraded(
                session,
                fb_expected,
                primary,
                primary_error.as_ref(),
                (fail_event, reason),
                Some((&fb_err, cli_unsupported)),
            ),
        }
    }

    async fn publish_and_cache_quota_usage(
        self: &Arc<Self>,
        mut session: QuotaProbeSession<'_>,
        usage: Value,
        previous: Value,
        opts: QuotaCacheCommitOpts<'_>,
    ) -> Value {
        if opts.tier_conflict_origin {
            // 仅在真正执行完等级冲突核对后落位防抖：TUI 核实成功记 5 分钟防抖，瞬时失败仅 30 秒短退避。
            self.record_tier_change_reprobe_result(&session.instance, session.tui_email_verified);
        }
        if self.quota_identity(session.config).await.scope != session.expected {
            return Value::Null;
        }
        if session.failure.is_null() && !crate::quota_snapshot::complete(&usage) {
            session.failure = crate::cache::failure(
                "incomplete",
                "所属 Antigravity CLI 没有返回完整的分组额度，已保留上次记录",
            );
        }
        self.quota_snapshots.publish(
            &crate::quota_snapshot::binding("antigravity", session.config),
            &session.expected,
            &usage,
            false,
        );
        // 新完整官方额度快照发布后，令本地消耗缓存的 usage_observed_at 失效（保留 retained 兜底值），
        // 确保随后的展开或 5 秒复查立即用最新官方百分比重算，不被旧的 60 秒本地缓存锁死。
        if usage.is_object()
            && crate::quota_snapshot::complete(&usage)
            && let Some(local_entry) = self
                .local_quota_cache
                .lock()
                .await
                .get_mut(&session.instance)
        {
            local_entry.usage_observed_at = 0;
        }
        // 失败或不完整时退避 60 秒；仅完整快照允许覆盖同账号上次保留的数据，不以半残对象覆盖 previous。
        let retained = if (usage.is_object() && crate::quota_snapshot::complete(&usage))
            || !session.retain_on_error
            || session.expected != opts.original_scope
        {
            usage
        } else {
            previous
        };
        let mut cache = self.quota_usage_cache.lock().await;
        // 刷新在途期间若发生 `agy update -> invalidate_version_caches`，单调 epoch 会推进，
        // 此时丢弃本次基于旧 CLI 进程产生的版本不支持标记与 cli_incomplete 300s 冷却，避免升级后锁死新版 CLI。
        let epoch_changed = self
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire)
            != opts.version_epoch;
        let effective_cli_unsupported = if epoch_changed {
            false
        } else {
            session.cli_usage_unsupported
        };
        let effective_login_status_unsupported = if epoch_changed {
            false
        } else {
            session.cli_login_status_unsupported
        };
        let effective_cli_incomplete_tui_at = if epoch_changed {
            None
        } else {
            session
                .cli_incomplete_tui_fallback
                .filter(|(s, _)| s == &session.expected)
                .map(|(_, at)| at)
        };
        cache.insert(
            session.instance,
            CachedQuotaUsage {
                config: session.config.clone(),
                checked: Some(Instant::now()),
                scope: session.expected,
                retained: retained.is_object().then(|| retained.clone()),
                failure: session.failure,
                tier_probe: session.tier_probe,
                cli_usage_unsupported: effective_cli_unsupported,
                cli_login_status_unsupported: effective_login_status_unsupported,
                cli_incomplete_tui_fallback_at: effective_cli_incomplete_tui_at,
            },
        );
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
        let email = raw["email"]
            .as_str()
            .and_then(crate::account_profile::normalize_email);
        let tier = crate::account_profile::sanitize_subscription_type(raw["plan_tier"].as_str());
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
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> QuotaChannelOutcome {
        match channel {
            QuotaChannel::Cli => match native_cli_usage(config, wake_policy).await {
                Ok((doc, stderr_email)) => map_quota_snapshot_outcome(
                    self.apply_cli_usage_snapshot(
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
                    .await,
                    expected_signed_out,
                ),
                Err(err) => map_quota_channel_error(err, expected_scope, expected_signed_out, true),
            },
            QuotaChannel::Tui => match self
                .quota_tui
                .read(config, expected_scope, wake_policy)
                .await
            {
                Ok(raw) => map_quota_snapshot_outcome(
                    self.apply_tui_usage_snapshot(
                        config,
                        instance,
                        expected_scope,
                        &raw,
                        tier_probe,
                        force_tier_refresh,
                    )
                    .await,
                    // TUI 回调已验证当前实例邮箱并解除 signed_out，后续 CLI 兜底须按已登录态核对。
                    false,
                ),
                Err(err) => {
                    map_quota_channel_error(err, expected_scope, expected_signed_out, false)
                }
            },
        }
    }

    async fn enrich_deferred_cli_usage(
        self: &Arc<Self>,
        session: &mut QuotaProbeSession<'_>,
        usage: &mut Value,
        force_tier_refresh: bool,
    ) -> bool {
        let current = self.quota_identity(session.config).await;
        if current.scope != session.expected || current.signed_out {
            return false;
        }
        session.expected = self
            .ensure_quota_tier_synced(
                session.config,
                &session.instance,
                &current,
                &mut session.tier_probe,
                force_tier_refresh,
            )
            .await;
        if !session.config.is_local()
            && let Some(tz) = native_wsl_time_zone(session.config).await
        {
            usage["timeZone"] = json!(tz);
        }
        true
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
            let tier_wake_policy = if force_tier_refresh {
                crate::wsl_gateway::WakePolicy::AllowWake(
                    crate::wsl_gateway::WakeReason::UserManualRefresh,
                )
            } else {
                crate::wsl_gateway::WakePolicy::RequireRunning
            };
            if try_claim_tier_probe_slot(tier_probe, &expected, force_tier_refresh)
                && let Some((acp_email, acp_tier)) =
                    probe_quota_tier_acp_logged(config, instance, tier_wake_policy).await
            {
                let email_compatible = renewed.email.is_none()
                    || acp_email
                        .as_ref()
                        .is_none_or(|who| Some(who) == renewed.email.as_ref());
                if email_compatible {
                    let (updated, scope_matched) = self
                        .observe_quota_identity(
                            config,
                            Some((&expected, acp_email.clone(), Some(acp_tier.as_str()), false)),
                        )
                        .await;
                    // 必须以原子锁内 `scope_matched == true` 为前置，防止未确认邮箱态在 15s ACP 探测窗口内
                    // 外部并发切至新账号 B 后误将 `expected` 改写为 B 的 scope 并发布旧账号 A 的额度。
                    let still_same_identity = scope_matched
                        && !updated.signed_out
                        && if let Some(ref confirmed) = renewed.email {
                            updated.scope == expected && updated.email.as_ref() == Some(confirmed)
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
        } else if renewed.needs_tier_revalidate()
            && try_claim_tier_probe_slot(tier_probe, &expected, false)
        {
            self.spawn_tier_revalidate(config, &expected, renewed.email.clone(), false)
                .await;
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
        // AGY 转录未逐调用标注账号；跨越已知换号/退出时间的未过期窗口不再整窗丢弃（避免 5h/7d 长期空白），
        // 而是将本地转录扫描下界精准钳位为 `start_ms.max(owner.changed_at)`，只累计换号后的本机真实消耗。
        let specs = active_local_window_specs(usage, owner.changed_at, now);
        let filtered_windows: Vec<String> = specs
            .iter()
            .filter(|spec| spec.scan_start_ms > spec.start_ms)
            .map(|spec| format!("{}:{}", spec.group_id, spec.window_key))
            .collect();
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
                log_filtered_local_windows(&instance, config, owner, &filtered_windows, 0);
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
            log_filtered_local_windows(&instance, config, owner, &filtered_windows, specs.len());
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
                .filter(|(collected, _)| crate::cache::within_quota_retention(Some(*collected)))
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
            && crate::cache::within_quota_retention(Some(*collected)))
        .then(|| metrics.clone())
    }
}

/// 通过目标实例官方 `agy acp` 只读认证握手补齐订阅等级（`_meta.antigravity.tier`）。
/// 先经只读 `session/list` 确认已登录，避免未登录时阻塞交互式 OAuth，且不创建任何临时会话或轨迹文件。
async fn probe_quota_tier_acp(
    config: &EnvConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> anyhow::Result<(Option<String>, Option<String>)> {
    crate::instances::validate_instance_env_config(config)?;
    let home_cwd = if config.is_local() {
        directories::BaseDirs::new()
            .map(|d| d.home_dir().to_string_lossy().into_owned())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let (client, _channels) =
        super::acp::AcpClient::spawn_helper(config, &home_cwd, "~", wake_policy).await?;
    let outcome = tokio::time::timeout(TIER_PROBE_TIMEOUT, async {
        let _init = client.initialize().await?;
        let _sessions = client.session_list().await?;
        let auth = client.authenticate("oauth-personal").await?;
        let tier = super::projection::extract_tier(&auth).and_then(|value| {
            crate::account_profile::sanitize_subscription_type(value["name"].as_str())
        });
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
fn map_quota_snapshot_outcome(
    snapshot: Option<(String, Value)>,
    incomplete_signed_out: bool,
) -> QuotaChannelOutcome {
    match snapshot {
        None => QuotaChannelOutcome::StaleIdentity,
        Some((next_expected, normalized)) if crate::quota_snapshot::complete(&normalized) => {
            QuotaChannelOutcome::Complete {
                expected: next_expected,
                usage: normalized,
            }
        }
        Some((next_expected, _)) => QuotaChannelOutcome::Incomplete {
            expected: next_expected,
            expected_signed_out: incomplete_signed_out,
        },
    }
}

fn map_quota_channel_error(
    err: anyhow::Error,
    expected_scope: &str,
    expected_signed_out: bool,
    check_cli_unsupported: bool,
) -> QuotaChannelOutcome {
    let is_401 = err
        .downcast_ref::<super::ApiError>()
        .is_some_and(|e| e.is_backend_auth_required());
    if is_401 {
        return QuotaChannelOutcome::Unauthenticated {
            expected: expected_scope.to_owned(),
            error: err,
        };
    }
    let cli_unsupported =
        check_cli_unsupported && err.downcast_ref::<CliUsageUnsupportedError>().is_some();
    QuotaChannelOutcome::Failed {
        expected: expected_scope.to_owned(),
        expected_signed_out,
        error: err,
        cli_unsupported,
    }
}

fn try_claim_tier_probe_slot(
    tier_probe: &mut Option<(String, Instant)>,
    expected: &str,
    force: bool,
) -> bool {
    let in_cooldown = !force
        && tier_probe.as_ref().is_some_and(|(probed_scope, at)| {
            probed_scope == expected && at.elapsed() < TIER_PROBE_RETRY
        });
    if in_cooldown {
        return false;
    }
    *tier_probe = Some((expected.to_owned(), Instant::now()));
    true
}

async fn probe_quota_tier_acp_logged(
    config: &EnvConfig,
    instance: &str,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Option<(Option<String>, String)> {
    match probe_quota_tier_acp(config, wake_policy).await {
        Ok((acp_email, Some(acp_tier))) => Some((acp_email, acp_tier)),
        Ok((_, None)) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.quota_tier_probe_empty",
                json!({ "instanceId": instance }),
            );
            None
        }
        Err(err) => {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "antigravity.quota_tier_probe_failed",
                json!({ "instanceId": instance, "error": format!("{err:#}") }),
            );
            None
        }
    }
}

fn log_filtered_local_windows(
    instance: &str,
    config: &EnvConfig,
    owner: &Identity,
    filtered_windows: &[String],
    remaining_count: usize,
) {
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "antigravity.quota_local_windows_filtered",
        json!({
            "instanceId": instance,
            "isWsl": !config.is_local(),
            "changedReason": owner.changed_reason.map(|reason| reason.as_str()),
            "windows": filtered_windows,
            "remainingCount": remaining_count,
        }),
    );
}

struct IsolatedCliSpec<'a> {
    args: &'a [&'a str],
    timeout: Duration,
    max_stdout: usize,
    max_stderr: usize,
    respect_wsl_backoff: bool,
    home_mode: CliHomeMode,
    wake_policy: crate::wsl_gateway::WakePolicy,
}

struct IsolatedCliOutput {
    status: std::process::ExitStatus,
    stdout_text: String,
    stderr_text: String,
    stdout_overflow: bool,
}

enum IsolatedCliError {
    WslBackoff(String),
    Build(anyhow::Error),
    Spawn(std::io::Error),
    Read(anyhow::Error),
    Timeout,
    WslSystem {
        status: std::process::ExitStatus,
        detail: String,
    },
}

/// 统一执行隔离无窗口官方 `agy` 子命令，保留 `agy_update::lease_helper` 登记、
/// `OptionalProcessJob`、`WslCommandDropGuard` 与 WSL 系统异常熔断统计。
async fn run_graceful_isolated_cli(
    config: &EnvConfig,
    spec: IsolatedCliSpec<'_>,
) -> Result<IsolatedCliOutput, IsolatedCliError> {
    if spec.respect_wsl_backoff
        && !config.is_local()
        && let Some((remaining, last_err)) =
            super::wsl_lifecycle::check_wsl_backoff(&config.distribution)
    {
        return Err(IsolatedCliError::WslBackoff(
            super::wsl_lifecycle::format_wsl_backoff_error(
                &config.distribution,
                remaining,
                &last_err,
            ),
        ));
    }
    if !config.is_local() {
        crate::wsl_gateway::check_wsl_wake(&config.distribution, spec.wake_policy)
            .await
            .map_err(|stopped| IsolatedCliError::Build(anyhow::anyhow!("{stopped}")))?;
    }
    // 登记到命令结束：`agy update` 看到有进程在运行就让路；登记不加锁、不等待，不会拖住这次查询。
    let _lease = super::agy_update::lease_helper(config);
    let (mut cmd, wsl_token) =
        build_graceful_isolated_cli_command(config, spec.home_mode, spec.args)
            .map_err(IsolatedCliError::Build)?;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(config.is_local())
        .spawn()
        .map_err(IsolatedCliError::Spawn)?;
    let job = super::wsl_lifecycle::OptionalProcessJob::attach(&child);
    // 用 WslCommandDropGuard 托管 child + job：即便外层异步 Future 被取消提前 drop，
    // WSL 实例也会移交后台任务走 Linux 侧优雅收敛后再释放 job（AGY-012）。
    let mut guard =
        super::wsl_lifecycle::WslCommandDropGuard::new(config.clone(), wsl_token, child, job);
    let outcome = tokio::time::timeout(spec.timeout, async {
        let child = guard.child_mut();
        let stdout = child.stdout.take().context("stdout 不可用")?;
        let stderr = child.stderr.take().context("stderr 不可用")?;
        let (out_res, err_res) = tokio::join!(
            read_pipe_bounded(stdout, spec.max_stdout),
            read_pipe_bounded(stderr, spec.max_stderr),
        );
        // R27-Q3a 统一口径：stdout 读取失败向上透传，不吞成空字节。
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
            return Err(IsolatedCliError::Read(err));
        }
        Err(_) => {
            guard.finalize(true).await;
            return Err(IsolatedCliError::Timeout);
        }
    };
    let stdout_text = super::wsl_lifecycle::decode_wsl_output(&stdout_bytes);
    let stderr_text = super::wsl_lifecycle::decode_wsl_output(&stderr_bytes);
    if !config.is_local() {
        if let Some(detail) = super::wsl_lifecycle::classify_and_record_wsl_output(
            &config.distribution,
            status,
            &stdout_bytes,
            &stderr_bytes,
            true,
            cli_usage_stderr_summary,
        ) {
            return Err(IsolatedCliError::WslSystem { status, detail });
        }
        super::wsl_lifecycle::record_wsl_success(&config.distribution);
    }
    Ok(IsolatedCliOutput {
        status,
        stdout_text,
        stderr_text,
        stdout_overflow,
    })
}

pub(super) async fn probe_models_cli(
    config: &EnvConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Option<Value> {
    let output = run_graceful_isolated_cli(
        config,
        IsolatedCliSpec {
            args: &["models"],
            timeout: Duration::from_secs(10),
            max_stdout: 64 * 1024,
            max_stderr: 16 * 1024,
            respect_wsl_backoff: true,
            // OPT-014（用户确认）：只读 `agy models` 复用无 MCP 隔离 HOME，跳过用户全局 MCP 启动。
            home_mode: CliHomeMode::IsolatedNoMcp,
            wake_policy,
        },
    )
    .await
    .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_agy_models_stdout(&output.stdout_text)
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

/// 本机无 MCP 隔离目录中最多保留的最近 `agy` 诊断日志文件数量（OPT-014：每次查询新增 ~12–15 KB 日志，
/// 保留最近 4 份可兼顾并发查询（usage/models/login --status）不删活跃句柄并将目录体积稳定在 ~1 MB）。
const MAX_ISOLATED_AGY_LOG_FILES: usize = 4;
/// 官方 `agy 1.6.x` 统一会话存在性标记（0 字节非凭据文件）：Windows 下从系统 Credential Manager 读取
/// unified keyring token 前会先检测 `%USERPROFILE%\.gemini\antigravity-unified-session` 是否存在；
/// 仅同步其存在性（绝不读取任何凭据文件），既保住无 MCP 隔离，也在用户 `agy logout` 后同步移除。
const AGY_UNIFIED_SESSION_MARKER: &str = "antigravity-unified-session";

fn local_isolated_agy_home_dir() -> PathBuf {
    crate::paths::default_app_state_dir()
        .join("isolated-runtime")
        .join("agy-usage-home")
}

/// 清理本机无 MCP 隔离目录下的历史 `agy` 日志，仅保留最新 `keep` 个 `.log` 普通文件；
/// 并发占用导致的单文件删除失败静默跳过，绝不阻断只读查询。
fn prune_isolated_agy_logs(iso_home: &Path, keep: usize) {
    let log_dir = iso_home.join(".gemini").join("antigravity-cli").join("log");
    let Ok(entries) = std::fs::read_dir(&log_dir) else {
        return;
    };
    let mut logs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            if !file_type.is_file() {
                return None;
            }
            let path = entry.path();
            if !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("log"))
            {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|meta| meta.modified().ok())
                .unwrap_or(UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();
    if logs.len() <= keep {
        return;
    }
    logs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, stale) in logs.into_iter().skip(keep) {
        let _ = std::fs::remove_file(stale);
    }
}

/// 仅按存在性同步官方 `agy 1.6.x` 0 字节统一会话标记（不读取文件内容、不触碰凭据文件）：
/// 真实 Home 存在时在隔离 `.gemini/` 下确保存在空标记；不存在（未登录或已 `agy logout`）时清理隔离残留。
fn sync_local_unified_session_marker(
    real_home: Option<&Path>,
    iso_home: &Path,
) -> std::io::Result<()> {
    let iso_marker = iso_home.join(".gemini").join(AGY_UNIFIED_SESSION_MARKER);
    let real_has_marker = real_home
        .map(|home| home.join(".gemini").join(AGY_UNIFIED_SESSION_MARKER))
        .is_some_and(|path| std::fs::metadata(path).is_ok_and(|meta| meta.is_file()));
    if real_has_marker {
        if std::fs::metadata(&iso_marker).is_err() {
            let _ = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(&iso_marker)?;
        }
    } else if let Err(err) = std::fs::remove_file(&iso_marker)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        return Err(err);
    }
    Ok(())
}

/// 准备本机固定无 MCP 隔离 HOME 目录（创建空 `.gemini/config/`、同步统一会话存在性标记并修剪旧日志）。
fn prepare_local_isolated_agy_home_at(
    iso_home: &Path,
    real_home: Option<&Path>,
) -> std::io::Result<()> {
    std::fs::create_dir_all(iso_home.join(".gemini").join("config"))?;
    sync_local_unified_session_marker(real_home, iso_home)?;
    prune_isolated_agy_logs(iso_home, MAX_ISOLATED_AGY_LOG_FILES);
    Ok(())
}

/// 构造本机隔离的官方短命令（无窗口启动、显式禁用自动更新）：
/// - `CliHomeMode::IsolatedNoMcp`（OPT-014 用户要求）：对 `usage --json`、`login --status`、`models`
///   将 `USERPROFILE`、`HOME` 及工作目录指向 `~/.elves/isolated-runtime/agy-usage-home`（空 `.gemini/config/`），
///   Windows 下 OAuth 凭据走系统 Credential Manager，仅按存在性同步 0 字节 `.gemini/antigravity-unified-session`
///   标记供 `agy 1.6.x` 启用 keyring 认证并彻底跳过用户 MCP 启动；
///   若目录准备失败则写诊断日志并回退至用户真实 Home，绝不改写用户正式目录。
/// - `CliHomeMode::UserHome`：用于 `agy logout` 等变更正式状态的命令，保持用户真实 Home。
///
/// WSL 实例必须经 `wsl_lifecycle::build_wsl_graceful_command`（含独立进程组优雅收敛）启动，禁止复用本函数。
fn build_isolated_cli_command(
    config: &EnvConfig,
    home_mode: CliHomeMode,
) -> anyhow::Result<Command> {
    crate::instances::validate_instance_env_config(config)?;
    anyhow::ensure!(
        config.is_local(),
        "WSL Antigravity 实例必须经 wsl_lifecycle::build_wsl_graceful_command 启动"
    );
    // 用户要求模型与 usage 额度兜底等非交互查询全程无闪窗，同时显式禁用 CLI 自动更新防止衍生弹窗；
    // 额度 TUI 的无窗口入口独立维护于 quota_tui.rs。
    let mut cmd = crate::process::hidden_tokio_command(&config.executable);
    cmd.env(
        super::quota_tui::AGY_DISABLE_AUTO_UPDATE_ENV,
        super::quota_tui::AGY_DISABLE_AUTO_UPDATE_VALUE,
    );
    let real_home = directories::BaseDirs::new().map(|base| base.home_dir().to_path_buf());
    let mut isolated_ready = false;
    if home_mode == CliHomeMode::IsolatedNoMcp {
        let iso_home = local_isolated_agy_home_dir();
        match prepare_local_isolated_agy_home_at(&iso_home, real_home.as_deref()) {
            Ok(()) => {
                cmd.env("USERPROFILE", &iso_home);
                cmd.env("HOME", &iso_home);
                cmd.current_dir(&iso_home);
                isolated_ready = true;
            }
            Err(err) => {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.isolated_home_prepare_failed",
                    json!({
                        "instanceId": config.instance_id(),
                        "path": iso_home.to_string_lossy(),
                        "error": err.to_string(),
                    }),
                );
            }
        }
    }
    if !isolated_ready
        && let Some(home) = real_home.as_deref()
        && home.is_dir()
    {
        cmd.current_dir(home);
    }
    Ok(cmd)
}

/// 构造隔离的官方短命令：本机直起 `agy`，WSL 经 `wsl_lifecycle` 单行进程组优雅退出包装，
/// 防止慢退出/阻塞 Windows Interop MCP 子进程因 Windows 侧 `ProcessJob` 强杀导致 Linux 孤儿与 VMBus 泄漏（AGY-012）；
/// 只读查询模式（`CliHomeMode::IsolatedNoMcp`）同步跳过用户 MCP 启动（OPT-014）。
fn build_graceful_isolated_cli_command(
    config: &EnvConfig,
    home_mode: CliHomeMode,
    program_args: &[&str],
) -> anyhow::Result<(Command, Option<String>)> {
    if config.is_local() {
        let mut cmd = build_isolated_cli_command(config, home_mode)?;
        cmd.args(program_args);
        Ok((cmd, None))
    } else {
        let token = super::wsl_lifecycle::next_wsl_cmd_token();
        let cmd = super::wsl_lifecycle::build_wsl_graceful_command(
            config,
            &token,
            home_mode,
            program_args,
        )?;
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

/// 单次官方额度刷新流程的运行态上下文：避免各阶段辅助方法之间透传超过 7 个离散参数。
struct QuotaProbeSession<'a> {
    config: &'a EnvConfig,
    instance: String,
    expected: String,
    tier_probe: Option<(String, Instant)>,
    cli_usage_unsupported: bool,
    cli_login_status_unsupported: bool,
    cli_incomplete_tui_fallback: Option<(String, Instant)>,
    has_usable_cache: bool,
    tui_email_verified: bool,
    failure: Value,
    retain_on_error: bool,
    wake_policy: crate::wsl_gateway::WakePolicy,
}

/// AGY-019：判断真 `cli_incomplete` 是否允许触发 ConPTY TUI 兜底：
/// 仅当尚无兜底记录或距上次尝试已满 300s 时允许尝试 1 次，300s 冷却期内一律跳过。
fn allow_cli_incomplete_tui_fallback(last_tui_fallback_at: Option<Instant>, now: Instant) -> bool {
    last_tui_fallback_at
        .is_none_or(|at| now.saturating_duration_since(at) >= CLI_INCOMPLETE_TUI_FALLBACK_COOLDOWN)
}

fn record_cli_incomplete_tui_fallback_skipped(
    session: &QuotaProbeSession<'_>,
    last_tui_fallback_at: Option<Instant>,
    now: Instant,
) {
    crate::cache::failed(crate::cache::Kind::AntigravityQuota);
    let remaining_ms = last_tui_fallback_at
        .and_then(|at| {
            CLI_INCOMPLETE_TUI_FALLBACK_COOLDOWN.checked_sub(now.saturating_duration_since(at))
        })
        .map(|d| d.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0);
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "antigravity.quota_tui_fallback_skipped",
        json!({
            "instanceId": session.instance,
            "reason": "cli_incomplete",
            "hasUsableCache": session.has_usable_cache,
            "cooldownRemainingMs": remaining_ms,
        }),
    );
}

/// 统一记录备选额度通道的不完整/失败降级状态、诊断日志与失败回执（零文案与行为变更）。
fn record_secondary_channel_degraded(
    session: &mut QuotaProbeSession<'_>,
    fb_expected: String,
    primary: QuotaChannel,
    primary_error: Option<&anyhow::Error>,
    incomplete_log: (&str, &str),
    fallback_error: Option<(&anyhow::Error, bool)>,
) -> Option<Value> {
    let secondary = primary.fallback();
    session.expected = fb_expected;
    if let Some((_, true)) = fallback_error {
        session.cli_usage_unsupported = true;
    }
    crate::cache::failed(crate::cache::Kind::AntigravityQuota);
    let (primary_desc, fallback_desc, failure_message) = match (primary_error, fallback_error) {
        (None, None) => {
            let (fail_event, reason) = incomplete_log;
            let _ = crate::diagnostic_log::append_diagnostic_log(
                fail_event,
                json!({
                    "instanceId": session.instance,
                    "reason": reason,
                    "error": "incomplete",
                }),
            );
            return Some(Value::Null);
        }
        (Some(err), None) => {
            let err_text = format!("{err:#}");
            let message = format!("{err_text}；{} 兜底未返回完整的分组额度", secondary.label());
            (err_text, "incomplete".to_owned(), message)
        }
        (primary_err, Some((fb_err, _))) => {
            let primary_desc = primary_err
                .map(|err| format!("{err:#}"))
                .unwrap_or_else(|| format!("{} 未返回完整的分组额度", primary.label()));
            let fb_text = format!("{fb_err:#}");
            let message = format!(
                "{primary_desc}（{} 兜底亦失败：{fb_text}）",
                secondary.label()
            );
            (primary_desc, fb_text, message)
        }
    };
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "antigravity.quota_query_failed",
        json!({
            "instanceId": session.instance,
            "unauthenticated": false,
            "error": primary_desc,
            "fallbackError": fallback_desc,
        }),
    );
    session.failure = crate::cache::failure("query_failed", failure_message);
    Some(Value::Null)
}

enum CliLoginPrecheck {
    VerifiedEmail,
    ConfirmedSignedOut,
    Proceed,
}

struct PrimaryCompleteOpts {
    signed_out_cli_probe: bool,
    force_tui_email: bool,
    force_tier_refresh: bool,
}

struct QuotaCacheCommitOpts<'a> {
    original_scope: &'a str,
    version_epoch: u64,
    tier_conflict_origin: bool,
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

fn scan_redaction_bare_value_end(input: &str, start: usize) -> usize {
    let bytes = input.as_bytes();
    let mut end = start;
    while end < bytes.len() && !is_redaction_value_end(bytes[end]) {
        end += input[end..].chars().next().map_or(1, char::len_utf8);
    }
    end
}

fn scan_spaced_secret_token_end(input: &str, start: usize) -> Option<usize> {
    let bytes = input.as_bytes();
    let mut ws = start;
    while ws < bytes.len() && matches!(bytes[ws], b' ' | b'\t') {
        ws += 1;
    }
    if ws == start || ws >= bytes.len() {
        return None;
    }
    if let Some((_, _, _, _, next_i)) = scan_secret_envelope(bytes, ws) {
        Some(next_i)
    } else if !is_redaction_value_end(bytes[ws]) {
        Some(scan_redaction_bare_value_end(input, ws))
    } else {
        None
    }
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
            out.push_str("[REDACTED]");
            i = scan_redaction_bare_value_end(input, i);
            continue;
        }

        // 2) 独立 `Bearer <token>`（不依赖是否带 `Authorization:` 前缀）。
        if (i == 0 || !is_redaction_word_byte(bytes[i - 1]))
            && bytes.len() >= i + 6
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && (i + 6 == bytes.len() || !is_redaction_word_byte(bytes[i + 6]))
            && let Some(next_i) = scan_spaced_secret_token_end(input, i + 6)
        {
            out.push_str("Bearer [REDACTED]");
            i = next_i;
            continue;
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
                                let end = scan_redaction_bare_value_end(input, p);
                                let first_word = &input[p..end];
                                out.push_str(&input[i..p]);
                                if is_auth_scheme_word(first_word)
                                    && let Some(next_i) = scan_spaced_secret_token_end(input, end)
                                {
                                    let replacement = if first_word.eq_ignore_ascii_case("bearer") {
                                        "Bearer [REDACTED]"
                                    } else {
                                        "[REDACTED]"
                                    };
                                    out.push_str(replacement);
                                    i = next_i;
                                    continue;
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
async fn native_cli_usage(
    config: &EnvConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> anyhow::Result<(Value, Option<String>)> {
    let output = match run_graceful_isolated_cli(
        config,
        IsolatedCliSpec {
            args: &["usage", "--json"],
            timeout: CLI_USAGE_FALLBACK_TIMEOUT,
            max_stdout: MAX_CLI_USAGE_OUTPUT as usize,
            max_stderr: MAX_CLI_USAGE_STDERR as usize,
            respect_wsl_backoff: true,
            // OPT-014（用户要求）：`agy usage --json` 走无 MCP 隔离 HOME，彻底避免 60s 稳态轮询反复拉起用户 MCP。
            home_mode: CliHomeMode::IsolatedNoMcp,
            wake_policy,
        },
    )
    .await
    {
        Ok(output) => output,
        Err(IsolatedCliError::WslBackoff(msg)) => anyhow::bail!("{msg}"),
        Err(IsolatedCliError::Build(err)) => return Err(err),
        Err(IsolatedCliError::Spawn(err)) => {
            return Err(anyhow::Error::new(err).context("无法启动 Antigravity usage 兜底进程"));
        }
        Err(IsolatedCliError::Read(err)) => return Err(err),
        Err(IsolatedCliError::Timeout) => anyhow::bail!("Antigravity usage 兜底读取超时"),
        Err(IsolatedCliError::WslSystem { status, detail }) => {
            anyhow::bail!("Antigravity usage WSL 系统异常（{status}）：{detail}");
        }
    };
    anyhow::ensure!(
        !output.stdout_overflow,
        "Antigravity usage 输出超过大小限制"
    );
    let status = output.status;
    let success = status.success();
    let text = output.stdout_text;
    let stderr_text = output.stderr_text;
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
async fn native_cli_login_status(
    config: &EnvConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> CliLoginStatus {
    let output = match run_graceful_isolated_cli(
        config,
        IsolatedCliSpec {
            args: &["login", "--status"],
            timeout: CLI_LOGIN_STATUS_TIMEOUT,
            max_stdout: MAX_CLI_AUTH_OUTPUT,
            max_stderr: MAX_CLI_AUTH_OUTPUT,
            respect_wsl_backoff: true,
            // OPT-014（用户确认）：只读 `agy login --status` 复用无 MCP 隔离 HOME。
            home_mode: CliHomeMode::IsolatedNoMcp,
            wake_policy,
        },
    )
    .await
    {
        Ok(output) => output,
        Err(IsolatedCliError::WslBackoff(msg)) => return CliLoginStatus::Failed(msg),
        Err(IsolatedCliError::Build(err)) => {
            return CliLoginStatus::Failed(format!("无法构造 agy login --status 命令：{err:#}"));
        }
        Err(IsolatedCliError::Spawn(err)) => {
            return CliLoginStatus::Failed(format!("无法启动 agy login --status：{err}"));
        }
        Err(IsolatedCliError::Read(err)) => {
            return CliLoginStatus::Failed(format!("读取 agy login --status 输出失败：{err:#}"));
        }
        Err(IsolatedCliError::Timeout) => {
            return CliLoginStatus::Failed("Antigravity login --status 读取超时".to_owned());
        }
        Err(IsolatedCliError::WslSystem { status, detail }) => {
            return CliLoginStatus::Failed(format!(
                "Antigravity login --status WSL 系统异常（{status}）：{detail}"
            ));
        }
    };
    parse_cli_login_status(
        output.status.success(),
        output.status.code(),
        &output.stdout_text,
        &output.stderr_text,
    )
}

/// 通过官方无窗口 `agy logout`（1.5.28+）清除当前实例保存的 OAuth 凭据。
async fn native_cli_logout(config: &EnvConfig) -> Result<(), crate::ApiError> {
    let output = run_graceful_isolated_cli(
        config,
        IsolatedCliSpec {
            args: &["logout"],
            timeout: CLI_LOGIN_STATUS_TIMEOUT,
            max_stdout: MAX_CLI_AUTH_OUTPUT,
            max_stderr: MAX_CLI_AUTH_OUTPUT,
            // 用户显式触发退出登录不受后台探测 WSL 退避门控阻拦（R27-Q3a）。
            respect_wsl_backoff: false,
            // OPT-014（用户确认）：`agy logout` 变更正式账号状态，必须继续使用用户真实 HOME。
            home_mode: CliHomeMode::UserHome,
            wake_policy: crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserConfigSave,
            ),
        },
    )
    .await
    .map_err(|err| match err {
        IsolatedCliError::WslBackoff(msg) => crate::ApiError::new(503, msg),
        IsolatedCliError::Build(e) => {
            crate::ApiError::new(500, format!("无法构造 agy logout 命令：{e:#}"))
        }
        IsolatedCliError::Spawn(e) => {
            crate::ApiError::new(500, format!("无法启动 agy logout：{e}"))
        }
        IsolatedCliError::Read(e) => {
            crate::ApiError::new(500, format!("执行 agy logout 失败：{e:#}"))
        }
        IsolatedCliError::Timeout => crate::ApiError::new(504, "执行 agy logout 超时"),
        IsolatedCliError::WslSystem { detail, .. } => {
            crate::ApiError::new(503, format!("退出登录失败（WSL 系统异常）：{detail}"))
        }
    })?;
    let clean_stdout = super::quota_identity::strip_ansi_sequences(&output.stdout_text);
    let clean_stderr = super::quota_identity::strip_ansi_sequences(&output.stderr_text);
    let lower = format!("{clean_stdout}\n{clean_stderr}").to_ascii_lowercase();
    if lower.contains("unexpected argument \"logout\"")
        || lower.contains("unknown command \"logout\"")
    {
        return Err(crate::ApiError::new(
            409,
            "当前 Antigravity CLI 版本不支持命令行退出登录（需要 agy 1.5.28 及以上），请先升级后重试",
        ));
    }
    if !output.status.success() {
        let detail = cli_usage_stderr_summary(&clean_stderr)
            .or_else(|| cli_usage_stderr_summary(&clean_stdout))
            .unwrap_or_else(|| format!("退出码 {:?}", output.status.code()));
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
    // 用户要求 5h/7d 窗口首次跨过 `resetsAt` 时立即强制更新（由 `usage_requires_immediate_reset_refresh`
    // 单次触发）；经用户确认 AGY-019 调整，Antigravity 多分组健康缓存单次重探后恢复 60s 稳态冷却，
    // 禁止因闲置分组持续返回旧 `resetsAt` 将健康缓存压回 15s 重试循环（Claude 单层快照仍维持原 15s/5s）。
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

fn cached_quota_usage(
    cached: Option<&CachedQuotaUsage>,
    config: &EnvConfig,
    scope: &str,
    manual_refresh: bool,
) -> (bool, Value) {
    let cached = cached.filter(|c| c.config == *config && c.scope == scope);
    let now = now_ms();
    let recent = cached.is_some_and(|c| {
        let Some(at) = c.checked else {
            return false;
        };
        let elapsed = at.elapsed();
        let unauthenticated = c.failure["kind"].as_str() == Some("unauthenticated");
        if !unauthenticated
            && c.retained.as_ref().is_some_and(|usage| {
                crate::quota_snapshot::usage_requires_immediate_reset_refresh(usage, elapsed, now)
            })
        {
            return false;
        }
        elapsed < quota_cache_cooldown(c, manual_refresh)
    });
    // 完整额度观测长期保留，不因超过 72 小时自动丢弃；正常刷新按 60 秒、到期或瞬时失败按短退避重试。
    let retained = cached.and_then(|c| c.retained.as_ref());
    (recent, retained.cloned().unwrap_or(Value::Null))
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
            let start_ms = end_ms.saturating_sub(duration_ms);
            specs.push(ActiveWindowSpec {
                group_id: group_id.to_owned(),
                window_key: key.to_owned(),
                start_ms,
                end_ms,
                scan_start_ms: start_ms,
            });
        }
    }
    specs
}

fn local_windows(usage: &Value, changed_at: u64) -> Vec<ActiveWindowSpec> {
    collect_active_windows(usage)
        .into_iter()
        .filter(|w| w.end_ms > changed_at)
        .map(|mut w| {
            w.scan_start_ms = w.start_ms.max(changed_at);
            w
        })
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
            .map(|s| json!([
                s.group_id,
                s.window_key,
                s.start_ms,
                s.end_ms,
                s.scan_start_ms
            ]))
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
            elves_core::drain_until_newline(reader, None)?;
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct TranscriptUsageFingerprint {
    mtime_ms: u64,
    file_len: u64,
    prices_fingerprint: u64,
}

#[derive(Clone, Copy, Debug)]
struct CachedObservedCall {
    ts_ms: u64,
    group_id: &'static str,
    step_tokens: u64,
    step_cost: Option<f64>,
}

#[derive(Clone, Copy, Debug)]
enum StepObservationKind {
    Valid {
        group_id: &'static str,
        step_tokens: u64,
        step_cost: Option<f64>,
    },
    Invalid,
}

/// 同一步出现多行刷新时的紧凑观测记录（零原始 JSON 字符串），
/// 聚合阶段按当次 `[earliest_start, max_allowed_ts]` 过滤后再运行与原全量扫描完全一致的单步状态机。
#[derive(Clone, Copy, Debug)]
struct StepObservation {
    ts_ms: u64,
    kind: StepObservationKind,
}

/// OPT-060：单文件轻量用量摘要（严禁缓存原始 JSON 行或大文本）。
/// - 仅出现 1 次观测的常规步骤进入紧凑单次快表（`single_calls` / `single_invalids`）；
/// - 同一 `(branch_generation, step_index)` 出现多行刷新的步骤保留按原文件顺序的紧凑观测小列表（`multi_obs_steps`）；
/// - 窗口聚合阶段先按当次 `[earliest_start, observed_at_ms + 30s]` 过滤再折叠，数学上与原逐行扫描 100% 逐字节等价。
#[derive(Clone, Debug)]
struct CachedTranscriptUsageFile {
    fingerprint: TranscriptUsageFingerprint,
    single_calls: Vec<CachedObservedCall>,
    single_invalids: Vec<u64>,
    multi_obs_steps: Vec<Vec<StepObservation>>,
    file_bad_at_ms: u64,
    had_trailing_incomplete: bool,
}

struct TranscriptUsageCacheEntry {
    value: Arc<CachedTranscriptUsageFile>,
    seq: u64,
}

/// 线程安全托管的有界 LRU 转录单文件用量缓存（上限严格 `1,024` 个文件条目）。
struct TranscriptUsageFileCache {
    capacity: usize,
    next_seq: u64,
    entries: HashMap<PathBuf, TranscriptUsageCacheEntry>,
    lru_order: BTreeMap<u64, PathBuf>,
}

impl TranscriptUsageFileCache {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            next_seq: 0,
            entries: HashMap::new(),
            lru_order: BTreeMap::new(),
        }
    }

    fn alloc_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.saturating_add(1);
        self.next_seq
    }

    fn get(
        &mut self,
        key: &Path,
        expected: TranscriptUsageFingerprint,
    ) -> Option<Arc<CachedTranscriptUsageFile>> {
        let matches = self
            .entries
            .get(key)
            .is_some_and(|entry| entry.value.fingerprint == expected);
        if !matches {
            return None;
        }
        let new_seq = self.alloc_seq();
        let entry = self.entries.get_mut(key)?;
        self.lru_order.remove(&entry.seq);
        entry.seq = new_seq;
        self.lru_order.insert(new_seq, key.to_path_buf());
        Some(Arc::clone(&entry.value))
    }

    fn insert(&mut self, key: PathBuf, value: Arc<CachedTranscriptUsageFile>) {
        if self.capacity == 0 {
            return;
        }
        let new_seq = self.alloc_seq();
        if let Some(existing) = self.entries.get_mut(&key) {
            self.lru_order.remove(&existing.seq);
            existing.value = value;
            existing.seq = new_seq;
            self.lru_order.insert(new_seq, key);
            return;
        }
        self.lru_order.insert(new_seq, key.clone());
        self.entries.insert(
            key,
            TranscriptUsageCacheEntry {
                value,
                seq: new_seq,
            },
        );
        while self.entries.len() > self.capacity {
            let Some((_, oldest_key)) = self.lru_order.pop_first() else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.entries.clear();
        self.lru_order.clear();
        self.next_seq = 0;
    }

    #[cfg(test)]
    fn contains_key(&self, key: &Path) -> bool {
        self.entries.contains_key(key)
    }
}

struct TranscriptUsageCountersRef<'a> {
    hits: &'a AtomicU64,
    misses: &'a AtomicU64,
    file_parses: &'a AtomicU64,
}

static TRANSCRIPT_USAGE_FILE_CACHE: OnceLock<StdMutex<TranscriptUsageFileCache>> = OnceLock::new();
static TRANSCRIPT_USAGE_CACHE_HITS: AtomicU64 = AtomicU64::new(0);
static TRANSCRIPT_USAGE_CACHE_MISSES: AtomicU64 = AtomicU64::new(0);
static TRANSCRIPT_USAGE_FILE_PARSES: AtomicU64 = AtomicU64::new(0);

const GLOBAL_TRANSCRIPT_USAGE_COUNTERS: TranscriptUsageCountersRef<'static> =
    TranscriptUsageCountersRef {
        hits: &TRANSCRIPT_USAGE_CACHE_HITS,
        misses: &TRANSCRIPT_USAGE_CACHE_MISSES,
        file_parses: &TRANSCRIPT_USAGE_FILE_PARSES,
    };

fn transcript_usage_file_cache() -> &'static StdMutex<TranscriptUsageFileCache> {
    TRANSCRIPT_USAGE_FILE_CACHE.get_or_init(|| {
        StdMutex::new(TranscriptUsageFileCache::new(
            TRANSCRIPT_USAGE_FILE_CACHE_CAPACITY,
        ))
    })
}

#[cfg(test)]
fn transcript_usage_cache_stats_for_test() -> (u64, u64, u64, usize) {
    let len = transcript_usage_file_cache()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .len();
    (
        TRANSCRIPT_USAGE_CACHE_HITS.load(Ordering::Relaxed),
        TRANSCRIPT_USAGE_CACHE_MISSES.load(Ordering::Relaxed),
        TRANSCRIPT_USAGE_FILE_PARSES.load(Ordering::Relaxed),
        len,
    )
}

#[cfg(test)]
fn clear_transcript_usage_cache_for_test() {
    transcript_usage_file_cache()
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .clear();
    TRANSCRIPT_USAGE_CACHE_HITS.store(0, Ordering::Relaxed);
    TRANSCRIPT_USAGE_CACHE_MISSES.store(0, Ordering::Relaxed);
    TRANSCRIPT_USAGE_FILE_PARSES.store(0, Ordering::Relaxed);
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
}

fn hash_json_value_deterministic(value: &Value, hash: &mut u64) {
    match value {
        Value::Null => fnv1a_update(hash, &[0x00]),
        Value::Bool(flag) => fnv1a_update(hash, &[0x01, u8::from(*flag)]),
        Value::Number(num) => {
            if let Some(u) = num.as_u64() {
                fnv1a_update(hash, &[0x02]);
                fnv1a_update(hash, &u.to_le_bytes());
            } else if let Some(i) = num.as_i64() {
                fnv1a_update(hash, &[0x03]);
                fnv1a_update(hash, &i.to_le_bytes());
            } else if let Some(f) = num.as_f64() {
                let normalized = if f == 0.0 { 0.0f64 } else { f };
                fnv1a_update(hash, &[0x04]);
                fnv1a_update(hash, &normalized.to_bits().to_le_bytes());
            } else {
                let text = num.to_string();
                fnv1a_update(hash, &[0x05]);
                fnv1a_update(hash, &(text.len() as u64).to_le_bytes());
                fnv1a_update(hash, text.as_bytes());
            }
        }
        Value::String(text) => {
            fnv1a_update(hash, &[0x06]);
            fnv1a_update(hash, &(text.len() as u64).to_le_bytes());
            fnv1a_update(hash, text.as_bytes());
        }
        Value::Array(items) => {
            fnv1a_update(hash, &[0x07]);
            fnv1a_update(hash, &(items.len() as u64).to_le_bytes());
            for item in items {
                hash_json_value_deterministic(item, hash);
            }
        }
        Value::Object(map) => {
            fnv1a_update(hash, &[0x08]);
            fnv1a_update(hash, &(map.len() as u64).to_le_bytes());
            let mut entries: Vec<(&str, &Value)> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            entries.sort_unstable_by(|a, b| a.0.cmp(b.0));
            for (k, v) in entries {
                fnv1a_update(hash, &(k.len() as u64).to_le_bytes());
                fnv1a_update(hash, k.as_bytes());
                hash_json_value_deterministic(v, hash);
            }
        }
    }
}

/// 对公开价格表 JSON 生成确定性 64 位 FNV-1a 指纹（与字段顺序无关），确保价格表任意变更立即失效重算。
fn compute_prices_fingerprint(prices: &Value) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    hash_json_value_deterministic(prices, &mut hash);
    hash
}

/// 纯内存规范化转录文件绝对路径作为缓存键（统一路径分隔符、折叠 `.`，零额外磁盘 stat）。
fn normalize_transcript_cache_key(path: &Path) -> PathBuf {
    path.components().collect()
}

/// 读取并解析单个转录文件的全量去重计费步骤摘要（不按当次窗口截断）；
/// 仅当打开句柄在读完后仍与打开前 `(mtime_ms, file_len)` 一致时标记可入缓存，防止并发半写入污染缓存。
fn parse_transcript_file_usage(
    path: &Path,
    fingerprint: TranscriptUsageFingerprint,
    prices: &Value,
    line_buf: &mut Vec<u8>,
) -> Result<(CachedTranscriptUsageFile, bool), &'static str> {
    let Ok(file) = std::fs::File::open(path) else {
        return Err("transcript_open_failed");
    };
    let mut reader = BufReader::new(file);
    // 同一会话内按 (branch_generation, step_index) 收集每步的紧凑观测序列：
    // - 发生 /rewind 时推进 branch_generation，保留回退前已实际消耗的物理 API 调用且不与新分支复用步号碰撞；
    // - 损坏行或超长行按时间上界 file_bad_at_ms 仅隔离受影响窗口，不让历史旧坏行毒化今日活跃 5h 窗口；
    // - 仅出现 1 次观测的步骤存入紧凑快表，多行刷新步骤在聚合阶段按当次滑窗过滤后执行与基线一致的状态机折叠。
    let mut active_steps: BTreeMap<u64, Option<u64>> = BTreeMap::new();
    let mut branch_generation = 0u64;
    let mut step_observations: BTreeMap<(u64, u64), Vec<StepObservation>> = BTreeMap::new();
    let mut unkeyed_calls: Vec<CachedObservedCall> = Vec::new();
    let mut unkeyed_invalid_timestamps: Vec<u64> = Vec::new();
    let mut bad_pending = false;
    let mut file_bad_at_ms = 0u64;
    loop {
        let too_long = match read_bounded_jsonl_line(&mut reader, line_buf) {
            Ok(Some(too_long)) => too_long,
            Ok(None) => break,
            Err(_) => return Err("transcript_read_failed"),
        };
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
                && let Ok(row) = serde_json::from_slice::<Value>(line_buf)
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
        let Ok(row) = serde_json::from_slice::<Value>(line_buf) else {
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
        // 一旦出现用量字段，要求 input_tokens 与 output_tokens 为合法非负整数（cache_read_tokens 允许省略/null 视为 0），
        // 缺失或非法类型若带 step_index 则按同 key 暂记为 Invalid（可被后续同 step_index 完整行治愈），
        // 无 step_index 无法去重时记入 invalid_timestamps，在聚合阶段按当次窗口与时钟上限合并，绝不静默补零。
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
                step_observations
                    .entry((branch_generation, step))
                    .or_default()
                    .push(StepObservation {
                        ts_ms,
                        kind: StepObservationKind::Invalid,
                    });
            } else {
                unkeyed_invalid_timestamps.push(ts_ms);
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
        let step_cost =
            estimate_step_cost_usd(prices, &base_model, uncached_in, cache_read, out, reasoning);
        if let Some(step) = step_index_opt {
            step_observations
                .entry((branch_generation, step))
                .or_default()
                .push(StepObservation {
                    ts_ms,
                    kind: StepObservationKind::Valid {
                        group_id,
                        step_tokens,
                        step_cost,
                    },
                });
        } else {
            unkeyed_calls.push(CachedObservedCall {
                ts_ms,
                group_id,
                step_tokens,
                step_cost,
            });
        }
    }
    let cacheable = reader.into_inner().metadata().is_ok_and(|post_meta| {
        let post_mtime_ms = post_meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| u64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        post_meta.len() == fingerprint.file_len && post_mtime_ms == fingerprint.mtime_ms
    });
    let mut single_calls = unkeyed_calls;
    let mut single_invalids = unkeyed_invalid_timestamps;
    let mut multi_obs_steps: Vec<Vec<StepObservation>> = Vec::new();
    for obs_list in step_observations.into_values() {
        if obs_list.len() == 1 {
            let obs = obs_list[0];
            match obs.kind {
                StepObservationKind::Valid {
                    group_id,
                    step_tokens,
                    step_cost,
                } => single_calls.push(CachedObservedCall {
                    ts_ms: obs.ts_ms,
                    group_id,
                    step_tokens,
                    step_cost,
                }),
                StepObservationKind::Invalid => single_invalids.push(obs.ts_ms),
            }
        } else if !obs_list.is_empty() {
            multi_obs_steps.push(obs_list);
        }
    }
    Ok((
        CachedTranscriptUsageFile {
            fingerprint,
            single_calls,
            single_invalids,
            multi_obs_steps,
            file_bad_at_ms,
            had_trailing_incomplete: bad_pending,
        },
        cacheable,
    ))
}

/// 按与原逐行扫描完全一致的单步覆盖状态机，仅在 `[earliest_start, max_allowed_ts]` 有效观测点上折叠同一步多行刷新。
fn fold_multi_step_observations_in_window(
    observations: &[StepObservation],
    earliest_start: u64,
    max_allowed_ts: u64,
) -> Option<StepObservation> {
    let mut folded: Option<StepObservation> = None;
    for &obs in observations {
        if obs.ts_ms < earliest_start || obs.ts_ms > max_allowed_ts {
            continue;
        }
        let replace = match folded {
            None => true,
            Some(prev) => match (prev.kind, obs.kind) {
                (StepObservationKind::Invalid, StepObservationKind::Invalid) => {
                    obs.ts_ms >= prev.ts_ms
                }
                (StepObservationKind::Valid { .. }, StepObservationKind::Invalid) => {
                    obs.ts_ms > prev.ts_ms
                }
                (StepObservationKind::Invalid, StepObservationKind::Valid { .. }) => true,
                (
                    StepObservationKind::Valid {
                        step_tokens: prev_tokens,
                        ..
                    },
                    StepObservationKind::Valid { step_tokens, .. },
                ) => {
                    obs.ts_ms > prev.ts_ms
                        || (obs.ts_ms == prev.ts_ms && step_tokens >= prev_tokens)
                }
            },
        };
        if replace {
            folded = Some(obs);
        }
    }
    folded
}

fn scan_local_transcript_windows_detailed(
    gemini_root: &Path,
    specs: &[ActiveWindowSpec],
    prices: &Value,
    observed_at_ms: u64,
) -> LocalScanOutcome {
    scan_local_transcript_windows_detailed_with_cache(
        gemini_root,
        specs,
        prices,
        observed_at_ms,
        transcript_usage_file_cache(),
        &GLOBAL_TRANSCRIPT_USAGE_COUNTERS,
    )
}

fn scan_local_transcript_windows_detailed_with_cache(
    gemini_root: &Path,
    specs: &[ActiveWindowSpec],
    prices: &Value,
    observed_at_ms: u64,
    file_cache: &StdMutex<TranscriptUsageFileCache>,
    counters: &TranscriptUsageCountersRef<'_>,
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
    let earliest_start = specs.iter().map(|s| s.scan_start_ms).min().unwrap_or(0);
    let max_allowed_ts = observed_at_ms.saturating_add(30_000);
    let prices_fingerprint = compute_prices_fingerprint(prices);

    // 1. 先跨三个产品目录按 conv_id 选出最新有效转录文件，再统一扫描：
    //    避免旧/空的 antigravity 目录提前抢注 seen_convs 导致活跃 antigravity-cli 转录被丢弃；
    //    全程核对中间目录与文件均非符号链接或 Windows Junction，严格区分 NotFound 与 I/O 错误，绝不伪造 0；
    //    顺带记录 symlink_metadata.len() 作为缓存指纹，避免额外磁盘 stat。
    let mut best_files: HashMap<String, (PathBuf, u64, u64)> = HashMap::new();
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
                let file_len = meta.len();
                if meta.file_type().is_symlink()
                    || !meta.is_file()
                    || file_len == 0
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
                    .is_none_or(|(_, prev_mtime, _)| mtime_ms > *prev_mtime);
                if replace {
                    best_files.insert(conv_id.clone(), (candidate, mtime_ms, file_len));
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

    let mut acc: Vec<Accumulator> = specs.iter().map(|_| Accumulator::default()).collect();
    let mut line_buf = Vec::new();
    for (path, mtime_ms, file_len) in best_files.into_values() {
        // 文件最后修改时间早于最早活跃窗口起点时直接跳过，不读取正文。
        if mtime_ms > 0 && mtime_ms < earliest_start {
            continue;
        }
        let cache_key = normalize_transcript_cache_key(&path);
        let fingerprint = TranscriptUsageFingerprint {
            mtime_ms,
            file_len,
            prices_fingerprint,
        };
        // OPT-060：命中单文件 (mtime_ms, file_len, prices_fingerprint) 缓存时 0 次 File::open、0 次 JSON 解析；
        // 未命中时解析全文件轻量步骤摘要并写回有界 LRU（上限 1,024）。
        let cached_opt = {
            let mut guard = file_cache.lock().unwrap_or_else(|err| err.into_inner());
            guard.get(&cache_key, fingerprint)
        };
        let cached = if let Some(hit) = cached_opt {
            counters.hits.fetch_add(1, Ordering::Relaxed);
            hit
        } else {
            counters.misses.fetch_add(1, Ordering::Relaxed);
            counters.file_parses.fetch_add(1, Ordering::Relaxed);
            let (parsed, cacheable) =
                match parse_transcript_file_usage(&path, fingerprint, prices, &mut line_buf) {
                    Ok(result) => result,
                    Err(reason) => {
                        return LocalScanOutcome {
                            metrics: Value::Null,
                            failure_reason: Some(reason),
                            incomplete_windows: Vec::new(),
                        };
                    }
                };
            let arc = Arc::new(parsed);
            if cacheable {
                let mut guard = file_cache.lock().unwrap_or_else(|err| err.into_inner());
                guard.insert(cache_key, Arc::clone(&arc));
            }
            arc
        };

        let mut effective_bad_at_ms = cached.file_bad_at_ms;
        if cached.had_trailing_incomplete {
            effective_bad_at_ms = effective_bad_at_ms.max(if mtime_ms > 0 {
                mtime_ms
            } else {
                observed_at_ms
            });
        }
        for &ts_ms in &cached.single_invalids {
            if ts_ms >= earliest_start && ts_ms <= max_allowed_ts {
                effective_bad_at_ms = effective_bad_at_ms.max(ts_ms);
            }
        }
        let accumulate_valid = |acc: &mut [Accumulator],
                                ts_ms: u64,
                                group_id: &'static str,
                                step_tokens: u64,
                                step_cost: Option<f64>| {
            for (idx, spec) in specs.iter().enumerate() {
                if spec.group_id == group_id && ts_ms >= spec.scan_start_ms && ts_ms <= spec.end_ms
                {
                    acc[idx].tokens = acc[idx].tokens.saturating_add(step_tokens);
                    match step_cost {
                        Some(cost) => acc[idx].cost_usd += cost,
                        None => acc[idx].missing_price = true,
                    }
                }
            }
        };
        for step_obs in &cached.multi_obs_steps {
            let Some(folded) =
                fold_multi_step_observations_in_window(step_obs, earliest_start, max_allowed_ts)
            else {
                continue;
            };
            match folded.kind {
                StepObservationKind::Invalid => {
                    effective_bad_at_ms = effective_bad_at_ms.max(folded.ts_ms);
                }
                StepObservationKind::Valid {
                    group_id,
                    step_tokens,
                    step_cost,
                } => accumulate_valid(&mut acc, folded.ts_ms, group_id, step_tokens, step_cost),
            }
        }
        if effective_bad_at_ms > 0 {
            for (idx, spec) in specs.iter().enumerate() {
                if spec.scan_start_ms <= effective_bad_at_ms {
                    acc[idx].incomplete = true;
                }
            }
        }
        for call in &cached.single_calls {
            if call.ts_ms < earliest_start || call.ts_ms > max_allowed_ts {
                continue;
            }
            accumulate_valid(
                &mut acc,
                call.ts_ms,
                call.group_id,
                call.step_tokens,
                call.step_cost,
            );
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
    let long_threshold_suffix = row
        .as_object()
        .map(|obj| {
            crate::session_metrics_cost::resolve_long_context_threshold_suffix(obj, context_len, "")
        })
        .unwrap_or_default();
    let rate = |base_key: &str| -> Option<f64> {
        if !long_threshold_suffix.is_empty() {
            let long_key = format!("{base_key}{long_threshold_suffix}");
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

#[cfg(test)]
fn build_native_wsl_time_zone_command(config: &EnvConfig) -> tokio::process::Command {
    // OPT-046（1-c3）：统一经去垫片 `resolve_wsl_executable()` 与受管 `kill_on_drop(false)` 构造。
    crate::preferences::build_wsl_time_zone_command(&config.distribution, &config.user)
}

async fn native_wsl_time_zone(config: &EnvConfig) -> Option<String> {
    if config.is_local() || !cfg!(windows) {
        return None;
    }
    // 复用 OPT-046 决策 1A 跨后端共享的 15 分钟 WSL 时区内存缓存（RequireRunning 零唤醒）。
    crate::preferences::wsl_time_zone_cached(&config.distribution, &config.user).await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod timezone_probe_command_tests {
    use super::*;

    #[test]
    fn native_wsl_time_zone_command_uses_resolved_wsl_and_login_shell() {
        let config = EnvConfig {
            distribution: "wsl-cc-us".into(),
            user: "junes".into(),
            executable: "/home/junes/.local/bin/agy".into(),
        };
        let cmd = build_native_wsl_time_zone_command(&config);
        assert_eq!(
            cmd.as_std().get_program(),
            crate::wsl_gateway::resolve_wsl_executable().as_os_str()
        );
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
        assert_eq!(args[13], crate::preferences::WSL_TIMEZONE_PROBE_SCRIPT_SH);
    }
}
