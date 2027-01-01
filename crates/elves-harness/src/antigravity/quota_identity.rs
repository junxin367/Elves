//! 额度弹窗只消费所属实例已有的登录展示信息和原生等级，不发起认证或目录探测。
use super::{Antigravity, acp::EnvConfig};
use elves_core::now_ms;
use serde::Deserialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const PROFILE_REVALIDATE_MS: u64 = crate::cache::ACCOUNT_PROFILE_REVALIDATE_MS;

pub(super) fn strip_ansi_sequences(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            if i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                i += 2;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                continue;
            }
            if i + 1 < bytes.len() && bytes[i + 1] == b']' {
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 从 `agy acp --login`、`agy login` 或 `agy login --status` 输出中提取账号邮箱
/// （支持 `Logged in as <email>.`、`Signed in as <email> (Google OAuth).` 及 `OAuth: authenticated successfully as <email>`），
/// 避免登录后或 `agy >= 1.5.28` 邮箱核验时额外拉起后台 TUI。
/// 约束：只解析匹配到的邮箱地址并复用 `crate::account_profile::normalize_email` 严格校验，绝不接受或保存 URL / 授权码等敏感内容。
pub(crate) fn extract_terminal_login_email(text: &str) -> Option<String> {
    const STRIP_PUNCT: &[char] = &[
        '.', ',', ';', '!', ':', '\'', '"', '`', '(', ')', '<', '>', '[', ']',
    ];
    let mut found = None;
    for raw_line in text.split(['\r', '\n']) {
        let clean = strip_ansi_sequences(raw_line);
        let trimmed = clean.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(hit) = authenticated_email(trimmed) {
            found = Some(hit);
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        for needle in ["logged in as ", "signed in as "] {
            if let Some(pos) = lower.rfind(needle) {
                let rest = trimmed[pos + needle.len()..].trim_start();
                if let Some(token) = rest.split_whitespace().next() {
                    let candidate = token.trim_matches(STRIP_PUNCT);
                    if let Some(hit) = crate::account_profile::normalize_email(candidate) {
                        found = Some(hit);
                    }
                }
            }
        }
    }
    found
}

pub(super) fn authenticated_email(line: &str) -> Option<String> {
    let (prefix, value) = line.split_once("] OAuth: authenticated successfully as ")?;
    let mut fields = prefix.split_ascii_whitespace();
    let date = fields.next()?.as_bytes();
    if date.len() != 5 || date[0] != b'I' || !date[1..].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let time = fields.next()?;
    if chrono::NaiveTime::parse_from_str(time, "%H:%M:%S%.f").is_err() {
        return None;
    }
    let _thread = fields.next()?.parse::<u64>().ok()?;
    let loc = fields.next()?.strip_prefix("server_oauth.go:")?;
    if fields.next().is_some() || loc.parse::<u32>().is_err() {
        return None;
    }
    crate::account_profile::normalize_email(value)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limit: u64) -> Option<T> {
    if !path.is_absolute()
        || path
            .parent()
            .and_then(|p| p.symlink_metadata().ok())
            .is_none_or(|m| !m.is_dir())
        || path
            .symlink_metadata()
            .ok()
            .is_none_or(|m| !m.is_file() || m.len() > limit)
    {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= limit)
        .then(|| serde_json::from_slice(&bytes).ok())
        .flatten()
}

#[derive(Deserialize)]
struct AppLogin {
    #[serde(rename = "agy.onboarding.lastLoginUsername")]
    name: Option<String>,
}

pub(super) fn app_email(path: &Path) -> Option<String> {
    // 只反序列化 AGY 自己的上次登录邮箱；不读 Gemini CLI 的 google_accounts.json 或登录凭据。
    read_json::<AppLogin>(path, 2 * 1024 * 1024)?
        .name
        .as_deref()
        .and_then(crate::account_profile::normalize_email)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ChangedReason {
    Switch,
    Logout,
    Config,
}

impl ChangedReason {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Switch => "switch",
            Self::Logout => "logout",
            Self::Config => "config",
        }
    }

    fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "switch" => Some(Self::Switch),
            "logout" => Some(Self::Logout),
            "config" => Some(Self::Config),
            _ => None,
        }
    }
}

/// 记录显式登出前原账号的最小回溯锚点（不含任何凭据）：
/// - 登出态对外仍清空邮箱/等级/额度展示，防止暴露旧登录态；
/// - 同一邮箱授权过期或掉线后重新登录（含经无邮箱通道恢复再由 TUI 补齐同一邮箱）时，
///   凭此锚点无缝恢复原 `scope`（衔接 SQLite 中保留的 `lastForecast`）及原 `changed_at` / `changed_reason`；
/// - 重登换到不同邮箱或配置变更时丢弃该锚点并推进 `changed_at`，保持跨账号统计隔离。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SignedOutOrigin {
    pub email: String,
    pub scope: String,
    pub changed_at: u64,
    #[serde(default)]
    pub changed_reason: Option<String>,
}

