use super::*;
use axum::http::Method;

const TICKET_LIFETIME_MS: u64 = 10 * 60 * 1000;
const JOURNAL_SIZE: usize = 1024;
const JOURNAL_MAX_BYTES: usize = 16 * 1024 * 1024;

struct Ticket {
    device_id: String,
    expires_at: u64,
    media_only: bool,
}

struct JournalEntry {
    sequence: u64,
    payload: Arc<Value>,
    approx_bytes: usize,
}

struct Journal {
    sequence: u64,
    total_bytes: usize,
    entries: VecDeque<JournalEntry>,
    max_entries: usize,
    max_bytes: usize,
}

/// 以显式栈遍历估算 `serde_json::Value` 的近似内存字节占用，
/// 不通过 `serde_json::to_vec` / `to_string` 分配临时序列化缓冲，避免大事件估算放大内存峰值。
fn estimate_json_bytes(value: &Value) -> usize {
    let mut total = 0usize;
    let mut stack = vec![value];
    while let Some(current) = stack.pop() {
        total = total.saturating_add(std::mem::size_of::<Value>());
        match current {
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
            Value::String(text) => {
                total = total.saturating_add(text.len());
            }
            Value::Array(items) => {
                stack.extend(items.iter());
            }
            Value::Object(map) => {
                for (key, item) in map {
                    // 计入键字符串头、键字节长度及映射表节点近似开销。
                    total = total
                        .saturating_add(std::mem::size_of::<String>())
                        .saturating_add(key.len())
                        .saturating_add(16);
                    stack.push(item);
                }
            }
        }
    }
    total
}

impl Journal {
    fn new() -> Self {
        Self::with_limits(JOURNAL_SIZE, JOURNAL_MAX_BYTES)
    }

    fn with_limits(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            sequence: 0,
            total_bytes: 0,
            entries: VecDeque::new(),
            max_entries: max_entries.max(1),
            max_bytes,
        }
    }

    fn push(&mut self, epoch: &str, mut event: Value) -> Arc<Value> {
        self.sequence += 1;
        event["channelEpoch"] = json!(epoch);
        event["channelSequence"] = json!(self.sequence);
        let approx_bytes = estimate_json_bytes(&event);
        let payload = Arc::new(event);
        self.total_bytes = self.total_bytes.saturating_add(approx_bytes);
        self.entries.push_back(JournalEntry {
            sequence: self.sequence,
            payload: Arc::clone(&payload),
            approx_bytes,
        });
        // 同时按条数上限与字节预算淘汰最旧条目，同时保护至少保留最新 1 条，
        // 避免单条超预算大事件被写入后立即清空。
        while self.entries.len() > 1
            && (self.entries.len() > self.max_entries || self.total_bytes > self.max_bytes)
        {
            self.pop_oldest();
        }
        payload
    }

    fn pop_oldest(&mut self) -> Option<JournalEntry> {
        let evicted = self.entries.pop_front()?;
        self.total_bytes = self.total_bytes.saturating_sub(evicted.approx_bytes);
        Some(evicted)
    }

    fn replay_snapshot(
        &self,
        epoch_matches: bool,
        after: Option<u64>,
    ) -> (u64, bool, Vec<Arc<Value>>) {
        let reset = !epoch_matches
            || after.is_none_or(|after| {
                after > self.sequence
                    || self
                        .entries
                        .front()
                        .is_some_and(|entry| after.saturating_add(1) < entry.sequence)
            });
        let entries = if reset {
            Vec::new()
        } else {
            let after = after.unwrap();
            self.entries
                .iter()
                .filter(|entry| entry.sequence > after)
                .map(|entry| Arc::clone(&entry.payload))
                .collect()
        };
        (self.sequence, reset, entries)
    }
}

#[derive(Default)]
struct Configuration {
    revision: u64,
    secondary_enabled: bool,
}

pub(super) struct Channels {
    pub secondary: Arc<RwLock<Option<String>>>,
    pub primary: RwLock<Option<String>>,
    pub(super) epoch: String,
    journal: std::sync::Mutex<Journal>,
    tickets: std::sync::Mutex<HashMap<String, Ticket>>,
    configuration: RwLock<Configuration>,
}

