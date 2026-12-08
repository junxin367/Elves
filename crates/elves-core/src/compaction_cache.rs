//! Prompt-cache lease inference for local compaction and session countdowns.
//!
//! Providers do not expose an absolute cache expiry. We therefore keep a
//! bounded, in-memory lease derived from trustworthy usage evidence. Restarting
//! the helper intentionally resets all leases to unknown.

use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::cache_expiry::{
    CacheExpiry, SessionCacheExpiry, infer_cache_expiry_with_hint, merge_cache_usage, request_ttl,
};
use crate::request_headers::RequestContext;
use crate::settings::RelayProfile;

const FIVE_MINUTES: Duration = Duration::from_secs(5 * 60);
const ONE_HOUR: Duration = Duration::from_secs(60 * 60);
const MAX_CACHE_LEASES: usize = 256;
const MAX_PENDING_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
/// 独立 `--proxy-service` 进程持久化的会话倒计时快照文件名，供 Harness 进程跨进程读取。
const SESSION_COUNTDOWN_SNAPSHOT_FILE: &str = "local-proxy-session-cache.json";
const PROXY_SERVICE_LOCK_FILE: &str = "local-proxy-service.lock";
const PROXY_SERVICE_STATUS_FILE: &str = "local-proxy-service.json";
const MAX_PERSISTED_SESSION_COUNTDOWNS: usize = 256;
static NEXT_OBSERVATION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CacheProtocol {
    Responses,
    ChatCompletions,
    Anthropic,
    Gemini,
}

impl CacheProtocol {
    fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chatCompletions",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CacheTtl {
    FiveMinutes,
    OneHour,
}