#[derive(Clone)]
pub(super) struct Identity {
    config: EnvConfig,
    desktop: Option<String>,
    pub scope: String,
    pub email: Option<String>,
    pub(super) native_at: u64,
    tier: Option<String>,
    tier_at: u64,
    pub signed_out: bool,
    pub changed_at: u64,
    pub changed_reason: Option<ChangedReason>,
    pub signed_out_origin: Option<SignedOutOrigin>,
    // 只在当前进程复用未改动的 AGY 显示配置，重启或换路径后重新读取，不延长 CLI 证据有效期。
    desktop_stamp: Option<(PathBuf, u64, SystemTime)>,
}

impl Identity {
    fn new(config: &EnvConfig, desktop: Option<String>) -> Self {
        Self {
            config: config.clone(),
            email: desktop.clone(),
            desktop,
            scope: uuid::Uuid::new_v4().to_string(),
            native_at: 0,
            tier: None,
            tier_at: 0,
            signed_out: false,
            changed_at: 0,
            changed_reason: None,
            signed_out_origin: None,
            desktop_stamp: None,
        }
    }

    pub fn tier(&self) -> Option<&str> {
        // 用户明确要求账号与版本标签作为多端统一持久数据长期复用，不按固定时长自动清空；
        // 仅在显式退出登录、已知邮箱换号或 CLI 配置变化时清除，超时未自然更新时由后台定期复核覆盖。
        self.tier.as_deref().filter(|_| !self.signed_out)
    }

    pub(super) fn needs_email_revalidate(&self) -> bool {
        !self.signed_out && (self.email.is_none() || overdue(self.native_at))
    }

    /// 检查已确认的邮箱是否超过指定时长（用于方案 C 额度弹窗主动点击超过 5 分钟时的邮箱核对）。
    pub(super) fn email_stale_for(&self, max_age_ms: u64) -> bool {
        if self.signed_out || self.email.is_none() {
            return true;
        }
        let now = now_ms();
        self.native_at == 0
            || self.native_at > now + 30_000
            || now.saturating_sub(self.native_at) >= max_age_ms
    }

    pub(super) fn needs_tier_revalidate(&self) -> bool {
        !self.signed_out && (self.tier.is_none() || overdue(self.tier_at))
    }

    pub(super) fn has_desktop_login(&self) -> bool {
        self.desktop.is_some()
    }

    #[cfg(test)]
    pub(super) fn set_native_at_for_test(&mut self, at: u64) {
        self.native_at = at;
    }

    fn reconcile(
        &mut self,
        config: &EnvConfig,
        desktop: Option<String>,
        desktop_switch_at: Option<u64>,
    ) -> bool {
        // 账号与版本仅在实例配置变更或桌面登录账号切换时重置，不因超过 72 小时自动清空已有邮箱与等级。
        if self.config != *config || self.desktop != desktop || self.scope.is_empty() {
            // 仅在真正发生已知账号切换、登出后换到不同账号或配置变更时推进 changed_at 并记录原因；
            // 首次从未确认邮箱(None)补齐到登录邮箱，或登出后经桌面重新登录回同一邮箱均不视为换号。
            // 桌面换号优先锚定 app_storage.json 的修改时间（且不早于旧水位），避免外部先切号发消息、Elves 稍后才探测时误杀新窗口。
            let same_config = self.config == *config;
            let keep_signed_out = same_config && self.signed_out && desktop.is_none();
            let switch_at = desktop_switch_at
                .unwrap_or_else(now_ms)
                .max(self.changed_at);
            let same_email_relogin = if same_config
                && self.signed_out
                && let Some(mail) = desktop.as_deref()
            {
                self.signed_out_origin
                    .as_ref()
                    .filter(|origin| origin.email.eq_ignore_ascii_case(mail))
                    .cloned()
            } else {
                None
            };
            let keep_origin = keep_signed_out
                .then(|| self.signed_out_origin.clone())
                .flatten();
            let (restored_scope, changed_at, changed_reason) = if !same_config {
                (None, now_ms(), Some(ChangedReason::Config))
            } else if let Some(origin) = same_email_relogin {
                (
                    Some(origin.scope),
                    origin.changed_at,
                    origin
                        .changed_reason
                        .as_deref()
                        .and_then(ChangedReason::from_str),
                )
            } else if self.signed_out && desktop.is_some() {
                (None, switch_at, Some(ChangedReason::Logout))
            } else if self.email.is_some() && self.email != desktop {
                (None, switch_at, Some(ChangedReason::Switch))
            } else {
                (None, self.changed_at, self.changed_reason)
            };
            *self = Self::new(config, desktop);
            if let Some(scope) = restored_scope {
                self.scope = scope;
            }
            self.changed_at = changed_at;
            self.changed_reason = changed_reason;
            self.signed_out = keep_signed_out;
            self.signed_out_origin = keep_origin;
            true
        } else {
            false
        }
    }