impl Channels {
    pub fn new() -> Self {
        Self {
            secondary: Arc::new(RwLock::new(None)),
            primary: RwLock::new(None),
            epoch: uuid::Uuid::new_v4().to_string(),
            journal: std::sync::Mutex::new(Journal::new()),
            tickets: std::sync::Mutex::new(HashMap::new()),
            configuration: RwLock::new(Configuration::default()),
        }
    }

    fn configuration(&self) -> (u64, bool) {
        let configuration = self.configuration.read().unwrap_or_else(|e| e.into_inner());
        (configuration.revision, configuration.secondary_enabled)
    }

    pub fn origins(&self) -> Vec<String> {
        self.secondary
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect()
    }

    pub fn device_id(&self, headers: &HeaderMap) -> Option<String> {
        let token = bearer(headers)?;
        if token.len() != 64 {
            return None;
        }
        self.tickets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&elves_core::sha256_hex(token))
            .filter(|ticket| {
                ticket.expires_at > elves_core::now_ms()
                    && ticket.media_only == media_authorization(headers)
            })
            .map(|ticket| ticket.device_id.clone())
    }

    fn issue(&self, device: &Device, media_only: bool) -> (String, u64) {
        let token = random_token();
        let expires_at = (elves_core::now_ms() + TICKET_LIFETIME_MS).min(device.expires_at_ms);
        let mut tickets = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        tickets.retain(|_, ticket| ticket.expires_at > elves_core::now_ms());
        // Bound renewals even when a compromised authorized client polls discovery.
        if tickets.len() >= MAX_DEVICES * 16 {
            if let Some(oldest) = tickets
                .iter()
                .min_by_key(|(_, ticket)| ticket.expires_at)
                .map(|(key, _)| key.clone())
            {
                tickets.remove(&oldest);
            }
        }
        tickets.insert(
            elves_core::sha256_hex(&token),
            Ticket {
                device_id: device.id.clone(),
                expires_at,
                media_only,
            },
        );
        (token, expires_at)
    }
}

pub(super) fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            v.strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("Media "))
        })
        .or_else(|| {
            headers
                .get("sec-websocket-protocol")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| {
                    v.split(',')
                        .map(str::trim)
                        .find_map(|v| v.strip_prefix("codex-channel."))
                })
        })
}

pub(super) fn media_authorization(headers: &HeaderMap) -> bool {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("Media "))
}

// 工作区只读 POST 端点单表：与 lib.rs HTTP/WS 路由及前端 assets/harness/channels.js::WORKSPACE_READ_ENDPOINTS 保持 1:1 同步。
pub(super) const WORKSPACE_READ_PATHS: &[&str] = &[
    "/api/workspace/context",
    "/api/workspace/changes",
    "/api/workspace/change",
    "/api/workspace/files",
    "/api/workspace/file",
    "/api/workspace/preview",
    "/api/workspace/file-capabilities",
    "/api/workspace/paths-exist",
    "/api/workspace/mention-search",
];

pub(super) fn read_path(method: &Method, path: &str) -> bool {
    if media_path(method, path) {
        return true;
    }
    match method {
        &Method::GET => {
            matches!(
                path,
                "/api/channels"
                    | "/api/session"
                    | "/api/settings/shared"
                    | "/api/settings/conversation-naming"
                    | "/api/settings/prompt-optimization"
                    | "/api/events"
                    | "/api/events/ws"
                    | "/api/channel-events"
            ) || path.starts_with("/api/receipts/")
        }
        &Method::POST => {
            path.starts_with("/api/read/")
                || WORKSPACE_READ_PATHS.contains(&path)
                || path == "/api/settings/environments"
        }
        _ => false,
    }
}

pub(super) fn request_path(method: &Method, path: &str) -> bool {
    read_path(method, path)
        || method == Method::POST
            && (matches!(
                path,
                "/api/logout"
                    | "/api/diagnostics"
                    | "/api/diagnostics/send-timing"
                    | "/api/settings/instructions"
                    // 实例设置包含写操作，只能走提交通道，不能按只读请求自动重试。
                    | "/api/settings/instance"
                    // 跨实例统一 MCP / Skills 同样包含开关与配置写入，放行双通道但保持在提交通道而非可自动重试的 read_path。
                    | "/api/settings/mcp"
                    | "/api/settings/skills"
                    | "/api/settings/shared"
            ) || path.strip_prefix("/api/action/").is_some_and(|action| {
                !action.is_empty()
                    && action.len() <= 64
                    && action.bytes().all(|byte| byte.is_ascii_alphabetic())
            }))
}

