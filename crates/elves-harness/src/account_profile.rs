//! 三端（Codex、Claude、Antigravity）统一的账号档案、单实例 API 方案与接入偏好 SQLite 仓库层。
//!
//! 用户明确要求：
//! - 账号与版本标签以及额度数据作为多端统一业务数据持久保存在 `harness.db` 的 4 张正式物理表中
//!   （`instance_connections`、`account_profiles`、`api_profiles`、`profile_preferences`），不再散落独立 JSON；
//! - 同一实例支持多账号档案留存与切换（换号或切换至 API 模式时原账号置为 `inactive` 完整保留档案与历史额度，
//!   不覆盖、不丢失；仅显式退出登录时清除该账号展示并标为 `signed_out`）；
//! - 每个 Codex / Claude 实例保留 1 套完整 API 接入方案档案（多渠道聚合由独立代理管理器承担；Antigravity 不支持 API 模式），
//!   账号与 API 来回切换时不丢名称、URL、模型清单/角色映射及接入级偏好（隐藏模型、上下文大小、自动压缩阈值等）；
//! - 任何表均严禁存储 API Key、OAuth Token、Cookie 或 `id_token` 等敏感凭据原文。
use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::HarnessController;
use crate::storage::{Database, Domain};

const MAX_CONNECTION_BYTES: usize = 8 * 1024;
const MAX_ACCOUNT_BYTES: usize = 16 * 1024;
const MAX_API_PROFILE_BYTES: usize = 64 * 1024;
const MAX_PREFERENCE_BYTES: usize = 32 * 1024;
const PROFILE_REVALIDATE_MS: u64 = crate::cache::ACCOUNT_PROFILE_REVALIDATE_MS;
pub(crate) const API_PROFILE_SLOT_ID: &str = "api";

const FORBIDDEN_SECRET_KEYS: &[&str] = &[
    "access_token",
    "accesstoken",
    "refresh_token",
    "refreshtoken",
    "id_token",
    "idtoken",
    "apikey",
    "api_key",
    "openai_api_key",
    "anthropic_api_key",
    "anthropic_auth_token",
    "oauth_token",
    "tokens",
    "cookie",
    "cookies",
    "secret",
    "client_secret",
];