    fn observe(&mut self, native: Option<String>, tier: Option<&str>, logout: bool) -> bool {
        if logout {
            if self.signed_out {
                return false;
            }
            // 用户要求（2026-12-10）：同一邮箱授权过期或掉线重登时保留原账号历史预测与已开启窗口统计；
            // 登出前若有已确认邮箱，记录原 scope 与 changed_at 锚点，同时对外立即切换为未登录空态。
            if let Some(prev_email) = self.email.clone()
                && !self.scope.is_empty()
            {
                self.signed_out_origin = Some(SignedOutOrigin {
                    email: prev_email,
                    scope: self.scope.clone(),
                    changed_at: self.changed_at,
                    changed_reason: self.changed_reason.map(|r| r.as_str().to_owned()),
                });
            }
            self.scope = uuid::Uuid::new_v4().to_string();
            self.changed_at = now_ms();
            self.changed_reason = Some(ChangedReason::Logout);
            self.signed_out = true;
            self.email = None;
            self.native_at = 0;
            self.tier = None;
            self.tier_at = 0;
            return true;
        }
        // 用户明确要求通过两个官方通道分别补齐账号和版本（TUI statusLine 确认邮箱与额度，ACP 补齐版本等级）：
        // 显式退出后仍不复活历史桌面邮箱，等待本实例新的认证邮箱；但不再因邮箱尚未就绪而丢弃 ACP 已返回的官方等级，
        // 并在首次从空邮箱补齐到确认邮箱时保留同一认证周期内已获取的等级；仅已知邮箱换号、登出换号或配置变化时清除旧等级。
        let email = native.clone().or_else(|| self.email.clone());
        let switched_known_email = self.email.is_some() && self.email != email;
        let email_changed = self.email != email;
        let same_email_origin = if !switched_known_email && let Some(mail) = email.as_deref() {
            self.signed_out_origin
                .as_ref()
                .filter(|origin| origin.email.eq_ignore_ascii_case(mail))
                .cloned()
        } else {
            None
        };
        let preserve_unattributed_tier = !switched_known_email
            && !self.signed_out
            && self.email.is_none()
            && email.is_some()
            && self.tier_at > 0
            && self.tier_at >= self.changed_at;
        if let Some(origin) = same_email_origin {
            // 同一邮箱掉线重登（含经无邮箱通道恢复后再由 TUI 补齐同一邮箱）：
            // 无缝恢复登出前的 scope 与 changed_at 边界，保留 SQLite 历史预估与重登前已开启窗口的本地统计。
            self.scope = origin.scope;
            self.changed_at = origin.changed_at;
            self.changed_reason = origin
                .changed_reason
                .as_deref()
                .and_then(ChangedReason::from_str);
            self.signed_out_origin = None;
            if !preserve_unattributed_tier {
                self.tier = None;
                self.tier_at = 0;
            }
        } else if email_changed {
            self.scope = uuid::Uuid::new_v4().to_string();
            // 仅在已知邮箱换号或登出后重登为不同/未知来源邮箱时推进 changed_at 并记录结构化原因；
            // WSL / 纯 CLI 实例无 app_storage.json，首次由 TUI/CLI 确认邮箱（None -> Some）不是换号，
            // 若误设 changed_at = now_ms() 会导致长达 5h~7d 的活跃窗口全部被 local_windows 过滤。
            if switched_known_email {
                self.changed_at = now_ms();
                self.changed_reason = Some(ChangedReason::Switch);
            } else if self.signed_out {
                self.changed_at = now_ms();
                self.changed_reason = Some(ChangedReason::Logout);
            }
            if email.is_some() {
                self.signed_out_origin = None;
            }
            if !preserve_unattributed_tier {
                self.tier = None;
                self.tier_at = 0;
            }
        } else if self.signed_out {
            // 从显式登出态经无邮箱通道（如 ACP 等级或无 stderr 邮箱的 usage 兜底）恢复登录时，
            // 同步轮转 scope 并先保守推进 changed_at（防止登录前在途 401 反向覆盖新登录态及未知身份期串数），
            // 同时保留 signed_out_origin，待随后 TUI 确认若是同一邮箱则恢复原 scope 与边界。
            self.scope = uuid::Uuid::new_v4().to_string();
            self.changed_at = now_ms();
            self.changed_reason = Some(ChangedReason::Logout);
            self.tier = None;
            self.tier_at = 0;
        }
        let was_out = self.signed_out;
        self.signed_out = false;
        self.email = email;
        if native.is_some() {
            self.native_at = now_ms();
        }
        if let Some(tier) = tier {
            self.tier = Some(tier.into());
            self.tier_at = now_ms().max(self.changed_at);
        }
        was_out || native.is_some() || tier.is_some()
    }
}