impl CacheTtl {
    fn duration(self) -> Duration {
        match self {
            Self::FiveMinutes => FIVE_MINUTES,
            Self::OneHour => ONE_HOUR,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::FiveMinutes => "5m",
            Self::OneHour => "1h",
        }
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct CacheLeaseKey {
    relay_id: String,
    endpoint: String,
    credential_sha256: String,
    protocol: String,
    model: String,
    session_identity: String,
    window_identity: String,
    prefix_sha256: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CacheLeaseState {
    Valid,
    Expired,
    Missing,
    IdentityUnavailable,
}

impl CacheLeaseState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Valid => "valid",
            Self::Expired => "expired",
            Self::Missing => "missing",
            Self::IdentityUnavailable => "identity_unavailable",
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct CacheLeaseDecision {
    pub(crate) state: CacheLeaseState,
    pub(crate) ttl: Option<&'static str>,
    pub(crate) remaining_ms: Option<u64>,
    pub(crate) identity_sha256: Option<String>,
}

impl CacheLeaseDecision {
    pub(crate) fn is_valid(&self) -> bool {
        self.state == CacheLeaseState::Valid
    }

    fn identity_unavailable() -> Self {
        Self {
            state: CacheLeaseState::IdentityUnavailable,
            ttl: None,
            remaining_ms: None,
            identity_sha256: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct UsageEvidence {
    cached_tokens: u64,
    cache_creation_tokens: u64,
    cache_creation_5m_tokens: u64,
    cache_creation_1h_tokens: u64,
    explicit_ttl: Option<CacheTtl>,
}

impl UsageEvidence {
    fn merge_usage(&mut self, usage: &Value) {
        self.cached_tokens = self.cached_tokens.max(
            [
                usage.pointer("/input_tokens_details/cached_tokens"),
                usage.pointer("/prompt_tokens_details/cached_tokens"),
                usage.get("cache_read_input_tokens"),
                usage.get("prompt_cache_hit_tokens"),
                usage.get("cachedContentTokenCount"),
            ]
            .into_iter()
            .filter_map(|value| value.and_then(Value::as_u64))
            .max()
            .unwrap_or(0),
        );
        self.cache_creation_tokens = self.cache_creation_tokens.max(
            [
                usage.get("cache_creation_input_tokens"),
                usage.pointer("/input_tokens_details/cache_write_tokens"),
                usage.pointer("/prompt_tokens_details/cache_write_tokens"),
            ]
            .into_iter()
            .filter_map(|value| value.and_then(Value::as_u64))
            .max()
            .unwrap_or(0),
        );
        self.cache_creation_5m_tokens = self.cache_creation_5m_tokens.max(
            [
                usage.pointer("/cache_creation/ephemeral_5m_input_tokens"),
                usage.get("cache_creation_5m_input_tokens"),
            ]
            .into_iter()
            .filter_map(|value| value.and_then(Value::as_u64))
            .max()
            .unwrap_or(0),
        );
        self.cache_creation_1h_tokens = self.cache_creation_1h_tokens.max(
            [
                usage.pointer("/cache_creation/ephemeral_1h_input_tokens"),
                usage.get("cache_creation_1h_input_tokens"),
            ]
            .into_iter()
            .filter_map(|value| value.and_then(Value::as_u64))
            .max()
            .unwrap_or(0),
        );
        if let Some(ttl) = usage.get("cache_ttl").and_then(Value::as_str) {
            self.explicit_ttl = match ttl.trim().to_ascii_lowercase().as_str() {
                "1h" => Some(CacheTtl::OneHour),
                "5m" | "mixed" => Some(CacheTtl::FiveMinutes),
                _ => self.explicit_ttl,
            };
        }
    }

    fn creation_ttl(
        self,
        _protocol: CacheProtocol,
        request_ttl_hint: Option<CacheTtl>,
    ) -> Option<CacheTtl> {
        if self.cache_creation_5m_tokens > 0 {
            return Some(CacheTtl::FiveMinutes);
        }
        if self.cache_creation_1h_tokens > 0 {
            return Some(CacheTtl::OneHour);
        }
        if self.cache_creation_tokens == 0 {
            return None;
        }
        self.explicit_ttl
            .or(request_ttl_hint)
            .or(Some(CacheTtl::FiveMinutes))
    }
}

#[derive(Clone)]
struct CacheLease {
    ttl: CacheTtl,
    expires_at: Instant,
    observation: u64,
}

#[derive(Default)]
struct CacheLeaseStore {
    leases: HashMap<CacheLeaseKey, CacheLease>,
    order: VecDeque<(CacheLeaseKey, u64)>,
}

impl CacheLeaseStore {
    fn decision(&mut self, key: &CacheLeaseKey, now: Instant) -> CacheLeaseDecision {
        let identity_sha256 = Some(cache_key_sha256(key));
        let Some(lease) = self.leases.get(key).cloned() else {
            return CacheLeaseDecision {
                state: CacheLeaseState::Missing,
                ttl: None,
                remaining_ms: None,
                identity_sha256,
            };
        };
        if now >= lease.expires_at {
            self.leases.remove(key);
            self.order.retain(|(candidate, _)| candidate != key);
            return CacheLeaseDecision {
                state: CacheLeaseState::Expired,
                ttl: Some(lease.ttl.label()),
                remaining_ms: Some(0),
                identity_sha256,
            };
        }
        CacheLeaseDecision {
            state: CacheLeaseState::Valid,
            ttl: Some(lease.ttl.label()),
            remaining_ms: Some(
                lease
                    .expires_at
                    .saturating_duration_since(now)
                    .as_millis()
                    .min(u128::from(u64::MAX)) as u64,
            ),
            identity_sha256,
        }
    }

    fn observe(
        &mut self,
        key: CacheLeaseKey,
        protocol: CacheProtocol,
        request_ttl_hint: Option<CacheTtl>,
        evidence: UsageEvidence,
        started_at: Instant,
        observation: u64,
    ) -> Option<CacheTtl> {
        if let Some(ttl) = evidence.creation_ttl(protocol, request_ttl_hint) {
            if self
                .leases
                .get(&key)
                .is_some_and(|lease| lease.observation > observation)
            {
                return None;
            }
            self.insert(
                key,
                CacheLease {
                    ttl,
                    expires_at: started_at + ttl.duration(),
                    observation,
                },
            );
            return Some(ttl);
        }
        if evidence.cached_tokens == 0 {
            return None;
        }
        if self
            .leases
            .get(&key)
            .is_some_and(|existing| existing.observation > observation)
        {
            return None;
        }
        let ttl = request_ttl_hint.unwrap_or(CacheTtl::FiveMinutes);
        self.insert(
            key,
            CacheLease {
                ttl,
                expires_at: started_at + ttl.duration(),
                observation,
            },
        );
        Some(ttl)
    }

    fn insert(&mut self, key: CacheLeaseKey, lease: CacheLease) {
        // 同一缓存键刷新租约时替换旧索引，队列大小随有效租约数量保持有界。
        self.order.retain(|(candidate, _)| candidate != &key);
        self.order.push_back((key.clone(), lease.observation));
        self.leases.insert(key, lease);
        while self.leases.len() > MAX_CACHE_LEASES {
            let Some((candidate, observation)) = self.order.pop_front() else {
                break;
            };
            if self
                .leases
                .get(&candidate)
                .is_some_and(|lease| lease.observation == observation)
            {
                self.leases.remove(&candidate);
            }
        }
    }
}

fn leases() -> &'static Mutex<CacheLeaseStore> {
    static LEASES: OnceLock<Mutex<CacheLeaseStore>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(CacheLeaseStore::default()))
}

#[derive(Clone)]
struct CountdownObservation {
    observation: u64,
    snapshot: SessionCacheExpiry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionCountdownEntry {
    observation: u64,
    expiry: Option<CacheExpiry>,
    model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    completed_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionCountdownSnapshot {
    process_id: u32,
    updated_at_ms: u64,
    sessions: HashMap<String, PersistedSessionCountdownEntry>,
}

fn countdowns() -> &'static Mutex<HashMap<CacheLeaseKey, CountdownObservation>> {
    static COUNTDOWNS: OnceLock<Mutex<HashMap<CacheLeaseKey, CountdownObservation>>> =
        OnceLock::new();
    COUNTDOWNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn snapshot_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn is_cargo_test_executable(path: &Path) -> bool {
    let Some(hash) = path
        .file_stem()
        .and_then(|name| name.to_str())
        .and_then(|name| name.rsplit_once('-'))
        .map(|(_, hash)| hash)
        .filter(|hash| hash.len() == 16 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
    else {
        return false;
    };
    let mut directories = path.ancestors().skip(1).map(|directory| {
        directory
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
    });
    match directories.next() {
        Some("deps") => true,
        Some("out") => {
            directories.next() == Some(hash)
                && directories
                    .next()
                    .is_some_and(|package| !package.is_empty())
                && directories.next() == Some("build")
        }
        _ => false,
    }
}

fn skip_default_state_dir_for_unconfigured_test() -> bool {
    static TEST_EXECUTABLE: OnceLock<bool> = OnceLock::new();
    let test_executable = *TEST_EXECUTABLE
        .get_or_init(|| std::env::current_exe().is_ok_and(|path| is_cargo_test_executable(&path)));
    test_executable && !crate::paths::state_dir_redirected()
}

fn service_lock_is_held(state_dir: &Path) -> bool {
    let lock_path = state_dir.join(PROXY_SERVICE_LOCK_FILE);
    let Ok(file) = OpenOptions::new().read(true).write(true).open(&lock_path) else {
        return false;
    };
    match file.try_lock_exclusive() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || matches!(error.raw_os_error(), Some(32 | 33)) =>
        {
            true
        }
        Err(_) => false,
    }
}

fn read_verified_proxy_runtime_state(
    state_dir: &Path,
) -> Option<crate::local_proxy_service::ProxyServiceRuntimeState> {
    if !service_lock_is_held(state_dir) {
        return None;
    }
    let bytes = fs::read(state_dir.join(PROXY_SERVICE_STATUS_FILE)).ok()?;
    let state: crate::local_proxy_service::ProxyServiceRuntimeState =
        serde_json::from_slice(&bytes).ok()?;
    (state.listening && state.port == crate::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT)
        .then_some(state)
}

fn build_persisted_countdown_entries(
    store: &HashMap<CacheLeaseKey, CountdownObservation>,
) -> HashMap<String, PersistedSessionCountdownEntry> {
    let mut latest_by_session: HashMap<String, PersistedSessionCountdownEntry> = HashMap::new();
    for (key, record) in store {
        let session = key.session_identity.trim();
        if session.is_empty() {
            continue;
        }
        let replace = latest_by_session
            .get(session)
            .is_none_or(|existing| existing.observation < record.observation);
        if replace {
            latest_by_session.insert(
                session.to_string(),
                PersistedSessionCountdownEntry {
                    observation: record.observation,
                    expiry: record.snapshot.expiry,
                    model: record.snapshot.model.clone(),
                    turn_id: record.snapshot.turn_id.clone(),
                    completed_at_ms: record.snapshot.completed_at_ms,
                },
            );
        }
    }
    if latest_by_session.len() > MAX_PERSISTED_SESSION_COUNTDOWNS {
        let mut ranked: Vec<(String, u64)> = latest_by_session
            .iter()
            .map(|(session, entry)| (session.clone(), entry.observation))
            .collect();
        ranked.sort_by(|left, right| right.1.cmp(&left.1));
        for (stale_session, _) in ranked.into_iter().skip(MAX_PERSISTED_SESSION_COUNTDOWNS) {
            latest_by_session.remove(&stale_session);
        }
    }
    latest_by_session
}

fn persist_countdown_entries_to(
    state_dir: &Path,
    sessions: HashMap<String, PersistedSessionCountdownEntry>,
    process_id: u32,
    updated_at_ms: u64,
) {
    let snapshot = PersistedSessionCountdownSnapshot {
        process_id,
        updated_at_ms,
        sessions,
    };
    if let Ok(bytes) = serde_json::to_vec(&snapshot) {
        let _ = crate::settings::atomic_write(
            &state_dir.join(SESSION_COUNTDOWN_SNAPSHOT_FILE),
            &bytes,
        );
    }
}

fn is_active_proxy_service_owner(state_dir: &Path) -> bool {
    read_verified_proxy_runtime_state(state_dir)
        .is_some_and(|runtime| runtime.process_id == std::process::id())
}

fn countdown_snapshot_payload() -> Option<(HashMap<String, PersistedSessionCountdownEntry>, u64)> {
    let store = countdowns().lock().ok()?;
    let sessions = build_persisted_countdown_entries(&store);
    let updated_at_ms = sessions
        .values()
        .map(|entry| entry.completed_at_ms)
        .max()
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
        });
    Some((sessions, updated_at_ms))
}

fn persist_countdown_snapshot_if_owner(state_dir: &Path, fallback_updated_at_ms: u64) -> bool {
    if !is_active_proxy_service_owner(state_dir) {
        return false;
    }
    let _write_guard = snapshot_write_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((sessions, latest_updated_at_ms)) = countdown_snapshot_payload() else {
        return false;
    };
    let updated_at_ms = latest_updated_at_ms.max(fallback_updated_at_ms);
    persist_countdown_entries_to(state_dir, sessions, std::process::id(), updated_at_ms);
    true
}

fn persist_default_countdown_snapshot(updated_at_ms: u64) {
    if skip_default_state_dir_for_unconfigured_test() {
        return;
    }
    let state_dir = crate::paths::default_app_state_dir();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let _ = handle.spawn_blocking(move || {
            let _ = persist_countdown_snapshot_if_owner(&state_dir, updated_at_ms);
        });
    } else {
        let _ = persist_countdown_snapshot_if_owner(&state_dir, updated_at_ms);
    }
}

fn read_session_expiry_from_snapshot(
    state_dir: &Path,
    session_identity: &str,
) -> Option<SessionCacheExpiry> {
    // 参照 local-proxy-service.json：仅在代理服务仍持锁监听且快照 PID 与当前服务 PID 一致时才采信。
    let runtime = read_verified_proxy_runtime_state(state_dir)?;
    let bytes = fs::read(state_dir.join(SESSION_COUNTDOWN_SNAPSHOT_FILE)).ok()?;
    let snapshot: PersistedSessionCountdownSnapshot = serde_json::from_slice(&bytes).ok()?;
    if snapshot.process_id != runtime.process_id {
        return None;
    }
    let entry = snapshot.sessions.get(session_identity)?;
    Some(SessionCacheExpiry {
        expiry: entry.expiry,
        model: entry.model.clone(),
        turn_id: entry.turn_id.clone(),
        completed_at_ms: entry.completed_at_ms,
    })
}

pub(crate) fn session_expiry(session_identity: &str) -> Option<SessionCacheExpiry> {
    let session_identity = session_identity.trim();
    if session_identity.is_empty() {
        return None;
    }
    let in_process = countdowns().lock().ok().and_then(|store| {
        // 用户要求缓存读写证据、请求配置、模型默认值依次兜底；只读最新请求的结果，未知新结果不能沿用旧模型的倒计时。
        store
            .iter()
            .filter(|(key, _)| key.session_identity == session_identity)
            .max_by_key(|(_, record)| record.observation)
            .map(|(_, record)| record.snapshot.clone())
    });
    if in_process.is_some() {
        return in_process;
    }
    if skip_default_state_dir_for_unconfigured_test() {
        return None;
    }
    // 独立 `--proxy-service` 架构下 Harness 与代理位于不同进程，进程内无记录时从状态目录快照兜底读取。
    read_session_expiry_from_snapshot(&crate::paths::default_app_state_dir(), session_identity)
}

pub(crate) fn lease_decision(
    relay: &RelayProfile,
    protocol: CacheProtocol,
    endpoint: &str,
    source_request: &Value,
    wire_request: &Value,
    request_context: &RequestContext,
) -> CacheLeaseDecision {
    let Some(key) = cache_lease_key(
        relay,
        protocol,
        endpoint,
        source_request,
        wire_request,
        request_context,
    ) else {
        return CacheLeaseDecision::identity_unavailable();
    };
    leases()
        .lock()
        .map(|mut store| store.decision(&key, Instant::now()))
        .unwrap_or(CacheLeaseDecision {
            state: CacheLeaseState::Missing,
            ttl: None,
            remaining_ms: None,
            identity_sha256: Some(cache_key_sha256(&key)),
        })
}

pub(crate) struct CacheResponseObserver {
    key: CacheLeaseKey,
    protocol: CacheProtocol,
    request_ttl_hint: Option<CacheTtl>,
    started_at: Instant,
    observation: u64,
    is_stream: bool,
    terminal_success: bool,
    terminal_failure: bool,
    evidence: UsageEvidence,
    countdown_key: CacheLeaseKey,
    countdown_request_ttl: Option<Option<u64>>,
    countdown_usage: Value,
    countdown_model: String,
    countdown_turn_id: Option<String>,
    pending: Vec<u8>,
    sse_scan_from: usize,
}

impl CacheResponseObserver {
    pub(crate) fn new(
        relay: &RelayProfile,
        protocol: CacheProtocol,
        endpoint: &str,
        source_request: &Value,
        wire_request: &Value,
        request_context: &RequestContext,
        is_stream: bool,
        started_at: Instant,
    ) -> Option<Self> {
        if crate::layered_compaction::is_any_compaction_request(source_request) {
            return None;
        }
        let key = cache_lease_key(
            relay,
            protocol,
            endpoint,
            source_request,
            wire_request,
            request_context,
        )?;
        let mut countdown_key = key.clone();
        // WebSocket 连接头可能仍属于主会话：原生请求内的会话 ID 优先，普通自定义缓存路由键不能覆盖真实 thread-id。
        let native_session = first_non_empty_string(
            source_request,
            &["/metadata/session_id", "/metadata/thread_id"],
        )
        .or_else(|| {
            source_request["prompt_cache_key"]
                .as_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                .map(ToOwned::to_owned)
        })
        .or_else(|| request_context.log_thread_id().map(ToOwned::to_owned));
        if let Some(id) = native_session {
            countdown_key.session_identity = id;
        }
        let countdown_model = source_request["model"]
            .as_str()
            .unwrap_or(&key.model)
            .to_owned();
        let countdown_turn_id = source_request
            .pointer("/client_metadata/x-codex-turn-metadata")
            .and_then(Value::as_str)
            .and_then(|value| serde_json::from_str::<Value>(value).ok())
            .and_then(|value| value["turn_id"].as_str().map(ToOwned::to_owned))
            .or_else(|| first_non_empty_string(source_request, &["/metadata/turn_id"]))
            .or_else(|| request_context.turn_id());
        Some(Self {
            key,
            countdown_key,
            countdown_request_ttl: request_ttl(wire_request),
            countdown_usage: Value::Null,
            countdown_model,
            countdown_turn_id,
            protocol,
            request_ttl_hint: request_cache_ttl_hint(wire_request),
            started_at,
            observation: NEXT_OBSERVATION.fetch_add(1, Ordering::Relaxed),
            is_stream,
            terminal_success: false,
            terminal_failure: false,
            evidence: UsageEvidence::default(),
            pending: Vec::new(),
            sse_scan_from: 0,
        })
    }

    pub(crate) fn observe_bytes(&mut self, bytes: &[u8]) {
        if self.terminal_failure {
            return;
        }
        if self.pending.len().saturating_add(bytes.len()) > MAX_PENDING_RESPONSE_BYTES {
            // 只放弃缓存租约推断，不影响调用方继续转发响应；也不能把截断内容当成完整证据。
            self.terminal_failure = true;
            self.pending = Vec::new();
            self.sse_scan_from = 0;
            return;
        }
        if self.is_stream {
            self.pending.extend_from_slice(bytes);
            self.consume_sse_blocks(false);
        } else {
            self.pending.extend_from_slice(bytes);
        }
    }

    pub(crate) fn observe_json_event(&mut self, payload: &Value) {
        observe_usage_candidates(&mut self.evidence, payload);
        self.observe_countdown_usage(payload);
        let event_type = payload.get("type").and_then(Value::as_str);
        self.terminal_failure |= response_has_upstream_error(payload);
        self.terminal_success |= matches!(
            event_type,
            Some("response.completed" | "response.incomplete" | "message_stop")
        ) || payload
            .pointer("/response/status")
            .and_then(Value::as_str)
            .is_some_and(|status| matches!(status, "completed" | "incomplete"));
    }

    pub(crate) fn finish(mut self) {
        if self.is_stream {
            self.consume_sse_blocks(true);
        } else if let Ok(payload) = serde_json::from_slice::<Value>(&self.pending) {
            observe_usage_candidates(&mut self.evidence, &payload);
            self.observe_countdown_usage(&payload);
            self.terminal_success = non_stream_response_succeeded(&payload);
        }
        if !self.terminal_success || self.terminal_failure {
            return;
        }
        let mut countdown_updated_at_ms = None;
        if let Ok(mut store) = countdowns().lock()
            && store
                .get(&self.countdown_key)
                .is_none_or(|old| old.observation <= self.observation)
        {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let started_at = now.saturating_sub(self.started_at.elapsed().as_millis() as u64);
            let expiry = infer_cache_expiry_with_hint(
                self.protocol.as_str(),
                &self.key.model,
                self.countdown_request_ttl,
                &self.countdown_usage,
                started_at,
                store
                    .get(&self.countdown_key)
                    .and_then(|old| old.snapshot.expiry),
            );
            store.insert(
                self.countdown_key.clone(),
                CountdownObservation {
                    observation: self.observation,
                    snapshot: SessionCacheExpiry {
                        expiry,
                        model: self.countdown_model,
                        turn_id: self.countdown_turn_id,
                        completed_at_ms: now,
                    },
                },
            );
            if store.len() > MAX_CACHE_LEASES
                && let Some(oldest) = store
                    .iter()
                    .min_by_key(|(_, value)| value.observation)
                    .map(|(key, _)| key.clone())
            {
                store.remove(&oldest);
            }
            countdown_updated_at_ms = Some(now);
        }
        if let Some(updated_at_ms) = countdown_updated_at_ms {
            persist_default_countdown_snapshot(updated_at_ms);
        }
        let observed_ttl = leases().lock().ok().and_then(|mut store| {
            store.observe(
                self.key.clone(),
                self.protocol,
                self.request_ttl_hint,
                self.evidence,
                self.started_at,
                self.observation,
            )
        });
        if let Some(ttl) = observed_ttl {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "protocol_proxy.compaction_cache_lease_observed",
                serde_json::json!({
                    "identitySha256": cache_key_sha256(&self.key),
                    "protocol": self.protocol.as_str(),
                    "ttl": ttl.label(),
                    "cacheReadTokens": self.evidence.cached_tokens,
                    "cacheCreationTokens": self.evidence.cache_creation_tokens,
                    "cacheCreation5mTokens": self.evidence.cache_creation_5m_tokens,
                    "cacheCreation1hTokens": self.evidence.cache_creation_1h_tokens,
                }),
            );
        }
    }

    fn observe_countdown_usage(&mut self, payload: &Value) {
        for usage in [
            payload.get("usage"),
            payload.pointer("/response/usage"),
            payload.pointer("/message/usage"),
            payload.pointer("/delta/usage"),
        ]
        .into_iter()
        .flatten()
        {
            merge_cache_usage(&mut self.countdown_usage, usage);
        }
        // Gemini 响应使用顶层 `usageMetadata`（`promptTokenCount` / `cachedContentTokenCount`），
        // 同步映射到通用用量键以便 `cache_expiry` 正确推导倒计时。
        for usage_meta in [
            payload.get("usageMetadata"),
            payload.pointer("/response/usageMetadata"),
        ]
        .into_iter()
        .flatten()
        {
            merge_cache_usage(&mut self.countdown_usage, usage_meta);
            let mut normalized = Map::new();
            if let Some(prompt_tokens) = usage_meta.get("promptTokenCount").and_then(Value::as_u64)
            {
                normalized.insert("input_tokens".to_string(), Value::from(prompt_tokens));
            }
            if let Some(cached_tokens) = usage_meta
                .get("cachedContentTokenCount")
                .and_then(Value::as_u64)
            {
                normalized.insert(
                    "cached_input_tokens".to_string(),
                    Value::from(cached_tokens),
                );
            }
            if !normalized.is_empty() {
                merge_cache_usage(&mut self.countdown_usage, &Value::Object(normalized));
            }
        }
    }

    fn consume_sse_blocks(&mut self, finish: bool) {
        // 批量借用完整事件，最后只搬移一次未完成的尾部，避免逐事件复制和搬移。
        let mut pending = std::mem::take(&mut self.pending);
        let mut consumed = 0;
        let mut scan_from = self.sse_scan_from;
        while let Some((end, separator_len)) = sse_block_end(&pending[scan_from..]) {
            let end = scan_from + end;
            self.observe_sse_block(&pending[consumed..end]);
            consumed = end + separator_len;
            scan_from = consumed;
        }
        if finish {
            if consumed < pending.len() {
                self.observe_sse_block(&pending[consumed..]);
            }
            pending.clear();
        } else if consumed > 0 {
            pending.drain(..consumed);
        }
        // 最长分隔符为 CRLF CRLF；只重扫末尾三个字节以覆盖跨网络分片的分隔符。
        self.sse_scan_from = pending.len().saturating_sub(3);
        self.pending = pending;
    }

    fn observe_sse_block(&mut self, block: &[u8]) {
        let text = String::from_utf8_lossy(block);
        if text.lines().any(|line| {
            line.strip_prefix("event:")
                .is_some_and(|event| matches!(event.trim(), "error" | "response.failed"))
        }) {
            self.terminal_failure = true;
            return;
        }
        let mut data_lines = text
            .lines()
            .filter_map(|line| line.trim_end_matches('\r').strip_prefix("data:"))
            .map(str::trim_start);
        let Some(first) = data_lines.next() else {
            return;
        };
        let data = if let Some(second) = data_lines.next() {
            let mut data = String::with_capacity(first.len() + second.len() + 1);
            data.push_str(first);
            data.push('\n');
            data.push_str(second);
            for line in data_lines {
                data.push('\n');
                data.push_str(line);
            }
            std::borrow::Cow::Owned(data)
        } else {
            std::borrow::Cow::Borrowed(first)
        };
        if data.is_empty() {
            return;
        }
        if data == "[DONE]" {
            self.terminal_success = true;
            return;
        }
        if let Ok(payload) = serde_json::from_str::<Value>(&data) {
            self.observe_json_event(&payload);
            if payload
                .get("choices")
                .and_then(Value::as_array)
                .is_some_and(|choices| {
                    choices.iter().any(|choice| {
                        choice
                            .get("finish_reason")
                            .is_some_and(|reason| !reason.is_null())
                    })
                })
                || payload
                    .get("candidates")
                    .and_then(Value::as_array)
                    .is_some_and(|candidates| {
                        candidates.iter().any(|candidate| {
                            candidate
                                .get("finishReason")
                                .and_then(Value::as_str)
                                .is_some_and(|reason| !reason.trim().is_empty())
                        })
                    })
            {
                self.terminal_success = true;
            }
        }
    }
}

fn cache_lease_key(
    relay: &RelayProfile,
    protocol: CacheProtocol,
    endpoint: &str,
    source_request: &Value,
    wire_request: &Value,
    request_context: &RequestContext,
) -> Option<CacheLeaseKey> {
    let session_identity = first_non_empty_string(
        source_request,
        &[
            "/prompt_cache_key",
            "/metadata/prompt_cache_key",
            "/metadata/session_id",
            "/metadata/thread_id",
        ],
    )
    .or_else(|| request_context.thread_id().map(ToString::to_string))?;
    let model = source_request
        .get("model")
        .or_else(|| wire_request.get("model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    // 仅取窗口/会话级稳定标识，移除逐轮变化的 turn_id 回退，确保下一轮压缩查询能命中上一轮租约。
    let window_identity = first_non_empty_string(
        source_request,
        &[
            "/client_metadata/x-codex-window-id",
            "/client_metadata/window_id",
            "/metadata/window_id",
        ],
    )
    .or_else(|| request_context.cache_window_identity())
    .unwrap_or_default();
    Some(CacheLeaseKey {
        relay_id: relay.id.trim().to_string(),
        endpoint: normalize_cache_endpoint(endpoint),
        credential_sha256: sha256_hex(relay.api_key.trim().as_bytes()),
        protocol: protocol.as_str().to_string(),
        model,
        session_identity,
        window_identity,
        // 写入侧与查询侧统一按入站源请求规范化前缀计算，避免跨协议 wire_request 形态不同导致租约恒 miss。
        prefix_sha256: prefix_sha256(source_request),
    })
}

/// 规范化缓存租约端点：剥离查询串/锚点（如 `?alt=sse`、`?beta=true`）、尾部斜杠，
/// 并将 Gemini 流式后缀 `:streamGenerateContent` 归一为 `:generateContent`。
fn normalize_cache_endpoint(endpoint: &str) -> String {
    let stripped = endpoint
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/');
    const STREAM_SUFFIX: &str = ":streamGenerateContent";
    if stripped.len() >= STREAM_SUFFIX.len()
        && stripped[stripped.len() - STREAM_SUFFIX.len()..].eq_ignore_ascii_case(STREAM_SUFFIX)
    {
        format!(
            "{}:generateContent",
            &stripped[..stripped.len() - STREAM_SUFFIX.len()]
        )
    } else {
        stripped.to_string()
    }
}

fn first_non_empty_string(value: &Value, pointers: &[&str]) -> Option<String> {
    pointers.iter().find_map(|pointer| {
        value
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToString::to_string)
    })
}

fn prefix_sha256(request: &Value) -> String {
    const CACHE_SENSITIVE_FIELDS: [&str; 13] = [
        "instructions",
        "system",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "thinking",
        "reasoning",
        "output_config",
        "text",
        "temperature",
        "prompt_cache_retention",
        "prompt_cache_options",
        "service_tier",
    ];
    let mut prefix = Map::new();
    for field in CACHE_SENSITIVE_FIELDS {
        if let Some(value) = request.get(field) {
            prefix.insert(field.to_string(), value.clone());
        }
    }
    for field in ["messages", "input"] {
        let Some(items) = request.get(field).and_then(Value::as_array) else {
            continue;
        };
        let leading = items
            .iter()
            .take_while(|item| {
                matches!(
                    item.get("role").and_then(Value::as_str),
                    Some("system" | "developer")
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        if !leading.is_empty() {
            prefix.insert(format!("leading_{field}"), Value::Array(leading));
        }
    }
    sha256_hex(&serde_json::to_vec(&Value::Object(prefix)).unwrap_or_default())
}

fn request_cache_ttl_hint(request: &Value) -> Option<CacheTtl> {
    let mut saw_cache_control = false;
    let mut saw_one_hour = false;
    let mut saw_five_minutes = false;
    visit_cache_controls(
        request,
        &mut saw_cache_control,
        &mut saw_one_hour,
        &mut saw_five_minutes,
    );
    if saw_five_minutes || (saw_cache_control && !saw_one_hour) {
        Some(CacheTtl::FiveMinutes)
    } else if saw_one_hour {
        Some(CacheTtl::OneHour)
    } else {
        None
    }
}

fn visit_cache_controls(
    value: &Value,
    saw_cache_control: &mut bool,
    saw_one_hour: &mut bool,
    saw_five_minutes: &mut bool,
) {
    match value {
        Value::Array(items) => {
            for item in items {
                visit_cache_controls(item, saw_cache_control, saw_one_hour, saw_five_minutes);
            }
        }
        Value::Object(object) => {
            if let Some(cache_control) = object.get("cache_control").and_then(Value::as_object) {
                *saw_cache_control = true;
                match cache_control
                    .get("ttl")
                    .and_then(Value::as_str)
                    .map(str::trim)
                {
                    Some("1h") => *saw_one_hour = true,
                    _ => *saw_five_minutes = true,
                }
            }
            for child in object.values() {
                visit_cache_controls(child, saw_cache_control, saw_one_hour, saw_five_minutes);
            }
        }
        _ => {}
    }
}

fn observe_usage_candidates(evidence: &mut UsageEvidence, payload: &Value) {
    for usage in [
        payload.get("usage"),
        payload.pointer("/response/usage"),
        payload.pointer("/message/usage"),
        payload.pointer("/delta/usage"),
        payload.get("usageMetadata"),
        payload.pointer("/response/usageMetadata"),
    ]
    .into_iter()
    .flatten()
    {
        evidence.merge_usage(usage);
    }
}

fn non_stream_response_succeeded(payload: &Value) -> bool {
    !response_has_upstream_error(payload)
}

fn response_has_upstream_error(payload: &Value) -> bool {
    matches!(
        payload.get("type").and_then(Value::as_str),
        Some("error" | "response.failed")
    ) || ["/error", "/response/error", "/message/error"]
        .into_iter()
        .any(|pointer| {
            payload
                .pointer(pointer)
                .is_some_and(|error| !error.is_null())
        })
        || [
            payload.get("status"),
            payload.pointer("/response/status"),
            payload.pointer("/message/status"),
        ]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|status| status == "failed")
}

fn sse_block_end(bytes: &[u8]) -> Option<(usize, usize)> {
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b'\n' {
            continue;
        }
        if index >= 1 && bytes[index - 1] == b'\n' {
            return Some((index - 1, 2));
        }
        if index >= 3 && &bytes[index - 3..=index] == b"\r\n\r\n" {
            return Some((index - 3, 4));
        }
    }
    None
}

fn cache_key_sha256(key: &CacheLeaseKey) -> String {
    sha256_hex(
        format!(
            "{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}",
            key.relay_id,
            key.endpoint,
            key.credential_sha256,
            key.protocol,
            key.model,
            key.session_identity,
            key.window_identity,
            key.prefix_sha256
        )
        .as_bytes(),
    )
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests;