pub(super) fn media_path(method: &Method, path: &str) -> bool {
    if !matches!(*method, Method::GET | Method::HEAD) {
        return false;
    }
    if let Some(tail) = path.strip_prefix("/api/input-files/") {
        let parts: Vec<_> = tail.split('/').collect();
        let valid_batch = parts
            .first()
            .is_some_and(|id| elves_core::is_canonical_uuid(id));
        let valid_index = parts
            .get(1)
            .and_then(|s| s.parse::<usize>().ok())
            .is_some_and(|index| index < 16 && parts[1] == index.to_string());
        let valid_kind = matches!(
            parts.get(2..),
            Some(["image"] | ["image", "thumbnail"] | ["video"] | ["video", "poster"])
        );
        return valid_batch && valid_index && valid_kind;
    }
    let (id, video) = if let Some(path) = path.strip_prefix("/api/images/") {
        (path.strip_suffix("/thumbnail").unwrap_or(path), false)
    } else if let Some(path) = path.strip_prefix("/api/videos/") {
        (path.strip_suffix("/poster").unwrap_or(path), true)
    } else {
        return false;
    };
    if video {
        id.len() == 64
            && id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    } else {
        (20..=128).contains(&id.len())
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    }
}

pub(super) fn media_token(uri: &Uri) -> Option<String> {
    let mut url = reqwest::Url::parse("http://localhost").ok()?;
    url.set_query(uri.query());
    let tokens = url
        .query_pairs()
        .filter(|(key, _)| key == "channel_token")
        .map(|(_, value)| value.into_owned())
        .collect::<Vec<_>>();
    (tokens.len() == 1
        && tokens[0].len() == 64
        && tokens[0].bytes().all(|byte| byte.is_ascii_hexdigit()))
    .then(|| tokens[0].clone())
}

impl HarnessController {
    pub(super) fn configure_secondary_channel(&self, enabled: bool) {
        let revision = {
            let mut configuration = self
                .tunnel
                .channels()
                .configuration
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if configuration.secondary_enabled == enabled {
                return;
            }
            configuration.secondary_enabled = enabled;
            configuration.revision += 1;
            configuration.revision
        };
        self.publish_event(json!({
            "method":"remote/channelsChanged",
            "params":{"revision":revision,"secondaryEnabled":enabled}
        }));
    }

    pub(super) fn publish_event(&self, event: Value) {
        self.engines.conversation_naming().observe(&event);
        self.tunnel.send_timing_tracker().observe(&event);
        let _payload = {
            let mut journal = self
                .tunnel
                .channels()
                .journal
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let payload = journal.push(&self.tunnel.channels().epoch, event);
            // Send under the same lock so all subscribers see one canonical order.
            // 无活跃订阅者时跳过投递；有订阅者时共享 Arc<Value> 零深拷贝广播。
            self.tunnel.broadcast_event(&payload);
            payload
        };
        // 阶段 3.1 返工（S1）：将 Debug 飞行记录器移出 journal 锁作用域，避免高并发广播被持锁阻塞。
        #[cfg(feature = "debug-edition")]
        {
            let wsl_distro = crate::debug_flight_recorder::extract_event_thread_id(&_payload)
                .and_then(|tid| self.thread_wsl_distribution(Some(tid)));
            crate::debug_flight_recorder::record_published_event(
                &self.state_dir,
                &_payload,
                wsl_distro.as_deref(),
            );
        }
    }
}