fn overdue(at: u64) -> bool {
    let now = now_ms();
    at == 0 || at > now + 30_000 || now.saturating_sub(at) >= PROFILE_REVALIDATE_MS
}

pub(super) fn format_account_profile(identity: &Identity) -> (Option<String>, Option<String>) {
    if identity.signed_out {
        return (None, None);
    }
    let email = identity.email.clone();
    let plan = identity.tier().map(|raw| {
        let trimmed = raw.trim();
        let stripped = trimmed
            .strip_prefix("Google AI ")
            .or_else(|| trimmed.strip_prefix("google ai "))
            .unwrap_or(trimmed)
            .trim();
        if stripped.is_empty() {
            trimmed.to_owned()
        } else {
            stripped.to_owned()
        }
    });
    (email, plan)
}

fn antigravity_account_scope(config: &EnvConfig, identity: &Identity) -> String {
    if let Some(email) = identity.email.as_deref().filter(|s| !s.trim().is_empty()) {
        format!(
            "agy:{}:email:{}",
            config.instance_id(),
            email.to_lowercase()
        )
    } else {
        format!("agy:{}:pending:{}", config.instance_id(), identity.scope)
    }
}

fn identity_to_account_record(
    instance_id: &str,
    account: &Identity,
) -> crate::account_profile::AccountProfileRecord {
    let account_scope = antigravity_account_scope(&account.config, account);
    let (email, plan) = format_account_profile(account);
    crate::account_profile::AccountProfileRecord::build_observed(
        crate::account_profile::ObservedAccountProfile {
            backend: "antigravity",
            instance_id,
            account_scope,
            email,
            plan,
            subscription_type: account.tier().map(str::to_owned),
            signed_out: account.signed_out,
            observed_at: account
                .native_at
                .max(account.tier_at)
                .max(account.changed_at),
            rpc_verified_at: account.tier_at,
            metadata: serde_json::json!({
                "config": account.config,
                "desktop": account.desktop,
                "scope": account.scope,
                "nativeAt": account.native_at,
                "tier": account.tier,
                "tierAt": account.tier_at,
                "changedAt": account.changed_at,
                "changedReason": account.changed_reason.map(ChangedReason::as_str),
                "signedOutOrigin": account.signed_out_origin,
            }),
        },
    )
}