fn ensure_no_secret_keys(value: &Value, context: &str) -> anyhow::Result<()> {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                let lowered = key.trim().to_ascii_lowercase();
                ensure!(
                    !FORBIDDEN_SECRET_KEYS.contains(&lowered.as_str()),
                    "{context}禁止存储敏感凭据字段 {key}"
                );
                ensure_no_secret_keys(child, context)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                ensure_no_secret_keys(item, context)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn valid_backend(value: Option<&str>) -> bool {
    matches!(value, Some("codex" | "claude" | "antigravity"))
}

/// 校验 `Domain::InstanceConnections` 文档格式。
pub(crate) fn validate_connections_storage(value: &Value) -> anyhow::Result<()> {
    let records = value.as_object().context("实例连接状态记录必须是对象")?;
    for (key, record) in records {
        ensure!(!key.trim().is_empty(), "实例连接状态主键不能为空");
        let obj = record
            .as_object()
            .context("单条实例连接状态必须是 JSON 对象")?;
        ensure!(
            serde_json::to_vec(record)?.len() <= MAX_CONNECTION_BYTES,
            "单条实例连接状态超过 8 KiB 上限"
        );
        ensure_no_secret_keys(record, "实例连接状态")?;
        let backend = obj.get("backend").and_then(Value::as_str);
        ensure!(valid_backend(backend), "实例连接状态后端标识无效");
        let mode = obj.get("activeMode").and_then(Value::as_str);
        ensure!(
            matches!(mode, Some("account" | "api")),
            "实例连接状态接入模式无效"
        );
        ensure!(
            !(backend == Some("antigravity") && mode == Some("api")),
            "Antigravity 实例不支持 API 接入模式"
        );
    }
    Ok(())
}

/// 校验 `Domain::AccountProfiles` 文档格式，支持同实例多账号档案，严禁混入凭据字段。
pub(crate) fn validate_accounts_storage(value: &Value) -> anyhow::Result<()> {
    let records = value.as_object().context("账号档案记录必须是对象")?;
    for (key, record) in records {
        ensure!(!key.trim().is_empty(), "账号档案主键不能为空");
        let obj = record.as_object().context("单条账号档案必须是 JSON 对象")?;
        ensure!(
            serde_json::to_vec(record)?.len() <= MAX_ACCOUNT_BYTES,
            "单条账号档案超过 16 KiB 上限"
        );
        ensure_no_secret_keys(record, "账号档案")?;
        ensure!(
            valid_backend(obj.get("backend").and_then(Value::as_str)),
            "账号档案后端标识无效"
        );
        ensure!(
            obj.get("instanceId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty()),
            "账号档案缺少 instanceId"
        );
        ensure!(
            matches!(
                obj.get("status").and_then(Value::as_str),
                Some("active" | "inactive" | "signed_out")
            ),
            "账号档案状态无效"
        );
    }
    Ok(())
}

/// 校验 `Domain::ApiProfiles` 文档格式（仅 Codex / Claude，每实例 1 套，不含明文 API Key）。
pub(crate) fn validate_apis_storage(value: &Value) -> anyhow::Result<()> {
    let records = value.as_object().context("API 方案记录必须是对象")?;
    for (key, record) in records {
        ensure!(!key.trim().is_empty(), "API 方案主键不能为空");
        let obj = record
            .as_object()
            .context("单条 API 方案必须是 JSON 对象")?;
        ensure!(
            serde_json::to_vec(record)?.len() <= MAX_API_PROFILE_BYTES,
            "单条 API 方案超过 64 KiB 上限"
        );
        ensure_no_secret_keys(record, "API 方案")?;
        ensure!(
            matches!(
                obj.get("backend").and_then(Value::as_str),
                Some("codex" | "claude")
            ),
            "仅 Codex 与 Claude 实例支持保存 API 方案"
        );
    }
    Ok(())
}

/// 校验 `Domain::ProfilePreferences` 文档格式。
pub(crate) fn validate_preferences_storage(value: &Value) -> anyhow::Result<()> {
    let records = value.as_object().context("接入方案偏好记录必须是对象")?;
    for (key, record) in records {
        ensure!(!key.trim().is_empty(), "接入方案偏好主键不能为空");
        let obj = record
            .as_object()
            .context("单条接入方案偏好必须是 JSON 对象")?;
        ensure!(
            serde_json::to_vec(record)?.len() <= MAX_PREFERENCE_BYTES,
            "单条接入方案偏好超过 32 KiB 上限"
        );
        ensure_no_secret_keys(record, "接入方案偏好")?;
        ensure!(
            obj.get("instanceId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty()),
            "接入方案偏好缺少 instanceId"
        );
        ensure!(
            obj.get("profileId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty()),
            "接入方案偏好缺少 profileId"
        );
    }
    Ok(())
}

/// 生成稳定的多账号主键：同一实例下每个 `account_scope` 拥有唯一独立行。
pub(crate) fn account_profile_id(instance_id: &str, account_scope: &str) -> String {
    format!(
        "acc:{instance_id}::{}",
        elves_core::sha256_hex(account_scope)
    )
}

/// 生成按 `(instance_id, profile_id)` 隔离的接入偏好主键。
pub(crate) fn profile_preference_key(instance_id: &str, profile_id: &str) -> String {
    format!("{instance_id}::{profile_id}")
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstanceConnection {
    pub instance_id: String,
    pub backend: String,
    pub active_mode: String,
    pub active_profile_id: Option<String>,
    pub last_account_profile_id: Option<String>,
    #[serde(default)]
    pub has_api_profile: bool,
    pub switched_at: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountProfileRecord {
    pub profile_id: String,
    pub backend: String,
    pub instance_id: String,
    pub account_scope: String,
    pub email: Option<String>,
    pub plan: Option<String>,
    #[serde(default)]
    pub subscription_type: Option<String>,
    pub status: String,
    pub observed_at: u64,
    #[serde(default)]
    pub rpc_verified_at: u64,
    pub last_used_at: u64,
    #[serde(default)]
    pub metadata: Value,
}

pub(crate) struct ObservedAccountProfile<'a> {
    pub backend: &'a str,
    pub instance_id: &'a str,
    pub account_scope: String,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub subscription_type: Option<String>,
    pub signed_out: bool,
    pub observed_at: u64,
    pub rpc_verified_at: u64,
    pub metadata: Value,
}

impl AccountProfileRecord {
    /// 统一构造观测到的账号档案落盘记录：生成 `profile_id`、映射 `signed_out`/`active` 状态并写入当前 `last_used_at`。
    pub(crate) fn build_observed(input: ObservedAccountProfile<'_>) -> Self {
        let profile_id = account_profile_id(input.instance_id, &input.account_scope);
        Self {
            profile_id,
            backend: input.backend.to_owned(),
            instance_id: input.instance_id.to_owned(),
            account_scope: input.account_scope,
            email: input.email,
            plan: input.plan,
            subscription_type: input.subscription_type,
            status: if input.signed_out {
                "signed_out".to_owned()
            } else {
                "active".to_owned()
            },
            observed_at: input.observed_at,
            rpc_verified_at: input.rpc_verified_at,
            last_used_at: elves_core::now_ms(),
            metadata: input.metadata,
        }
    }

    pub(crate) fn is_active(&self) -> bool {
        self.status == "active"
    }

    pub(crate) fn is_signed_out(&self) -> bool {
        self.status == "signed_out"
    }

    pub(crate) fn display_pair(&self) -> (Option<String>, Option<String>) {
        if self.is_signed_out() {
            (None, None)
        } else {
            (self.email.clone(), self.plan.clone())
        }
    }

    fn needs_revalidate(&self, now: u64) -> bool {
        self.observed_at == 0
            || self.observed_at > now + 30_000
            || now.saturating_sub(self.observed_at) >= PROFILE_REVALIDATE_MS
    }

    fn needs_rpc_revalidate(&self, now: u64) -> bool {
        !self.is_signed_out()
            && (self.email.is_none()
                || self.plan.is_none()
                || self.rpc_verified_at == 0
                || self.rpc_verified_at > now + 30_000
                || now.saturating_sub(self.rpc_verified_at) >= PROFILE_REVALIDATE_MS)
    }

    fn needs_active_profile_write(
        &self,
        next: &Self,
        now: u64,
        exact_rpc_verified_at: bool,
    ) -> bool {
        let rpc_verified_stale = if exact_rpc_verified_at {
            self.rpc_verified_at != next.rpc_verified_at
        } else {
            self.rpc_verified_at == 0
        };
        !self.is_active()
            || self.email != next.email
            || self.plan != next.plan
            || self.metadata != next.metadata
            || rpc_verified_stale
            || self.needs_revalidate(now)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApiProfileRecord {
    pub instance_id: String,
    pub backend: String,
    pub name: String,
    pub base_url: String,
    pub auth_mode: String,
    #[serde(default)]
    pub models: Value,
    #[serde(default)]
    pub extra: Value,
    pub updated_at: u64,
    pub last_used_at: u64,
}

pub(crate) struct ApiModeSyncInput {
    pub backend: &'static str,
    pub name: String,
    pub base_url: String,
    pub auth_mode: String,
    pub models: Value,
    pub extra: Value,
}

impl ApiProfileRecord {
    pub(crate) fn matches_snapshot(&self, input: &ApiModeSyncInput) -> bool {
        self.name == input.name
            && self.base_url == input.base_url
            && self.auth_mode == input.auth_mode
            && self.models == input.models
            && self.extra == input.extra
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfilePreferenceRecord {
    pub instance_id: String,
    pub profile_id: String,
    #[serde(default)]
    pub hidden_models: Option<Vec<String>>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub auto_compact_pct: Option<u64>,
    pub updated_at: u64,
}

pub(crate) fn read_connection(
    directory: &Path,
    instance_id: &str,
) -> anyhow::Result<Option<InstanceConnection>> {
    let Some(value) =
        Database::open(directory)?.record(Domain::InstanceConnections, instance_id)?
    else {
        return Ok(None);
    };
    Ok(serde_json::from_value(value).ok())
}

pub(crate) fn list_account_profiles(
    directory: &Path,
    instance_id: &str,
) -> anyhow::Result<Vec<AccountProfileRecord>> {
    let rows =
        Database::open(directory)?.records_by_instance(Domain::AccountProfiles, instance_id)?;
    let mut list: Vec<AccountProfileRecord> = rows
        .into_iter()
        .filter_map(|(_, value)| serde_json::from_value::<AccountProfileRecord>(value).ok())
        .filter(|entry| entry.instance_id == instance_id)
        .collect();
    list.sort_by(|left, right| {
        right
            .is_active()
            .cmp(&left.is_active())
            .then_with(|| right.last_used_at.cmp(&left.last_used_at))
            .then_with(|| left.profile_id.cmp(&right.profile_id))
    });
    Ok(list)
}

pub(crate) fn find_account_by_scope(
    directory: &Path,
    instance_id: &str,
    account_scope: &str,
) -> anyhow::Result<Option<AccountProfileRecord>> {
    if account_scope.trim().is_empty() {
        return Ok(None);
    }
    let key = account_profile_id(instance_id, account_scope);
    let Some(value) = Database::open(directory)?.record(Domain::AccountProfiles, &key)? else {
        return Ok(None);
    };
    Ok(serde_json::from_value::<AccountProfileRecord>(value)
        .ok()
        .filter(|entry| entry.instance_id == instance_id && entry.account_scope == account_scope))
}

/// 读取实例当前处于活跃（或最近选中）的账号档案：
/// 若实例当前正处于 `api` 模式则返回 `None`（不把历史非活跃账号误展示到 API 模式）。
pub(crate) fn read_active_account(
    directory: &Path,
    instance_id: &str,
) -> anyhow::Result<Option<AccountProfileRecord>> {
    let db = Database::open(directory)?;
    let connection = db
        .record(Domain::InstanceConnections, instance_id)?
        .and_then(|v| serde_json::from_value::<InstanceConnection>(v).ok());
    if let Some(conn) = &connection {
        if conn.active_mode == "api" {
            return Ok(None);
        }
        if let Some(profile_id) = conn.active_profile_id.as_deref()
            && let Some(value) = db.record(Domain::AccountProfiles, profile_id)?
            && let Ok(record) = serde_json::from_value::<AccountProfileRecord>(value)
            && record.instance_id == instance_id
        {
            return Ok(Some(record));
        }
    }
    let accounts = list_account_profiles(directory, instance_id)?;
    Ok(accounts
        .into_iter()
        .find(|entry| entry.is_active() || entry.is_signed_out()))
}

/// 读取实例在 `account` 模式下优先使用的账号档案（即使当前切去 API 模式，也支持查回 `last_account_profile_id`）。
pub(crate) fn read_last_account(
    directory: &Path,
    instance_id: &str,
) -> anyhow::Result<Option<AccountProfileRecord>> {
    let db = Database::open(directory)?;
    if let Some(conn) = db
        .record(Domain::InstanceConnections, instance_id)?
        .and_then(|v| serde_json::from_value::<InstanceConnection>(v).ok())
        && let Some(profile_id) = conn
            .last_account_profile_id
            .as_deref()
            .or(conn.active_profile_id.as_deref())
            .filter(|id| *id != API_PROFILE_SLOT_ID)
        && let Some(value) = db.record(Domain::AccountProfiles, profile_id)?
        && let Ok(record) = serde_json::from_value::<AccountProfileRecord>(value)
        && record.instance_id == instance_id
    {
        return Ok(Some(record));
    }
    Ok(list_account_profiles(directory, instance_id)?
        .into_iter()
        .next())
}

/// 原子激活或更新指定账号档案：
/// 同实例其他活跃账号自动降为 `inactive` 保留（不删邮箱、版本与历史额度），并更新 `instance_connections`。
pub(crate) fn upsert_active_account(
    directory: &Path,
    mut record: AccountProfileRecord,
) -> anyhow::Result<()> {
    ensure!(
        !record.instance_id.trim().is_empty(),
        "账号档案缺少 instanceId"
    );
    ensure!(valid_backend(Some(&record.backend)), "账号档案后端标识无效");
    if record.profile_id.trim().is_empty() {
        record.profile_id = account_profile_id(&record.instance_id, &record.account_scope);
    }
    record.status = "active".to_owned();
    let encoded_active = serde_json::to_value(&record)?;
    ensure!(
        serde_json::to_vec(&encoded_active)?.len() <= MAX_ACCOUNT_BYTES,
        "单条账号档案超过 16 KiB 上限"
    );
    ensure_no_secret_keys(&encoded_active, "账号档案")?;

    let db = Database::open(directory)?;
    let existing_accounts = list_account_profiles(directory, &record.instance_id)?;
    let existing_conn = read_connection(directory, &record.instance_id)?;
    let has_api = existing_conn.as_ref().is_some_and(|c| c.has_api_profile)
        || db
            .record(Domain::ApiProfiles, &record.instance_id)?
            .is_some();

    let mut updates = Vec::new();
    for mut other in existing_accounts {
        if other.profile_id != record.profile_id && other.is_active() {
            other.status = "inactive".to_owned();
            updates.push((
                Domain::AccountProfiles,
                other.profile_id.clone(),
                Some(serde_json::to_value(&other)?),
            ));
        }
    }
    updates.push((
        Domain::AccountProfiles,
        record.profile_id.clone(),
        Some(encoded_active),
    ));
    let conn = InstanceConnection {
        instance_id: record.instance_id.clone(),
        backend: record.backend.clone(),
        active_mode: "account".to_owned(),
        active_profile_id: Some(record.profile_id.clone()),
        last_account_profile_id: Some(record.profile_id.clone()),
        has_api_profile: has_api,
        switched_at: record.last_used_at.max(elves_core::now_ms()),
    };
    updates.push((
        Domain::InstanceConnections,
        record.instance_id,
        Some(serde_json::to_value(&conn)?),
    ));
    db.apply_records(updates)
}

fn deactivate_active_accounts(
    accounts: Vec<AccountProfileRecord>,
    last_account: &mut Option<String>,
    updates: &mut Vec<(Domain, String, Option<Value>)>,
) -> anyhow::Result<bool> {
    let mut changed = false;
    for mut account in accounts {
        if account.is_active() {
            *last_account = Some(account.profile_id.clone());
            account.status = "inactive".to_owned();
            updates.push((
                Domain::AccountProfiles,
                account.profile_id.clone(),
                Some(serde_json::to_value(&account)?),
            ));
            changed = true;
        }
    }
    Ok(changed)
}

/// 切换至 API 模式时停用当前活跃账号（改为 `inactive` 并完整保留该账号档案与历史额度，绝不物理删除）。
pub(crate) fn deactivate_account_for_api(
    directory: &Path,
    instance_id: &str,
    backend: &str,
) -> anyhow::Result<bool> {
    ensure!(
        matches!(backend, "codex" | "claude"),
        "仅 Codex 与 Claude 实例支持切换至 API 模式"
    );
    let db = Database::open(directory)?;
    let existing_accounts = list_account_profiles(directory, instance_id)?;
    let existing_conn = read_connection(directory, instance_id)?;
    let has_api = existing_conn.as_ref().is_some_and(|c| c.has_api_profile)
        || db.record(Domain::ApiProfiles, instance_id)?.is_some();
    let mut last_account = existing_conn
        .as_ref()
        .and_then(|c| c.last_account_profile_id.clone());
    let mut updates = Vec::new();
    let changed = deactivate_active_accounts(existing_accounts, &mut last_account, &mut updates)?;

    let already_api = existing_conn.as_ref().is_some_and(|c| {
        c.active_mode == "api" && c.active_profile_id.as_deref() == Some(API_PROFILE_SLOT_ID)
    });
    if !already_api || changed {
        let conn = InstanceConnection {
            instance_id: instance_id.to_owned(),
            backend: backend.to_owned(),
            active_mode: "api".to_owned(),
            active_profile_id: Some(API_PROFILE_SLOT_ID.to_owned()),
            last_account_profile_id: last_account,
            has_api_profile: has_api,
            switched_at: elves_core::now_ms(),
        };
        updates.push((
            Domain::InstanceConnections,
            instance_id.to_owned(),
            Some(serde_json::to_value(&conn)?),
        ));
        db.apply_records(updates)?;
        return Ok(true);
    }
    Ok(false)
}

/// 明确退出当前账号：仅将当前活跃账号置为 `signed_out` 并清空邮箱/版本，保留同实例其他历史账号档案。
pub(crate) fn mark_active_account_signed_out(
    directory: &Path,
    instance_id: &str,
    backend: &str,
    metadata: Value,
) -> anyhow::Result<bool> {
    ensure!(valid_backend(Some(backend)), "账号档案后端标识无效");
    let db = Database::open(directory)?;
    let existing_accounts = list_account_profiles(directory, instance_id)?;
    let existing_conn = read_connection(directory, instance_id)?;
    let has_api = existing_conn.as_ref().is_some_and(|c| c.has_api_profile)
        || db.record(Domain::ApiProfiles, instance_id)?.is_some();
    let now = elves_core::now_ms();
    let mut updates = Vec::new();
    let mut changed = false;

    let mut target = existing_accounts.iter().find(|a| a.is_active()).cloned();
    if let Some(mut active) = target.take() {
        let had_display = active.email.is_some() || active.plan.is_some();
        active.status = "signed_out".to_owned();
        active.email = None;
        active.plan = None;
        active.subscription_type = None;
        active.observed_at = now;
        active.rpc_verified_at = 0;
        active.last_used_at = now;
        if metadata.is_object() {
            active.metadata = metadata;
        }
        updates.push((
            Domain::AccountProfiles,
            active.profile_id.clone(),
            Some(serde_json::to_value(&active)?),
        ));
        changed = had_display || true;
    } else if !existing_accounts
        .iter()
        .any(AccountProfileRecord::is_signed_out)
    {
        let signed_out_id = account_profile_id(instance_id, "__signed_out__");
        let record = AccountProfileRecord {
            profile_id: signed_out_id.clone(),
            backend: backend.to_owned(),
            instance_id: instance_id.to_owned(),
            account_scope: "__signed_out__".to_owned(),
            email: None,
            plan: None,
            subscription_type: None,
            status: "signed_out".to_owned(),
            observed_at: now,
            rpc_verified_at: 0,
            last_used_at: now,
            metadata,
        };
        updates.push((
            Domain::AccountProfiles,
            signed_out_id,
            Some(serde_json::to_value(&record)?),
        ));
    }

    let next_last = existing_accounts
        .iter()
        .find(|a| !a.is_active() && !a.is_signed_out())
        .map(|a| a.profile_id.clone());
    let conn = InstanceConnection {
        instance_id: instance_id.to_owned(),
        backend: backend.to_owned(),
        active_mode: "account".to_owned(),
        active_profile_id: None,
        last_account_profile_id: next_last,
        has_api_profile: has_api,
        switched_at: now,
    };
    updates.push((
        Domain::InstanceConnections,
        instance_id.to_owned(),
        Some(serde_json::to_value(&conn)?),
    ));
    db.apply_records(updates)?;
    Ok(changed)
}

/// 显式删除某条历史账号档案记录（供后续多账号管理列表删除操作调用）。
pub(crate) fn remove_account_profile(
    directory: &Path,
    instance_id: &str,
    profile_id: &str,
) -> anyhow::Result<bool> {
    let db = Database::open(directory)?;
    let Some(existing) = db.record(Domain::AccountProfiles, profile_id)? else {
        return Ok(false);
    };
    let parsed: AccountProfileRecord = serde_json::from_value(existing)?;
    if parsed.instance_id != instance_id {
        return Ok(false);
    }
    let mut updates = vec![
        (Domain::AccountProfiles, profile_id.to_owned(), None),
        (
            Domain::ProfilePreferences,
            profile_preference_key(instance_id, profile_id),
            None,
        ),
    ];
    if let Some(mut conn) = read_connection(directory, instance_id)? {
        let mut conn_changed = false;
        if conn.active_profile_id.as_deref() == Some(profile_id) {
            conn.active_profile_id = None;
            conn_changed = true;
        }
        if conn.last_account_profile_id.as_deref() == Some(profile_id) {
            conn.last_account_profile_id = list_account_profiles(directory, instance_id)?
                .into_iter()
                .find(|a| a.profile_id != profile_id && !a.is_signed_out())
                .map(|a| a.profile_id);
            conn_changed = true;
        }
        if conn_changed {
            updates.push((
                Domain::InstanceConnections,
                instance_id.to_owned(),
                Some(serde_json::to_value(&conn)?),
            ));
        }
    }
    db.apply_records(updates)?;
    Ok(true)
}

pub(crate) fn read_api_profile(
    directory: &Path,
    instance_id: &str,
) -> anyhow::Result<Option<ApiProfileRecord>> {
    let Some(value) = Database::open(directory)?.record(Domain::ApiProfiles, instance_id)? else {
        return Ok(None);
    };
    Ok(serde_json::from_value(value).ok())
}

/// 保存该实例的唯一 API 接入方案（仅 Codex / Claude，不含明文 API Key）；
/// 当 `activate == true` 时，在同一事务中将当前活跃账号降为 `inactive` 保留并把实例连接切换至 `api` 模式。
pub(crate) fn save_api_profile(
    directory: &Path,
    record: ApiProfileRecord,
    activate: bool,
) -> anyhow::Result<()> {
    ensure!(
        matches!(record.backend.as_str(), "codex" | "claude"),
        "仅 Codex 与 Claude 实例支持保存 API 方案"
    );
    let encoded = serde_json::to_value(&record)?;
    ensure!(
        serde_json::to_vec(&encoded)?.len() <= MAX_API_PROFILE_BYTES,
        "单条 API 方案超过 64 KiB 上限"
    );
    ensure_no_secret_keys(&encoded, "API 方案")?;

    // 串行化读-改-写连接与账号状态切换，防止并发只读 settings 进入 sync_api_mode 时交错覆写 last_account_profile_id。
    static API_PROFILE_WRITE_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> =
        std::sync::OnceLock::new();
    let _write_guard = API_PROFILE_WRITE_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let db = Database::open(directory)?;
    let existing_conn = read_connection(directory, &record.instance_id)?;
    let mut updates = vec![(
        Domain::ApiProfiles,
        record.instance_id.clone(),
        Some(encoded),
    )];
    if activate {
        let mut last_account = existing_conn
            .as_ref()
            .and_then(|c| c.last_account_profile_id.clone());
        deactivate_active_accounts(
            list_account_profiles(directory, &record.instance_id)?,
            &mut last_account,
            &mut updates,
        )?;
        let conn = InstanceConnection {
            instance_id: record.instance_id.clone(),
            backend: record.backend.clone(),
            active_mode: "api".to_owned(),
            active_profile_id: Some(API_PROFILE_SLOT_ID.to_owned()),
            last_account_profile_id: last_account,
            has_api_profile: true,
            switched_at: record.last_used_at.max(elves_core::now_ms()),
        };
        updates.push((
            Domain::InstanceConnections,
            record.instance_id,
            Some(serde_json::to_value(&conn)?),
        ));
    } else if let Some(mut conn) = existing_conn
        && !conn.has_api_profile
    {
        conn.has_api_profile = true;
        updates.push((
            Domain::InstanceConnections,
            record.instance_id,
            Some(serde_json::to_value(&conn)?),
        ));
    }
    db.apply_records(updates)
}

pub(crate) fn read_profile_preference(
    directory: &Path,
    instance_id: &str,
    profile_id: &str,
) -> anyhow::Result<Option<ProfilePreferenceRecord>> {
    let key = profile_preference_key(instance_id, profile_id);
    let Some(value) = Database::open(directory)?.record(Domain::ProfilePreferences, &key)? else {
        return Ok(None);
    };
    Ok(serde_json::from_value(value).ok())
}

pub(crate) fn write_profile_preference(
    directory: &Path,
    record: ProfilePreferenceRecord,
) -> anyhow::Result<()> {
    let encoded = serde_json::to_value(&record)?;
    ensure!(
        serde_json::to_vec(&encoded)?.len() <= MAX_PREFERENCE_BYTES,
        "单条接入方案偏好超过 32 KiB 上限"
    );
    ensure_no_secret_keys(&encoded, "接入方案偏好")?;
    let key = profile_preference_key(&record.instance_id, &record.profile_id);
    Database::open(directory)?.set_record(Domain::ProfilePreferences, &key, Some(encoded))
}

/// 将指定实例当前的接入级偏好快照保存到当前激活的 `profile_id` 槽位，避免切换账号/API 时丢失设置。
pub(crate) fn sync_active_profile_preference(
    directory: &Path,
    instance_id: &str,
    pref_entry: &Value,
) -> anyhow::Result<()> {
    let Some(conn) = read_connection(directory, instance_id)? else {
        return Ok(());
    };
    let Some(profile_id) = conn.active_profile_id else {
        return Ok(());
    };
    let hidden_models = pref_entry
        .get("hiddenModels")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        });
    let default_model = pref_entry
        .get("defaultModel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let default_reasoning_effort = pref_entry
        .get("defaultReasoningEffort")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let context_window = pref_entry.get("contextWindow").and_then(Value::as_u64);
    let auto_compact_pct = pref_entry.get("autoCompactPct").and_then(Value::as_u64);
    let next = ProfilePreferenceRecord {
        instance_id: instance_id.to_owned(),
        profile_id: profile_id.clone(),
        hidden_models,
        default_model,
        default_reasoning_effort,
        context_window,
        auto_compact_pct,
        updated_at: elves_core::now_ms(),
    };
    if let Some(prev) = read_profile_preference(directory, instance_id, &profile_id)?
        && prev.hidden_models == next.hidden_models
        && prev.default_model == next.default_model
        && prev.default_reasoning_effort == next.default_reasoning_effort
        && prev.context_window == next.context_window
        && prev.auto_compact_pct == next.auto_compact_pct
    {
        return Ok(());
    }
    write_profile_preference(directory, next)
}

// ============================================================================
// Codex 账号与单 API 方案统一适配
// ============================================================================

enum CodexAuthRead {
    LoggedIn(Option<String>, Option<String>, Option<u64>),
    NotLoggedIn,
    TransientError,
}

fn file_mtime_ms(path: &Path) -> Option<u64> {
    path.metadata()
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
}

fn inspect_codex_auth(codex_home: &Path) -> CodexAuthRead {
    let auth_path = codex_home.join("auth.json");
    if let Some((email, plan)) =
        elves_core::relay_config::chatgpt_account_identity_from_home(codex_home)
    {
        return CodexAuthRead::LoggedIn(email, plan, file_mtime_ms(&auth_path));
    }
    match std::fs::read_to_string(&auth_path) {
        Ok(_) => CodexAuthRead::NotLoggedIn,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => CodexAuthRead::NotLoggedIn,
        Err(_) => CodexAuthRead::TransientError,
    }
}

fn format_codex_plan_label(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(match trimmed.to_ascii_lowercase().as_str() {
        "plus" => "Plus".to_owned(),
        "pro" => "Pro".to_owned(),
        "team" => "Team".to_owned(),
        "enterprise" => "Enterprise".to_owned(),
        "free" => "Free".to_owned(),
        "go" => "Go".to_owned(),
        "edu" => "Edu".to_owned(),
        _ => {
            let mut chars = trimmed.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => return None,
            }
        }
    })
}

/// 校验并归一化账号邮箱：去除前后空白，要求恰好包含一个 `@`、local 与 domain 均非空、
/// 字节长度不超过 320 且不含空白或控制字符，通过后返回小写字符串。
pub(crate) fn normalize_email(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let (local, domain) = trimmed.split_once('@')?;
    (!local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && trimmed.len() <= 320
        && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace()))
    .then(|| trimmed.to_lowercase())
}

/// 校验并归一化订阅类型展示字段：去除前后空白，限制 1～64 字节、首字符为 ASCII 字母数字且仅含允许字符集。
pub(crate) fn sanitize_subscription_type(raw: Option<&str>) -> Option<String> {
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

/// 校验 IANA 风格时区名称（供浏览器 `Intl` 识别）：允许 `UTC` 或含 `/` 的安全相对路径形式，拒绝空白、超长、`..` 与非法字符。
pub(crate) fn valid_time_zone(value: &str) -> bool {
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

/// 解析本机/WSL 时区探测输出：优先采用登录环境 `__ELVES_TZ__`，未设置时回退 `/etc/localtime` 映射；缺少 `__ELVES_DATE__` 视作无效。
pub(crate) fn time_zone_from_probe(output: &str) -> Option<String> {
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

fn codex_account_scope(codex_home: &str, email: Option<&str>) -> String {
    match email.filter(|e| !e.trim().is_empty()) {
        Some(email) => format!("codex:{codex_home}:{}", email.to_lowercase()),
        None => format!("codex:{codex_home}:default"),
    }
}

fn matches_reusable_codex_home(record: &AccountProfileRecord, codex_home: &str) -> bool {
    !record.is_signed_out() && record.metadata["codexHome"].as_str() == Some(codex_home)
}

fn connection_needs_account_activation(
    conn: Option<&InstanceConnection>,
    profile_id: &str,
) -> bool {
    conn.is_none_or(|c| {
        c.active_mode != "account" || c.active_profile_id.as_deref() != Some(profile_id)
    })
}

/// Codex / Claude 切换或处于 API 模式时同步保存非敏感 API 方案并将原活跃账号降为 `inactive` 保留；
/// 仅当传入 `controller` 且此前未处于 `"api"` 模式时广播 `instance_settings_changed`。
pub(crate) async fn sync_api_mode(
    directory: &Path,
    instance_id: &str,
    input: ApiModeSyncInput,
    controller: Option<&HarnessController>,
) {
    let dir = directory.to_path_buf();
    let inst = instance_id.to_owned();
    let now = elves_core::now_ms();
    let changed = tokio::task::spawn_blocking(move || {
        let prev_conn = read_connection(&dir, &inst).ok().flatten();
        let prev_api = read_api_profile(&dir, &inst).ok().flatten();
        let unchanged = prev_conn
            .as_ref()
            .is_some_and(|c| c.active_mode == "api" && c.has_api_profile)
            && prev_api
                .as_ref()
                .is_some_and(|p| p.matches_snapshot(&input));
        if unchanged {
            return false;
        }
        let next = ApiProfileRecord {
            instance_id: inst,
            backend: input.backend.to_owned(),
            name: input.name,
            base_url: input.base_url,
            auth_mode: input.auth_mode,
            models: input.models,
            extra: input.extra,
            updated_at: now,
            last_used_at: now,
        };
        let _ = save_api_profile(&dir, next, true);
        prev_conn.as_ref().is_none_or(|c| c.active_mode != "api")
    })
    .await
    .unwrap_or(false);

    if changed && let Some(controller) = controller {
        controller
            .engines
            .shared_settings()
            .instance_settings_changed(controller, instance_id, &json!({}));
    }
}

/// Codex 设置页与账号模式统一入口：
/// 与 Claude、Antigravity 一样以 `harness.db` 的正式表（`account_profiles` + `instance_connections`）为多端统一持久存储；
/// 同实例换号自动保留旧账号档案为 `inactive`，读取 `auth.json` 时保留较新的在线 `account/read` 订阅版本；
/// 明确登出仅标记当前活跃账号 `signed_out`，临时 I/O 异常时复用已持久化记录不闪烁。
pub(crate) async fn codex_profile_for_settings(
    directory: &Path,
    instance_id: &str,
    codex_home: &Path,
    allow_probe: bool,
    controller: Option<&Arc<HarnessController>>,
) -> Option<(Option<String>, Option<String>)> {
    let dir = directory.to_path_buf();
    let inst = instance_id.to_owned();
    let home = codex_home.to_path_buf();
    let home_str = codex_home.to_string_lossy().into_owned();
    let now = elves_core::now_ms();
    let (result, changed, missing_field, rpc_overdue) = tokio::task::spawn_blocking(move || {
        let prev_active = read_active_account(&dir, &inst).ok().flatten();
        let previous_display = prev_active.as_ref().map(AccountProfileRecord::display_pair);
        match inspect_codex_auth(&home) {
            CodexAuthRead::LoggedIn(auth_email, auth_plan, auth_mtime_ms) => {
                let auth_email = auth_email.as_deref().and_then(normalize_email);
                let scope = codex_account_scope(&home_str, auth_email.as_deref());
                let existing_target = find_account_by_scope(&dir, &inst, &scope)
                    .ok()
                    .flatten()
                    .or_else(|| {
                        prev_active.clone().filter(|prev| {
                            matches_reusable_codex_home(prev, &home_str)
                                && (auth_email.is_none()
                                    || prev.email.is_none()
                                    || prev.email == auth_email)
                        })
                    });
                let (email, plan, rpc_verified_at) =
                    if let Some(prev) = existing_target.as_ref().filter(|p| !p.is_signed_out()) {
                        let email = auth_email.clone().or_else(|| prev.email.clone());
                        let prev_mtime = prev.metadata["authMtimeMs"].as_u64();
                        let auth_changed = prev_mtime != auth_mtime_ms;
                        // 若 auth.json 未变化且此前已通过在线 account/read 更新过订阅版本，保留较新的在线版本不被旧 JWT 回退。
                        let keep_rpc_plan =
                            !auth_changed && prev.rpc_verified_at > 0 && prev.plan.is_some();
                        let plan = if keep_rpc_plan {
                            prev.plan.clone()
                        } else {
                            auth_plan.clone().or_else(|| prev.plan.clone())
                        };
                        let rpc_at = if auth_changed {
                            0
                        } else {
                            prev.rpc_verified_at
                        };
                        (email, plan, rpc_at)
                    } else {
                        (auth_email, auth_plan, 0)
                    };
                let effective_scope = codex_account_scope(&home_str, email.as_deref());
                let profile_id = account_profile_id(&inst, &effective_scope);
                let metadata = json!({
                    "codexHome": home_str,
                    "authMtimeMs": auth_mtime_ms,
                });
                let next = AccountProfileRecord {
                    profile_id: profile_id.clone(),
                    backend: "codex".to_owned(),
                    instance_id: inst.clone(),
                    account_scope: effective_scope,
                    email: email.clone(),
                    plan: plan.clone(),
                    subscription_type: plan.clone(),
                    status: "active".to_owned(),
                    observed_at: now,
                    rpc_verified_at,
                    last_used_at: now,
                    metadata,
                };
                let prev_conn = read_connection(&dir, &inst).ok().flatten();
                let needs_write =
                    connection_needs_account_activation(prev_conn.as_ref(), &profile_id)
                        || existing_target
                            .as_ref()
                            .is_none_or(|prev| prev.needs_active_profile_write(&next, now, true));
                if needs_write {
                    let _ = upsert_active_account(&dir, next.clone());
                }
                let changed = previous_display != Some(next.display_pair());
                let missing = email.is_none() || plan.is_none();
                let rpc_overdue = next.needs_rpc_revalidate(now);
                (Some((email, plan)), changed, missing, rpc_overdue)
            }
            CodexAuthRead::NotLoggedIn => {
                let changed = if prev_active.as_ref().is_some_and(|p| p.is_active()) {
                    mark_active_account_signed_out(
                        &dir,
                        &inst,
                        "codex",
                        json!({"codexHome": home_str}),
                    )
                    .unwrap_or(false)
                } else {
                    false
                };
                (None, changed, false, false)
            }
            CodexAuthRead::TransientError => {
                // 原生 auth.json 临时不可读时复用 SQLite 已持久化记录，不因抖动清空展示。
                let reused = prev_active
                    .filter(|prev| matches_reusable_codex_home(prev, &home_str))
                    .map(|prev| (prev.email, prev.plan));
                (reused, false, false, false)
            }
        }
    })
    .await
    .unwrap_or((None, false, false, false));

    if changed && let Some(controller) = controller {
        controller
            .engines
            .shared_settings()
            .instance_settings_changed(controller, instance_id, &json!({}));
    }
    if allow_probe
        && instance_id == "codex:local"
        && (missing_field || rpc_overdue)
        && let Some(controller) = controller
    {
        // 已登录但缺失邮箱/版本时主动后台触发 account/read 补齐；已有完整展示仅超 24 小时复核时仅在引擎已运行状态下顺带复核。
        controller
            .engines
            .codex()
            .spawn_account_profile_probe(!missing_field)
            .await;
    }
    result
}

/// Codex 会话/能力探测触发式更新入口：在 `account/read` 自然返回账号信息时同步更新多账号 SQLite 表。
pub(crate) async fn observe_codex_account_read(
    directory: &Path,
    instance_id: &str,
    codex_home: &Path,
    account_response: &Value,
    controller: Option<&HarnessController>,
) {
    let account = &account_response["account"];
    let kind = account["type"].as_str().unwrap_or("");
    let is_chatgpt = matches!(kind, "chatgpt" | "chatgptAuthTokens");
    let is_api_key = matches!(kind, "apiKey" | "apikey");
    let kind_empty = kind.is_empty();
    let dir = directory.to_path_buf();
    let inst = instance_id.to_owned();
    let home = codex_home.to_path_buf();
    let home_str = codex_home.to_string_lossy().into_owned();
    let rpc_email = account["email"].as_str().and_then(normalize_email);
    let rpc_plan = format_codex_plan_label(
        account["planType"]
            .as_str()
            .or_else(|| account["plan_type"].as_str())
            .or_else(|| account["plan"].as_str()),
    );
    let now = elves_core::now_ms();
    let changed = tokio::task::spawn_blocking(move || {
        let prev_active = read_active_account(&dir, &inst).ok().flatten();
        let previous_display = prev_active.as_ref().map(AccountProfileRecord::display_pair);
        if is_chatgpt {
            let auth_mtime_ms = file_mtime_ms(&home.join("auth.json"));
            let auth_pair = elves_core::relay_config::chatgpt_account_identity_from_home(&home);
            let auth_email = auth_pair
                .as_ref()
                .and_then(|(e, _)| e.as_deref().and_then(normalize_email));
            let email = rpc_email.or(auth_email).or_else(|| {
                prev_active
                    .as_ref()
                    .filter(|p| matches_reusable_codex_home(p, &home_str))
                    .and_then(|p| p.email.clone())
            });
            let scope = codex_account_scope(&home_str, email.as_deref());
            let existing = find_account_by_scope(&dir, &inst, &scope).ok().flatten();
            let plan = rpc_plan
                .or_else(|| auth_pair.as_ref().and_then(|(_, p)| p.clone()))
                .or_else(|| {
                    existing
                        .as_ref()
                        .filter(|p| !p.is_signed_out())
                        .and_then(|p| p.plan.clone())
                });
            if email.is_none() && plan.is_none() {
                return false;
            }
            let profile_id = account_profile_id(&inst, &scope);
            let metadata = json!({
                "codexHome": home_str,
                "authMtimeMs": auth_mtime_ms,
            });
            let next = AccountProfileRecord {
                profile_id: profile_id.clone(),
                backend: "codex".to_owned(),
                instance_id: inst.clone(),
                account_scope: scope,
                email,
                plan: plan.clone(),
                subscription_type: plan,
                status: "active".to_owned(),
                observed_at: now,
                rpc_verified_at: now,
                last_used_at: now,
                metadata,
            };
            let prev_conn = read_connection(&dir, &inst).ok().flatten();
            let needs_write = connection_needs_account_activation(prev_conn.as_ref(), &profile_id)
                || existing
                    .as_ref()
                    .is_none_or(|prev| prev.needs_active_profile_write(&next, now, false));
            if needs_write {
                let _ = upsert_active_account(&dir, next.clone());
            }
            previous_display != Some(next.display_pair())
        } else if is_api_key {
            // 明确处于 API Key 模式时将活跃账号置为 inactive 保留（不删除账号历史数据）。
            deactivate_account_for_api(&dir, &inst, "codex").unwrap_or(false)
        } else if kind_empty && matches!(inspect_codex_auth(&home), CodexAuthRead::NotLoggedIn) {
            if prev_active.as_ref().is_some_and(|p| p.is_active()) {
                return mark_active_account_signed_out(
                    &dir,
                    &inst,
                    "codex",
                    json!({"codexHome": home_str}),
                )
                .unwrap_or(false);
            }
            false
        } else {
            false
        }
    })
    .await
    .unwrap_or(false);

    if changed && let Some(controller) = controller {
        controller
            .engines
            .shared_settings()
            .instance_settings_changed(controller, instance_id, &json!({}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn make_auth_json(email: &str, plan: &str) -> String {
        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"alg":"none","typ":"JWT"}"#);
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            json!({
                "email": email,
                "https://api.openai.com/auth": {
                    "chatgpt_plan_type": plan
                }
            })
            .to_string(),
        );
        json!({
            "auth_mode": "chatgpt",
            "tokens": {
                "access_token": "tok-test",
                "id_token": format!("{header}.{payload}.sig")
            }
        })
        .to_string()
    }

    #[test]
    fn normalize_email_validates_and_lowercases_boundaries() {
        assert_eq!(
            normalize_email("alice@example.test").as_deref(),
            Some("alice@example.test")
        );
        assert_eq!(
            normalize_email("  \tAlice.Smith@Example.COM\r\n ").as_deref(),
            Some("alice.smith@example.com")
        );

        for invalid in [
            "",
            "   ",
            "alice.example.com",
            "a@b@example.com",
            "a@@example.com",
            "@example.com",
            "alice@",
            "@",
            "alice bob@example.com",
            "alice\tbob@example.com",
            "alice@exa\nmple.com",
            "alice\0@example.com",
            "alice\x07@example.com",
            "alice@example\x1b.com",
            "alice@example\x7f.com",
        ] {
            assert_eq!(
                normalize_email(invalid),
                None,
                "非法邮箱不应通过校验：{invalid:?}"
            );
        }

        let max_valid = format!("{}@{}", "A".repeat(64), "b".repeat(255));
        assert_eq!(max_valid.len(), 320);
        let expected_max = format!("{}@{}", "a".repeat(64), "b".repeat(255));
        assert_eq!(normalize_email(&max_valid), Some(expected_max.clone()));
        assert_eq!(
            normalize_email(&format!("  {max_valid}\t\n")),
            Some(expected_max)
        );

        let too_long = format!("{}@{}", "a".repeat(64), "b".repeat(256));
        assert_eq!(too_long.len(), 321);
        assert_eq!(normalize_email(&too_long), None);
    }

    #[test]
    fn validators_reject_sensitive_credentials_and_antigravity_api_mode() {
        assert!(
            validate_accounts_storage(&json!({
                "acc:codex:local::1": {
                    "profileId": "acc:codex:local::1",
                    "backend": "codex",
                    "instanceId": "codex:local",
                    "accountScope": "codex:home:a@example.test",
                    "email": "a@example.test",
                    "plan": "Plus",
                    "status": "active",
                    "observedAt": 1,
                    "lastUsedAt": 1
                }
            }))
            .is_ok()
        );
        for key in [
            "access_token",
            "refresh_token",
            "id_token",
            "apiKey",
            "ANTHROPIC_AUTH_TOKEN",
            "tokens",
        ] {
            assert!(
                validate_accounts_storage(&json!({
                    "acc:codex:local::1": {
                        "profileId": "acc:codex:local::1",
                        "backend": "codex",
                        "instanceId": "codex:local",
                        "status": "active",
                        "metadata": { key: "secret-value" }
                    }
                }))
                .is_err(),
                "嵌套对象中的敏感字段 {key} 必须被拦截"
            );
            assert!(
                validate_apis_storage(&json!({
                    "codex:local": {
                        "instanceId": "codex:local",
                        "backend": "codex",
                        key: "sk-secret"
                    }
                }))
                .is_err(),
                "API 方案表禁止存储敏感字段 {key}"
            );
        }
        assert!(
            validate_apis_storage(&json!({
                "antigravity:local": {
                    "instanceId": "antigravity:local",
                    "backend": "antigravity"
                }
            }))
            .is_err(),
            "Antigravity 禁止保存 API 方案"
        );
        assert!(
            validate_connections_storage(&json!({
                "antigravity:local": {
                    "instanceId": "antigravity:local",
                    "backend": "antigravity",
                    "activeMode": "api"
                }
            }))
            .is_err(),
            "Antigravity 禁止切入 API 模式"
        );
    }

    #[tokio::test]
    async fn codex_multi_account_and_single_api_switch_preserves_all_profiles_and_preferences() {
        let state_dir = tempfile::tempdir().unwrap();
        let codex_home = tempfile::tempdir().unwrap();

        // 1. 账号 A 登录并写入独立 account_profiles 与 profile_preferences。
        std::fs::write(
            codex_home.path().join("auth.json"),
            make_auth_json("alice@example.test", "plus"),
        )
        .unwrap();
        let alice = codex_profile_for_settings(
            state_dir.path(),
            "codex:local",
            codex_home.path(),
            false,
            None,
        )
        .await;
        assert_eq!(
            alice,
            Some((
                Some("alice@example.test".to_owned()),
                Some("Plus".to_owned())
            ))
        );
        observe_codex_account_read(
            state_dir.path(),
            "codex:local",
            codex_home.path(),
            &json!({"account": {"type": "chatgpt", "email": "alice@example.test", "planType": "pro"}}),
            None,
        )
        .await;
        sync_active_profile_preference(
            state_dir.path(),
            "codex:local",
            &json!({"hiddenModels": ["o3-mini"], "autoCompactPct": 90}),
        )
        .unwrap();
        let alice_id = read_connection(state_dir.path(), "codex:local")
            .unwrap()
            .unwrap()
            .active_profile_id
            .unwrap();

        // 2. 切到账号 B：账号 A 变为 inactive 完整保留，账号 B 成为 active。
        std::fs::write(
            codex_home.path().join("auth.json"),
            make_auth_json("bob@example.test", "team"),
        )
        .unwrap();
        let bob = codex_profile_for_settings(
            state_dir.path(),
            "codex:local",
            codex_home.path(),
            false,
            None,
        )
        .await;
        assert_eq!(
            bob,
            Some((Some("bob@example.test".to_owned()), Some("Team".to_owned())))
        );
        let accounts = list_account_profiles(state_dir.path(), "codex:local").unwrap();
        assert_eq!(accounts.len(), 2, "同实例多账号应共存而不互相覆盖");
        assert_eq!(accounts[0].email.as_deref(), Some("bob@example.test"));
        assert_eq!(accounts[0].status, "active");
        assert_eq!(accounts[1].email.as_deref(), Some("alice@example.test"));
        assert_eq!(accounts[1].plan.as_deref(), Some("Pro"));
        assert_eq!(accounts[1].status, "inactive");

        // 3. 切到唯一 API 方案：保存完整 API 配置（不含 Key），账号 B 降为 inactive，账号 A/B 与偏好均零丢失。
        sync_api_mode(
            state_dir.path(),
            "codex:local",
            ApiModeSyncInput {
                backend: "codex",
                name: "本地聚合代理".to_owned(),
                base_url: "http://127.0.0.1:45221/v1".to_owned(),
                auth_mode: "openai_api_key".to_owned(),
                models: json!([{"requestModel": "gpt-5.4", "alias": "GPT-5.4", "contextWindow": 1000000}]),
                extra: json!({
                    "preferWebsockets": true,
                    "remoteCompactionV2": true,
                }),
            },
            None,
        )
        .await;
        let conn = read_connection(state_dir.path(), "codex:local")
            .unwrap()
            .unwrap();
        assert_eq!(conn.active_mode, "api");
        assert_eq!(conn.active_profile_id.as_deref(), Some(API_PROFILE_SLOT_ID));
        assert!(conn.has_api_profile);
        assert!(
            read_active_account(state_dir.path(), "codex:local")
                .unwrap()
                .is_none()
        );
        let saved_api = read_api_profile(state_dir.path(), "codex:local")
            .unwrap()
            .expect("应保留该实例的唯一 API 方案");
        assert_eq!(saved_api.name, "本地聚合代理");
        assert_eq!(saved_api.extra["preferWebsockets"], true);
        assert_eq!(saved_api.extra["remoteCompactionV2"], true);

        // 4. 切回账号 A：立即重新激活，且 API 方案与账号 A 的独立偏好均完好无损。
        std::fs::write(
            codex_home.path().join("auth.json"),
            make_auth_json("alice@example.test", "plus"),
        )
        .unwrap();
        let alice_back = codex_profile_for_settings(
            state_dir.path(),
            "codex:local",
            codex_home.path(),
            false,
            None,
        )
        .await;
        assert_eq!(
            alice_back.as_ref().and_then(|(e, _)| e.as_deref()),
            Some("alice@example.test")
        );
        assert!(
            read_api_profile(state_dir.path(), "codex:local")
                .unwrap()
                .is_some()
        );
        let alice_pref = read_profile_preference(state_dir.path(), "codex:local", &alice_id)
            .unwrap()
            .expect("账号 A 的独立偏好在多账号与 API 切换后应保持完整");
        assert_eq!(alice_pref.hidden_models, Some(vec!["o3-mini".to_owned()]));
        assert_eq!(alice_pref.auto_compact_pct, Some(90));

        // 5. 显式退出当前活跃账号 A（删除 auth.json）：仅账号 A 标为 signed_out，账号 B 档案仍保留。
        std::fs::remove_file(codex_home.path().join("auth.json")).unwrap();
        assert!(
            codex_profile_for_settings(
                state_dir.path(),
                "codex:local",
                codex_home.path(),
                false,
                None,
            )
            .await
            .is_none()
        );
        let after_logout = list_account_profiles(state_dir.path(), "codex:local").unwrap();
        assert!(
            after_logout
                .iter()
                .any(|a| a.email.as_deref() == Some("bob@example.test") && a.status == "inactive")
        );
        assert!(
            after_logout
                .iter()
                .any(|a| a.profile_id == alice_id && a.status == "signed_out" && a.email.is_none())
        );
    }

    #[test]
    fn sanitize_subscription_type_validates_and_trims_boundaries() {
        let len_64 = "A".repeat(64);
        let len_65 = "A".repeat(65);
        for (raw, expected) in [
            (None, None),
            (Some(""), None),
            (Some("   \t\n "), None),
            (Some("  max  "), Some("max")),
            (Some("Pro+ (v2.0)/Team_1-A"), Some("Pro+ (v2.0)/Team_1-A")),
            (Some(len_64.as_str()), Some(len_64.as_str())),
            (Some(len_65.as_str()), None),
            (Some("-max"), None),
            (Some("_pro"), None),
            (Some("max\nprivate"), None),
            (Some("<img src=x>"), None),
            (Some("pro™"), None),
        ] {
            assert_eq!(
                sanitize_subscription_type(raw).as_deref(),
                expected,
                "sanitize_subscription_type 边界不符合预期：{raw:?}"
            );
        }
    }

    #[test]
    fn valid_time_zone_validates_iana_boundaries() {
        let max_valid = format!("Etc/{}", "A".repeat(124));
        let too_long = format!("Etc/{}", "A".repeat(125));
        assert_eq!(max_valid.len(), 128);
        assert_eq!(too_long.len(), 129);
        for (raw, expected) in [
            ("UTC", true),
            ("  Asia/Shanghai  ", true),
            ("America/Argentina/Buenos_Aires", true),
            ("Etc/GMT+8", true),
            (max_valid.as_str(), true),
            (too_long.as_str(), false),
            ("", false),
            ("   ", false),
            ("PST8PDT", false),
            ("/Asia/Shanghai", false),
            ("Asia/../Shanghai", false),
            ("Asia/Shang hai", false),
            ("Asia/Shang\nhai", false),
            ("Asia/Shang:hai", false),
        ] {
            assert_eq!(
                valid_time_zone(raw),
                expected,
                "valid_time_zone 边界不符合预期：{raw:?}"
            );
        }
    }

    #[test]
    fn time_zone_from_probe_parses_probe_lines_and_fallbacks() {
        for (output, expected) in [
            (
                "__ELVES_TZ__America/Los_Angeles\n__ELVES_DATE__2026-11-14\n__ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n",
                Some("America/Los_Angeles"),
            ),
            (
                "__ELVES_TZ__\n__ELVES_DATE__2026-11-14\n__ELVES_LOCALTIME__/usr/lib/zoneinfo/Asia/Tokyo\n",
                Some("Asia/Tokyo"),
            ),
            (
                "__ELVES_TZ__\n__ELVES_DATE__2026-11-14\n__ELVES_LOCALTIME__UTC\n",
                Some("UTC"),
            ),
            (
                "__ELVES_TZ__PST8PDT\n__ELVES_DATE__2026-11-14\n__ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n",
                None,
            ),
            (
                "__ELVES_TZ__Asia/Shanghai\n__ELVES_DATE__   \n__ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n",
                None,
            ),
            (
                "__ELVES_TZ__Asia/Shanghai\n__ELVES_LOCALTIME__/usr/share/zoneinfo/Asia/Shanghai\n",
                None,
            ),
        ] {
            assert_eq!(
                time_zone_from_probe(output).as_deref(),
                expected,
                "time_zone_from_probe 解析不符合预期：{output:?}"
            );
        }
    }

    #[test]
    fn needs_active_profile_write_respects_rpc_verified_mode() {
        let now = 1_000_000u64;
        let base = |status: &str, email: Option<&str>, plan: Option<&str>, rpc_at: u64| {
            AccountProfileRecord {
                profile_id: "acc:codex:local::1".to_owned(),
                backend: "codex".to_owned(),
                instance_id: "codex:local".to_owned(),
                account_scope: "codex:/home:a@example.test".to_owned(),
                email: email.map(str::to_owned),
                plan: plan.map(str::to_owned),
                subscription_type: plan.map(str::to_owned),
                status: status.to_owned(),
                observed_at: now - 1_000,
                rpc_verified_at: rpc_at,
                last_used_at: now - 1_000,
                metadata: json!({"codexHome": "/home", "authMtimeMs": 123}),
            }
        };
        let next = base("active", Some("a@example.test"), Some("Pro"), 200);
        let cases = [
            (
                "exact_same_rpc",
                base("active", Some("a@example.test"), Some("Pro"), 200),
                true,
                false,
            ),
            (
                "exact_diff_rpc",
                base("active", Some("a@example.test"), Some("Pro"), 100),
                true,
                true,
            ),
            (
                "nonzero_diff_rpc",
                base("active", Some("a@example.test"), Some("Pro"), 100),
                false,
                false,
            ),
            (
                "nonzero_zero_rpc",
                base("active", Some("a@example.test"), Some("Pro"), 0),
                false,
                true,
            ),
            (
                "inactive_status",
                base("inactive", Some("a@example.test"), Some("Pro"), 200),
                true,
                true,
            ),
            (
                "changed_plan",
                base("active", Some("a@example.test"), Some("Plus"), 200),
                false,
                true,
            ),
        ];
        for (name, prev, exact_rpc, expected) in cases {
            assert_eq!(
                prev.needs_active_profile_write(&next, now, exact_rpc),
                expected,
                "case {name} failed"
            );
        }
    }
}