pub(super) async fn discover(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    let (token, expires_at) = state.controller.tunnel.channels().issue(&device, false);
    let (media_token, _) = state.controller.tunnel.channels().issue(&device, true);
    let (revision, remote_secondary_enabled) = state.controller.tunnel.channels().configuration();
    // Elves 的 SharedWorker 同样只能使用本机 Harness，不能被网页/Android 的公网链路配置切走。
    let secondary_enabled = remote_secondary_enabled && !state.desktop;
    let origins = if state.desktop {
        Vec::new()
    } else {
        state
            .controller
            .public_origin()
            .into_iter()
            .chain(if secondary_enabled {
                state.controller.tunnel.channels().origins()
            } else {
                Vec::new()
            })
            .collect::<Vec<_>>()
    };
    state
        .authorization(device.clone(), None)
        .check()
        .await
        .map_err(authorization_error)?;
    Ok(Json(
        json!({"ok":true,"schemaVersion":1,"deviceId":device.id,"serverId":state.controller.tunnel.channels().epoch,
        "primaryProvider":state.controller.tunnel.primary().provider(),"primaryOrigin":if state.desktop {None} else {state.controller.public_origin()},
        "origins":origins,"token":token,"mediaToken":media_token,"expiresAtMs":expires_at,"sendActions":["send","create","setGoal"],"requestRoutingVersion":2,
        "revision":revision,"secondaryEnabled":secondary_enabled}),
    ))
}

pub(super) fn replay(controller: &HarnessController, uri: &Uri) -> Value {
    let mut url = reqwest::Url::parse("http://localhost").expect("static URL");
    url.set_query(uri.query());
    let query: HashMap<_, _> = url.query_pairs().into_owned().collect();
    let epoch = query.get("epoch").map(String::as_str).unwrap_or("");
    let after = query.get("after").and_then(|v| v.parse::<u64>().ok());
    let (latest, reset, shared_entries) = {
        let journal = controller
            .tunnel
            .channels()
            .journal
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        journal.replay_snapshot(epoch == controller.tunnel.channels().epoch, after)
    };
    // 锁外再解包 `Arc<Value>` 构造返回 JSON，避免回放大事件时长时间持有 journal 互斥锁。
    let entries: Vec<Value> = shared_entries
        .into_iter()
        .map(Arc::unwrap_or_clone)
        .collect();
    // 声明支持客户端轻量应用层 ping/pong 探活（pingSupported），便于手机端切网或半开静默时快速验活且不误杀旧服务端。
    json!({"method":"remote/streamReady","channelEpoch":controller.tunnel.channels().epoch,
        "cursor":if reset { latest } else { after.unwrap() },"reset":reset,
        "events":entries,"latest":latest,"pingSupported":true})
}