fn identity_from_account_record(
    record: &crate::account_profile::AccountProfileRecord,
    cfg: &EnvConfig,
) -> Option<Identity> {
    if record.backend != "antigravity" {
        return None;
    }
    let stored_cfg: EnvConfig =
        serde_json::from_value(record.metadata.get("config")?.clone()).ok()?;
    if stored_cfg != *cfg {
        return None;
    }
    let scope = record.metadata["scope"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let desktop = record.metadata["desktop"].as_str().map(str::to_owned);
    let tier = record.metadata["tier"]
        .as_str()
        .or(record.subscription_type.as_deref())
        .map(str::to_owned);
    let signed_out_origin = record
        .metadata
        .get("signedOutOrigin")
        .and_then(|v| serde_json::from_value::<SignedOutOrigin>(v.clone()).ok())
        .filter(|o| !o.email.trim().is_empty() && !o.scope.trim().is_empty());
    Some(Identity {
        config: stored_cfg,
        desktop,
        scope,
        email: record.email.clone(),
        native_at: record.metadata["nativeAt"]
            .as_u64()
            .unwrap_or(record.observed_at),
        tier,
        tier_at: record.metadata["tierAt"]
            .as_u64()
            .unwrap_or(record.rpc_verified_at),
        signed_out: record.is_signed_out(),
        changed_at: record.metadata["changedAt"].as_u64().unwrap_or(0),
        changed_reason: record.metadata["changedReason"]
            .as_str()
            .and_then(ChangedReason::from_str),
        signed_out_origin,
        desktop_stamp: None,
    })
}

/// `observe_quota_identity_detailed` 在 `quota-identity:{id}` 互斥锁内原子返回的状态跃迁摘要，
/// 消除锁外读取旧缓存的 TOCTOU 竞态，并识别无邮箱 ACP 观测到的订阅等级冲突（暂不覆盖旧账号档案）。
pub(super) struct ObserveOutcome {
    pub account: Identity,
    pub scope_matched: bool,
    pub prev_signed_out: bool,
    pub tier_conflict_deferred: bool,
}

impl Antigravity {
    pub(super) async fn quota_gemini_root(&self, config: &EnvConfig) -> Option<PathBuf> {
        if config.is_local() {
            return Some(directories::BaseDirs::new()?.home_dir().join(".gemini"));
        }
        let home = crate::preferences::cached_user_home(
            &self.directory,
            &config.distribution,
            &config.user,
        )
        .await
        .or_else(|| {
            if config.user == "root" {
                Some("/root".into())
            } else if !config.user.is_empty() {
                Some(format!("/home/{}", config.user))
            } else {
                None
            }
        })?;
        crate::preferences::wsl_path(&config.distribution, &format!("{home}/.gemini")).ok()
    }
    pub(super) async fn remember_quota_login(
        &self,
        config: &EnvConfig,
        scope: &str,
        client: &super::AcpClient,
        tier: Option<&serde_json::Value>,
    ) {
        self.remember_quota_login_with_email(config, scope, client, tier, None)
            .await;
    }

    /// 终端登录完成后传入已确认邮箱（`known_email`），与 ACP 返回的订阅等级（`tier`）一次性原子落盘并广播一次设置变更，
    /// 避免先写空等级邮箱再写等级的两阶段闪断与重复后台探测。
    pub(super) async fn remember_quota_login_with_email(
        &self,
        config: &EnvConfig,
        scope: &str,
        client: &super::AcpClient,
        tier: Option<&serde_json::Value>,
        known_email: Option<&str>,
    ) {
        let id = config.instance_id();
        let tier = crate::account_profile::sanitize_subscription_type(
            tier.and_then(|t| t["name"].as_str()),
        );
        let email = client
            .login_email()
            .await
            .or_else(|| known_email.and_then(crate::account_profile::normalize_email));
        // 原子持锁观测：若 ACP 未提供邮箱且返回的订阅等级与已确认账号旧等级不同，
        // 暂不将新等级覆写到旧账号的 SQLite 档案中（防外部换号污染历史档案），转由后台 TUI 核对真实邮箱后再落盘。
        let outcome = self
            .observe_quota_identity_detailed(
                config,
                Some((scope, email.clone(), tier.as_deref(), false)),
                true,
            )
            .await;
        self.clear_login_watch(&id);
        if !outcome.scope_matched {
            return;
        }
        let missing_email = !outcome.account.signed_out && outcome.account.email.is_none();
        if missing_email {
            if outcome.prev_signed_out {
                self.clear_login_probe_cooldown(&id).await;
            }
            if let Some(service) = self.weak.upgrade() {
                service
                    .schedule_quota_probe(
                        config,
                        &outcome.account,
                        super::usage::PendingQuotaProbe {
                            force_tui_email: outcome.prev_signed_out,
                            force_tier_refresh: false,
                            tier_conflict_origin: false,
                            allow_wake: false,
                        },
                    )
                    .await;
            }
        } else if outcome.tier_conflict_deferred
            && self.can_trigger_tier_change_reprobe(&id)
            && let Some(service) = self.weak.upgrade()
        {
            // 合并排队触发 TUI 核对真实邮箱：仅在真正执行核对时才落位防抖，抢锁繁忙时不丢弃、不提前耗尽防抖。
            service
                .schedule_quota_probe(
                    config,
                    &outcome.account,
                    super::usage::PendingQuotaProbe {
                        force_tui_email: true,
                        force_tier_refresh: true,
                        tier_conflict_origin: true,
                        allow_wake: false,
                    },
                )
                .await;
        }
    }
    pub(super) async fn app_login_path(&self, config: &EnvConfig) -> Option<PathBuf> {
        #[cfg(test)]
        if config.is_local() && self.directory.join("fixture-agy").is_dir() {
            return Some(self.directory.join("fixture-agy/app_storage.json"));
        }
        if config.is_local() {
            return Some(
                directories::BaseDirs::new()?
                    .config_dir()
                    .join("antigravity/app_storage.json"),
            );
        }
        // OPT-061（复验 R-1）：已停机 WSL 发行版绝不拼接 `\\wsl.localhost\...` 路径触发 Plan9 冷唤醒，
        // 直接返回 `None` 仅读取本机 `account_profiles` SQLite 存档记录。
        if !self.is_wsl_running(&config.distribution).await {
            return None;
        }
        // WSL 从本发行版、本用户的 Home 读取；无桌面缓存的纯 CLI 实例只用自己的原生认证信息。
        let root = self.quota_gemini_root(config).await?;
        Some(root.parent()?.join(".config/antigravity/app_storage.json"))
    }

    pub(super) async fn quota_identity(&self, config: &EnvConfig) -> Identity {
        self.update_quota_identity(config, None).await
    }

    /// 只读返回该 Antigravity 实例的登录展示邮箱与订阅等级标签，不触发认证或上游探测。
    #[cfg(test)]
    pub async fn cached_account_profile(
        &self,
        config: &EnvConfig,
    ) -> (Option<String>, Option<String>) {
        let identity = self.quota_identity(config).await;
        format_account_profile(&identity)
    }

    pub(super) async fn update_quota_identity(
        &self,
        config: &EnvConfig,
        observation: Option<(&str, Option<String>, Option<&str>, bool)>,
    ) -> Identity {
        self.observe_quota_identity(config, observation).await.0
    }

    /// 在持锁协调当前账号后原子应用 `observation`，并返回 `(最新 Identity, observation 的预期 scope 是否命中当前账号)`；
    /// 供异步额度/等级探测路径区分「本轮观测提升待定 scope」与「探测期间外部并发切号导致观测被拒」。
    pub(super) async fn observe_quota_identity(
        &self,
        config: &EnvConfig,
        observation: Option<(&str, Option<String>, Option<&str>, bool)>,
    ) -> (Identity, bool) {
        let outcome = self
            .observe_quota_identity_detailed(config, observation, false)
            .await;
        (outcome.account, outcome.scope_matched)
    }

    pub(super) async fn observe_quota_identity_detailed(
        &self,
        config: &EnvConfig,
        observation: Option<(&str, Option<String>, Option<&str>, bool)>,
        defer_unattributed_tier_change: bool,
    ) -> ObserveOutcome {
        let id = config.instance_id();
        let gate = self.lock(&format!("quota-identity:{id}")).await;
        let _guard = gate.lock().await;
        let app = self.app_login_path(config).await;
        let dir = self.directory.clone();
        let cached = self.quota_identities.lock().await.get(&id).cloned();
        let cfg = config.clone();
        let (
            mut account,
            changed,
            healed_legacy_changed_at,
            previous_profile,
            prev_pending_profile_id,
            prev_scope_before_reconcile,
            was_signed_out_before_reconcile,
        ) = tokio::task::spawn_blocking({
            let dir = dir.clone();
            let id_read = id.clone();
            move || {
                let stamp = app.as_ref().and_then(|p| {
                    let m = p.symlink_metadata().ok()?;
                    (m.is_file()
                        && m.len() <= 2 * 1024 * 1024
                        && p.parent()?.symlink_metadata().ok()?.is_dir())
                    .then_some((p.clone(), m.len(), m.modified().ok()?))
                });
                let now_check = now_ms();
                let desktop_switch_at = stamp
                    .as_ref()
                    .and_then(|(_, _, modified)| {
                        modified.duration_since(SystemTime::UNIX_EPOCH).ok()
                    })
                    .and_then(|d| u64::try_from(d.as_millis()).ok())
                    .filter(|&ms| ms > 0 && ms <= now_check);
                let desktop = if stamp.is_some()
                    && cached.as_ref().is_some_and(|i| i.desktop_stamp == stamp)
                {
                    cached.as_ref().and_then(|i| i.desktop.clone())
                } else {
                    app.as_deref().and_then(app_email)
                };
                let mut healed_legacy_changed_at = false;
                let previous = cached.or_else(|| {
                    let record = crate::account_profile::read_active_account(&dir, &id_read)
                        .ok()
                        .flatten()?;
                    let mut identity = identity_from_account_record(&record, &cfg)?;
                    // 用户确认（AGY-006 方案 A 保守安全自愈）：
                    // 旧版曾把 WSL/纯 CLI 实例首次由 TUI/CLI 确认邮箱（None -> Some）误写入 changedAt，
                    // 仅当旧库记录缺少 changedReason、无桌面登录来源（desktop 为空）、状态为 active
                    // 且该实例在 account_profiles 中仅有唯一账号档案时安全归零，绝不放宽多账号切换隔离。
                    if record.is_active()
                        && identity.email.is_some()
                        && identity.desktop.is_none()
                        && desktop.is_none()
                        && identity.changed_at > 0
                        && identity.changed_reason.is_none()
                        && let Ok(profiles) =
                            crate::account_profile::list_account_profiles(&dir, &id_read)
                        && profiles.len() == 1
                        && profiles[0].profile_id == record.profile_id
                    {
                        identity.changed_at = 0;
                        healed_legacy_changed_at = true;
                    }
                    Some(identity)
                });
                let previous_profile = previous.as_ref().map(format_account_profile);
                let prev_scope_before_reconcile = previous.as_ref().map(|prev| prev.scope.clone());
                let was_signed_out_before_reconcile =
                    previous.as_ref().is_some_and(|prev| prev.signed_out);
                let prev_pending_id = previous.as_ref().and_then(|prev| {
                    prev.email.is_none().then(|| {
                        let scope = antigravity_account_scope(&cfg, prev);
                        crate::account_profile::account_profile_id(&id_read, &scope)
                    })
                });
                let first = previous.is_none() && desktop.is_some();
                // 多账号无缝切回：若桌面登录邮箱切换到另一个已存档历史账号，直接恢复其原 scope、等级与额度绑定。
                let switched_to_stored = desktop.as_deref().and_then(|mail| {
                    let changing_user = previous
                        .as_ref()
                        .is_none_or(|prev| prev.desktop.as_deref() != Some(mail));
                    if !changing_user {
                        return None;
                    }
                    let target_scope =
                        format!("agy:{}:email:{}", cfg.instance_id(), mail.to_lowercase());
                    crate::account_profile::find_account_by_scope(&dir, &id_read, &target_scope)
                        .ok()
                        .flatten()
                        .filter(|record| !record.is_signed_out())
                        .and_then(|record| identity_from_account_record(&record, &cfg))
                        .map(|mut restored| {
                            restored.desktop = desktop.clone();
                            restored.signed_out_origin = None;
                            if let Some(prev) = previous.as_ref() {
                                let switch_at = desktop_switch_at
                                    .unwrap_or(now_check)
                                    .max(prev.changed_at)
                                    .max(restored.changed_at);
                                if prev.email.is_some() && prev.email != restored.email {
                                    // 多账号切回历史账号时以 app_storage.json 修改时间锚定 changed_at 并持久化，既隔离切换前其他账号的本地转录，又不误伤切号后的首条消息。
                                    restored.changed_at = switch_at;
                                    restored.changed_reason = Some(ChangedReason::Switch);
                                } else if prev.signed_out {
                                    restored.changed_at = switch_at;
                                    restored.changed_reason = Some(ChangedReason::Logout);
                                } else if prev.changed_at > restored.changed_at {
                                    // 即便经由未确认邮箱中间态切回历史存档，changed_at 水位也绝不倒退，防止跨账号污染。
                                    restored.changed_at = prev.changed_at;
                                    restored.changed_reason =
                                        prev.changed_reason.or(restored.changed_reason);
                                } else if prev.changed_at == restored.changed_at
                                    && restored.changed_reason.is_none()
                                {
                                    restored.changed_reason = prev.changed_reason;
                                }
                            }
                            restored
                        })
                });
                let (mut account, changed) = if let Some(restored) = switched_to_stored {
                    (restored, true)
                } else {
                    let mut account =
                        previous.unwrap_or_else(|| Identity::new(&cfg, desktop.clone()));
                    let changed = account.reconcile(&cfg, desktop, desktop_switch_at)
                        || first
                        || healed_legacy_changed_at;
                    (account, changed)
                };
                account.desktop_stamp = stamp;
                (
                    account,
                    changed,
                    healed_legacy_changed_at,
                    previous_profile,
                    prev_pending_id,
                    prev_scope_before_reconcile,
                    was_signed_out_before_reconcile,
                )
            }
        })
        .await
        .unwrap_or_else(|_| {
            (
                Identity::new(config, None),
                false,
                false,
                None,
                None,
                None,
                false,
            )
        });
        let prev_scope_before_observe = account.scope.clone();
        let was_signed_out = account.signed_out;
        let scope_matched = observation
            .as_ref()
            .is_some_and(|(scope, ..)| *scope == account.scope);
        let mut tier_conflict_deferred = false;
        let updated = if let Some((scope, who, tier, logout)) = observation
            && scope == account.scope
        {
            if defer_unattributed_tier_change
                && !logout
                && who.is_none()
                && let Some(new_tier) = tier
                && !account.signed_out
                && account.email.is_some()
                && account
                    .tier()
                    .is_some_and(|old| !old.eq_ignore_ascii_case(new_tier))
            {
                // 无邮箱观测到订阅等级变化时暂不覆写当前账号档案，等待 TUI 核实真实邮箱后再提交或切号。
                tier_conflict_deferred = true;
                false
            } else {
                // WSL / 纯 CLI 经 TUI/ACP 切回已存档历史账号（A -> B -> A）时，恢复其原 scope 以保留历史额度快照关联。
                let restored_stored_scope = if !logout
                    && let Some(mail) = who.as_deref()
                    && account.email.as_deref() != Some(mail)
                {
                    let dir_lookup = dir.clone();
                    let id_lookup = id.clone();
                    let target_scope =
                        format!("agy:{}:email:{}", config.instance_id(), mail.to_lowercase());
                    let cfg_lookup = config.clone();
                    tokio::task::spawn_blocking(move || {
                        crate::account_profile::find_account_by_scope(
                            &dir_lookup,
                            &id_lookup,
                            &target_scope,
                        )
                        .ok()
                        .flatten()
                        .filter(|record| !record.is_signed_out())
                        .and_then(|record| identity_from_account_record(&record, &cfg_lookup))
                        .map(|stored| stored.scope)
                    })
                    .await
                    .ok()
                    .flatten()
                } else {
                    None
                };
                let did_update = account.observe(who, tier, logout);
                if did_update
                    && !account.signed_out
                    && let Some(old_scope) = restored_stored_scope
                    && !old_scope.is_empty()
                {
                    account.scope = old_scope;
                }
                did_update
            }
        } else {
            false
        };
        if changed || updated {
            let write = account.clone();
            let id_write = id.clone();
            let cleanup_pending = prev_pending_profile_id.filter(|_| write.email.is_some());
            let saved = tokio::task::spawn_blocking(move || {
                if write.signed_out {
                    let record = identity_to_account_record(&id_write, &write);
                    crate::account_profile::mark_active_account_signed_out(
                        &dir,
                        &id_write,
                        "antigravity",
                        record.metadata,
                    )
                    .is_ok()
                } else {
                    let record = identity_to_account_record(&id_write, &write);
                    let ok =
                        crate::account_profile::upsert_active_account(&dir, record.clone()).is_ok();
                    if ok
                        && let Some(old_pending) = cleanup_pending
                        && old_pending != record.profile_id
                    {
                        let _ = crate::account_profile::remove_account_profile(
                            &dir,
                            &id_write,
                            &old_pending,
                        );
                    }
                    ok
                }
            })
            .await;
            if !matches!(saved, Ok(true)) {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.account_cache_write_failed",
                    serde_json::json!({}),
                );
            } else if healed_legacy_changed_at {
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "antigravity.quota_legacy_changed_at_healed",
                    serde_json::json!({ "instanceId": id }),
                );
            }
        }
        let binding = crate::quota_snapshot::binding("antigravity", config);
        if account.signed_out && !was_signed_out {
            // 用户要求（2026-12-10）：显式登出态仅解除当前内存绑定并切至临时 signed_out 空槽隐藏旧额度，
            // 已确认邮箱账号的 SQLite 持久化快照与 lastForecast 保留在原 scope 下，供同一邮箱掉线重登无缝恢复；
            // 无确认邮箱的匿名临时 scope 仍按原逻辑清理。
            self.quota_snapshots.unbind_memory(&binding);
            if account.signed_out_origin.is_none() && !prev_scope_before_observe.is_empty() {
                self.quota_snapshots
                    .clear_scope(&binding, &prev_scope_before_observe);
            }
        }
        self.quota_snapshots.bind(
            &binding,
            &account.scope,
            account.email.is_some() && !account.signed_out,
        );
        if account.signed_out && (changed || updated) {
            self.quota_snapshots.clear(&binding, &account.scope);
        }
        let current_profile = format_account_profile(&account);
        self.quota_identities
            .lock()
            .await
            .insert(id.clone(), account.clone());
        // OPT-061（MUST-2）：桌面 App 或外部 CLI 切号/登出导致账号范围变化或进入登出态时，
        // 立即通过统一失效入口清理该实例内存与磁盘命令缓存，杜绝跨账号命令泄露。
        let account_switched_or_signed_out = prev_scope_before_reconcile
            .as_deref()
            .is_some_and(|prev| prev != account.scope)
            || account.scope != prev_scope_before_observe
            || (account.signed_out && (!was_signed_out || !was_signed_out_before_reconcile));
        if account_switched_or_signed_out {
            self.invalidate_instance_command_caches(&id).await;
        }
        // 当展示的账号邮箱或版本标签发生实质变化时，广播实例设置刷新事件，让多端已打开的设置页原地更新。
        if (changed || updated)
            && previous_profile.as_ref() != Some(&current_profile)
            && let Some(controller) = self.controller.get().and_then(std::sync::Weak::upgrade)
        {
            controller
                .engines
                .shared_settings()
                .instance_auth_changed(&controller, &id);
        }
        ObserveOutcome {
            account,
            scope_matched,
            prev_signed_out: was_signed_out,
            tier_conflict_deferred,
        }
    }
}