pub(super) async fn catch_up(
    State(state): State<WebState>,
    headers: HeaderMap,
    uri: Uri,
) -> Result<Json<Value>, ApiError> {
    let device = authorized(&state, &headers).await?;
    let value = state
        .controller
        .replay_for_device(&device.id, replay(&state.controller, &uri))
        .await;
    state
        .authorization(device, None)
        .check()
        .await
        .map_err(authorization_error)?;
    Ok(Json(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimate_json_bytes_covers_primitives_containers_and_deep_nesting() {
        let value_size = std::mem::size_of::<Value>();
        assert_eq!(estimate_json_bytes(&Value::Null), value_size);
        assert_eq!(estimate_json_bytes(&json!(true)), value_size);
        assert_eq!(estimate_json_bytes(&json!(42)), value_size);
        assert_eq!(estimate_json_bytes(&json!("")), value_size);

        let ascii = "hello-elves";
        let utf8 = "你好世界";
        assert_eq!(estimate_json_bytes(&json!(ascii)), value_size + ascii.len());
        assert_eq!(estimate_json_bytes(&json!(utf8)), value_size + utf8.len());

        let small_obj = json!({"k": "a"});
        let larger_obj = json!({"k": "a".repeat(1025)});
        assert_eq!(
            estimate_json_bytes(&larger_obj) - estimate_json_bytes(&small_obj),
            1024
        );

        assert_eq!(estimate_json_bytes(&json!([])), value_size);
        assert_eq!(estimate_json_bytes(&json!({})), value_size);

        // 验证深度嵌套不会触发栈溢出，且体积按层数累加。
        let mut nested = json!("leaf");
        for _ in 0..1024 {
            nested = json!([nested]);
        }
        assert_eq!(
            estimate_json_bytes(&nested),
            value_size * 1025 + "leaf".len()
        );
    }

    #[test]
    fn journal_evicts_oldest_entries_when_byte_budget_exceeded() {
        let epoch = "epoch-budget";
        let sample_payload = json!({
            "method": "test/chunk",
            "params": { "text": "x".repeat(512) }
        });
        let mut probe = Journal::with_limits(JOURNAL_SIZE, usize::MAX);
        probe.push(epoch, sample_payload.clone());
        let single_bytes = probe.total_bytes;

        // 预算刚好容纳 3 条，不足 4 条。
        let budget = single_bytes * 3 + 16;
        let mut journal = Journal::with_limits(JOURNAL_SIZE, budget);
        let mut pushed = Vec::new();
        for index in 0..6 {
            let arc = journal.push(
                epoch,
                json!({
                    "method": "test/chunk",
                    "params": { "index": index, "text": "x".repeat(512) }
                }),
            );
            pushed.push(arc);
        }

        assert_eq!(journal.sequence, 6);
        assert!(journal.entries.len() <= 3);
        assert!(journal.total_bytes <= budget);

        let expected_total: usize = journal.entries.iter().map(|entry| entry.approx_bytes).sum();
        assert_eq!(journal.total_bytes, expected_total);

        // 剩余条目序列号严格连续单调并抵达最新序列号。
        let sequences: Vec<u64> = journal.entries.iter().map(|entry| entry.sequence).collect();
        let first_seq = *sequences.first().unwrap();
        let expected_sequences: Vec<u64> = (first_seq..=6).collect();
        assert_eq!(sequences, expected_sequences);

        // 已淘汰游标返回 reset = true；有效游标零深拷贝返回共享 Arc。
        let (latest, reset_expired, expired_entries) = journal.replay_snapshot(true, Some(1));
        assert_eq!(latest, 6);
        assert!(reset_expired);
        assert!(expired_entries.is_empty());

        let (latest, reset_ok, replayed) = journal.replay_snapshot(true, Some(first_seq - 1));
        assert_eq!(latest, 6);
        assert!(!reset_ok);
        assert_eq!(replayed.len(), journal.entries.len());
        for (replayed_arc, stored) in replayed.iter().zip(journal.entries.iter()) {
            assert!(Arc::ptr_eq(replayed_arc, &stored.payload));
        }
    }

    #[test]
    fn journal_retains_latest_oversized_entry_and_evicts_once_superseded() {
        let epoch = "epoch-oversized";
        let mut probe = Journal::with_limits(JOURNAL_SIZE, usize::MAX);
        probe.push(epoch, json!({"method": "test/small", "params": {"n": 1}}));
        let budget = probe.total_bytes * 3;
        let mut journal = Journal::with_limits(JOURNAL_SIZE, budget);

        journal.push(epoch, json!({"method": "test/small", "params": {"n": 1}}));
        journal.push(epoch, json!({"method": "test/small", "params": {"n": 2}}));
        assert_eq!(journal.entries.len(), 2);

        let oversized = journal.push(
            epoch,
            json!({"method": "test/huge", "params": {"diff": "d".repeat(budget + 4096)}}),
        );
        // 超预算单条事件淘汰全部旧条目，但保护性保留最新 1 条。
        assert_eq!(journal.sequence, 3);
        assert_eq!(journal.entries.len(), 1);
        assert_eq!(journal.entries[0].sequence, 3);
        assert!(Arc::ptr_eq(&journal.entries[0].payload, &oversized));
        assert!(journal.total_bytes > budget);
        assert_eq!(journal.total_bytes, journal.entries[0].approx_bytes);

        // 紧邻前一游标仍可无重置回放该条超大事件，更早游标则触发 reset。
        let (latest, reset_prev, replayed) = journal.replay_snapshot(true, Some(2));
        assert_eq!(latest, 3);
        assert!(!reset_prev);
        assert_eq!(replayed.len(), 1);
        assert!(Arc::ptr_eq(&replayed[0], &oversized));

        let (_, reset_old, old_entries) = journal.replay_snapshot(true, Some(1));
        assert!(reset_old);
        assert!(old_entries.is_empty());

        // 后续来一条预算内小事件时，先前超大条目应立即被淘汰并释放字节占用。
        let small_next = journal.push(epoch, json!({"method": "test/small", "params": {"n": 4}}));
        assert_eq!(journal.sequence, 4);
        assert_eq!(journal.entries.len(), 1);
        assert_eq!(journal.entries[0].sequence, 4);
        assert!(Arc::ptr_eq(&journal.entries[0].payload, &small_next));
        assert_eq!(journal.total_bytes, journal.entries[0].approx_bytes);
        assert!(journal.total_bytes <= budget);
    }

    #[test]
    fn journal_enforces_count_limit_and_exact_zero_accounting() {
        let epoch = "epoch-count";
        let mut journal = Journal::with_limits(3, JOURNAL_MAX_BYTES);

        for number in 1..=6u64 {
            let pushed = journal.push(
                epoch,
                json!({"method": "test/item", "params": {"n": number, "pad": "p".repeat(number as usize * 10)}}),
            );
            assert_eq!(pushed["channelSequence"], number);
            assert_eq!(pushed["channelEpoch"], epoch);
        }

        assert_eq!(journal.sequence, 6);
        assert_eq!(journal.entries.len(), 3);
        let sequences: Vec<u64> = journal.entries.iter().map(|entry| entry.sequence).collect();
        assert_eq!(sequences, vec![4, 5, 6]);
        let expected_total: usize = journal.entries.iter().map(|entry| entry.approx_bytes).sum();
        assert_eq!(journal.total_bytes, expected_total);

        // 逐条弹出后 total_bytes 精准归零，且 sequence 不回退。
        while let Some(evicted) = journal.pop_oldest() {
            let remaining: usize = journal.entries.iter().map(|entry| entry.approx_bytes).sum();
            assert_eq!(journal.total_bytes, remaining);
            assert!(evicted.approx_bytes > 0);
        }
        assert!(journal.entries.is_empty());
        assert_eq!(journal.total_bytes, 0);
        assert_eq!(journal.sequence, 6);

        // 清空后再写入新事件，序列号继续严格单调递增且记账精准。
        journal.push(epoch, json!({"method": "test/after-empty"}));
        assert_eq!(journal.sequence, 7);
        assert_eq!(journal.entries.len(), 1);
        assert_eq!(journal.entries[0].sequence, 7);
        assert_eq!(journal.total_bytes, journal.entries[0].approx_bytes);
    }

    #[test]
    fn publish_event_broadcasts_shared_arc_with_journal_without_deep_clone() {
        let directory = tempfile::tempdir().unwrap();
        let controller = HarnessController::new(directory.path().to_owned()).unwrap();
        let mut rx1 = controller.tunnel.subscribe_events();
        let mut rx2 = controller.tunnel.subscribe_events();

        controller.publish_event(json!({
            "method": "item/updated",
            "params": { "threadId": "t-arc", "text": "x".repeat(4096) }
        }));

        let ev1 = rx1.try_recv().expect("订阅者 1 应收到广播事件");
        let ev2 = rx2.try_recv().expect("订阅者 2 应收到广播事件");
        let (latest, reset, replayed) = controller
            .tunnel
            .channels()
            .journal
            .lock()
            .unwrap()
            .replay_snapshot(true, Some(0));
        assert_eq!(latest, 1);
        assert!(!reset);
        assert_eq!(replayed.len(), 1);

        assert!(
            Arc::ptr_eq(&ev1, &ev2),
            "多订阅者收到的广播事件必须共享同一 Arc<Value> 堆分配（0 深拷贝）"
        );
        assert!(
            Arc::ptr_eq(&ev1, &replayed[0]),
            "实时广播事件与 Journal 回放缓存必须共享同一 Arc<Value> 堆分配"
        );
        assert_eq!(ev1["channelEpoch"], controller.tunnel.channels().epoch);
        assert_eq!(ev1["channelSequence"], 1);

        // 释放全部订阅者后再发布事件，仅 Journal 持有条目，不留无效广播引用。
        drop(rx1);
        drop(rx2);
        drop(ev1);
        drop(ev2);
        drop(replayed);
        controller.publish_event(json!({
            "method": "item/updated",
            "params": { "threadId": "t-arc", "text": "no-subscriber" }
        }));
        let (latest_after, reset_after, replayed_after) = controller
            .tunnel
            .channels()
            .journal
            .lock()
            .unwrap()
            .replay_snapshot(true, Some(1));
        assert_eq!(latest_after, 2);
        assert!(!reset_after);
        assert_eq!(replayed_after.len(), 1);
        assert_eq!(Arc::strong_count(&replayed_after[0]), 2);
    }
}
