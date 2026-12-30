use elves_protocol_types::{TurnMut, TurnRef};

use super::*;

/// OPT-055：单会话持久化轻索引对账水位（与 `Conversation` 结构解耦，100% 向后兼容旧存档）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct RecoveryWatermark {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) has_lingering_passive_items: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) content_generation: Option<u64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct SavedStore {
    pub(super) conversations: BTreeMap<String, Conversation>,
    /// OPT-055：持久化每会话残留被动 `inProgress` 项标记与 `session-store.db` 单调内容代次，
    /// 彻底兜底 `passive_wakeup` 跳序列化与同 1ms/时钟回拨崩溃窗口。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) recovery_watermarks: BTreeMap<String, RecoveryWatermark>,
}

impl SavedStore {
    /// OPT-055：清零权威存档内全部会话的局部只读视图强引用（`view_pin`），
    /// 防止持 `saved.lock()` 只读访问或缓存驱逐后在写侧永久滞留 `SharedTurnVec`。
    pub(super) fn clear_all_view_pins(&mut self) {
        for conv in self.conversations.values_mut() {
            conv.turns.clear_view_pin();
        }
    }
}

/// Antigravity 存档双层锁（Publish-After-Commit）：
/// - `write`：`tokio::sync::Mutex<SavedStore>` 串行化全部事务性写操作，100% 保留原有 `persist_locked` 回滚契约；
/// - `published`：`std::sync::RwLock<Arc<SavedStore>>` 仅对外发布已提交快照（内部 `turns` 为 `SharedTurns(Arc)` 零深拷贝），
///   全部只读路径（conversation/detail/history/sidebar/add_known_instances）走 10ns 无锁并发读，
///   在 `persist_locked` 等待正文文件与 SQLite 落盘期间不堵读者且失败绝不暴露脏数据。
pub(super) struct SavedSlot {
    pub(super) write: Mutex<SavedStore>,
    pub(super) published: std::sync::RwLock<Arc<SavedStore>>,
    /// 仅在持有 `write` 锁期间读写：标记由 `persist_locked` 显式控制 `published` 发布，
    /// 防止落盘失败时 Drop 发布未提交脏状态，同时避免成功路径双克隆。
    pub(super) suppress_drop_publish: AtomicBool,
}

pub(super) struct SavedGuard<'a> {
    pub(super) guard: tokio::sync::MutexGuard<'a, SavedStore>,
    pub(super) slot: &'a SavedSlot,
    pub(super) dirty: bool,
}

impl SavedSlot {
    pub(super) fn new(initial: SavedStore) -> Self {
        let published = std::sync::RwLock::new(Arc::new(initial.clone()));
        Self {
            write: Mutex::new(initial),
            published,
            suppress_drop_publish: AtomicBool::new(false),
        }
    }

    pub(super) fn read_snapshot(&self) -> Arc<SavedStore> {
        self.published
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub(super) fn suppress_drop_publish(&self) {
        self.suppress_drop_publish.store(true, Ordering::Release);
    }

    pub(super) fn publish(&self, saved: &SavedStore) {
        *self.published.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(saved.clone());
    }

    pub(super) async fn lock(&self) -> SavedGuard<'_> {
        let guard = self.write.lock().await;
        self.suppress_drop_publish.store(false, Ordering::Release);
        SavedGuard {
            guard,
            slot: self,
            dirty: false,
        }
    }
}

impl std::ops::Deref for SavedGuard<'_> {
    type Target = SavedStore;
    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl std::ops::DerefMut for SavedGuard<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.dirty = true;
        // 若调用方在 persist_locked 之后继续修改纯内存字段，重新允许 Drop 发布最新内存态。
        self.slot
            .suppress_drop_publish
            .store(false, Ordering::Release);
        &mut self.guard
    }
}

impl SavedGuard<'_> {
    /// 在释放 `saved` 写锁前主动将当前内存态发布给只读快照（尊重 `suppress_drop_publish` 且清除 `dirty` 避免 Drop 重复克隆），
    /// 以便随后的同步 SSE 广播与 `saved` 提交顺序完全一致且读者立即看到最新状态。
    /// OPT-055：无论 `dirty` 为真或假，先清零权威存档中的瞬态 `view_pin`，杜绝只读访问滞留强引用。
    pub(super) fn publish_now(&mut self) {
        self.guard.clear_all_view_pins();
        if self.dirty && !self.slot.suppress_drop_publish.load(Ordering::Acquire) {
            self.slot.publish(&self.guard);
            self.dirty = false;
        }
    }
}

impl Drop for SavedGuard<'_> {
    fn drop(&mut self) {
        // OPT-055：无论本次持锁是否走过 `DerefMut`（`dirty` 为真或假），释放写锁前必须清零全部 `view_pin`，
        // 确保权威存档 `SavedStore` 绝不持有逃逸 `BoundedTurnCache` 驱逐的强引用。
        self.guard.clear_all_view_pins();
        if self.dirty
            && !self
                .slot
                .suppress_drop_publish
                .swap(false, Ordering::AcqRel)
        {
            self.slot.publish(&self.guard);
        }
    }
}

/// 手动压缩临时切换压缩模型时的恢复记录；压缩结束、失败、中断或重连后必须切回原会话模型。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompactionModelRestore {
    pub(super) original_model: String,
    #[serde(default)]
    pub(super) original_effort: String,
    pub(super) compaction_model: String,
}

/// 阶段 0.6-1 / 0.6-2：已接收待生效引导消息的持久化恢复元数据（不向 JSON item 新增未登记 `_` 键）。
/// 轮次结束、停止、CLI 退出或 Elves 重启时，先按 2.1 核对原生记录再决定归位、退回排队区原位标“已暂停”/“待核对”，
/// 或正常结束退回队头自动续发。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct PendingSteeringRecord {
    pub(crate) item_id: String,
    pub(crate) turn_id: String,
    pub(crate) message_id: String,
    pub(crate) payload: Value,
    #[serde(default)]
    pub(crate) compact: bool,
    pub(crate) queued_created_at: u64,
    pub(crate) dispatched_at_ms: u64,
    #[serde(default)]
    pub(crate) before_ids: Vec<String>,
    #[serde(default)]
    pub(crate) after_ids: Vec<String>,
    #[serde(default)]
    pub(crate) direct: bool,
    #[serde(default)]
    pub(crate) expected_text: Option<String>,
    #[serde(default)]
    pub(crate) media_count: usize,
    #[serde(default)]
    pub(crate) injected_side_boundary: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conversation {
    #[serde(default = "antigravity_backend")]
    pub(super) backend: String,
    pub(super) id: String,
    pub(super) native_id: String,
    pub(crate) project_id: Value,
    pub(crate) cwd: String,
    pub(crate) linux_cwd: String,
    pub(crate) config: EnvConfig,
    pub(super) title: String,
    pub(super) model: String,
    pub(super) effort: String,
    #[serde(default)]
    pub(super) permission_mode: Option<String>,
    #[serde(default)]
    pub(super) permission_revision: u64,
    #[serde(default)]
    pub(super) available_modes: Vec<String>,
    pub(super) created_at: u64,
    pub(super) updated_at: u64,
    pub(super) pinned: bool,
    pub(super) unread: bool,
    pub(super) deleted: bool,
    #[serde(default)]
    pub(super) discovered: bool,
    #[serde(default)]
    pub(super) history_loaded: bool,
    #[serde(default)]
    pub(super) local_transcript_mtime_ms: u64,
    #[serde(default)]
    pub(super) local_transcript_len: u64,
    #[serde(default)]
    pub(super) local_projection_version: u8,
    #[serde(skip)]
    pub(super) observed_checkpoint_step: Option<(u64, bool, bool)>,
    #[serde(skip)]
    pub(super) observed_usage_step: Option<u64>,
    /// 最近一次实时占用或压缩边界的时间。迟落盘的旧步骤和重复检查点不能覆盖它。
    #[serde(default)]
    pub(super) context_updated_at_ms: u64,
    #[serde(default)]
    pub(super) edit_history_head: String,
    #[serde(default)]
    pub(super) token_usage: Value,
    #[serde(default)]
    pub(super) goal: Value,
    /// 该会话 ACP `available_commands_update` 实测是否唯一宣告了内置 `/goal` 命令。
    #[serde(default)]
    pub(super) supports_native_goal: Option<bool>,
    /// 该会话 ACP `initialize` 实测是否宣告了标准 `sessionCapabilities.fork` 能力。
    #[serde(default)]
    pub(super) supports_native_fork: Option<bool>,
    /// 该会话 ACP `initialize` 实测是否支持按历史轮次分叉（`sessionCapabilities.fork` 且 `agy >= 1.5.28`）。
    #[serde(default)]
    pub(super) supports_native_fork_history: Option<bool>,
    /// 该会话 ACP `initialize` 实测是否同时宣告了侧边会话所需的 `sessionCapabilities.fork` 与 `_meta.antigravity.systemPrompt.append`。
    #[serde(default)]
    pub(super) supports_native_side: Option<bool>,
    /// 由“分支到新聊天”创建时保存的来源聊天信息（与 Codex `forkedFrom` 对齐）。
    #[serde(default)]
    pub(super) forked_from: Option<Value>,
    /// 侧边会话元数据（普通主会话为 `None`；非空时按侧边生命周期隔离主列表、历史切片与边界重注入）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) side: Option<SideConversationState>,
    #[serde(default)]
    pub(super) remote_queue: AntigravityQueue,
    #[serde(default)]
    pub(super) active_turn_id: Option<String>,
    /// 纯内存运行态：当 `active_turn_id` 为空（`session/prompt` 已返回）但存活 ACP 连接因原生 Reactive Wakeup
    /// 继续推来真实执行流时，记录被动唤醒状态（与旧末轮持久化终态解耦，服务重启天然归零）。
    #[serde(skip)]
    pub(super) passive_wakeup: PassiveWakeupState,
    #[serde(default)]
    pub(super) compaction: Value,
    #[serde(default)]
    pub(super) compaction_model_restore: Option<CompactionModelRestore>,
    /// 单轮会话经官方 `/rewind` 清空后改建新原生会话时，记录被替代的旧原生 ID，防止历史发现重复导入。
    #[serde(default)]
    pub(super) superseded_native_ids: Vec<String>,
    /// 多轮会话经官方 `/rewind` 原位回退后记录当下本地转录文件长度；
    /// 在新一轮实际追加写入（文件增长）前忽略该旧尾部的增量同步，避免重发失败窗口期把已回退轮次补回。
    #[serde(default)]
    pub(super) rewound_transcript_len: Option<u64>,
    /// 持久化末轮状态摘要：正文按需懒加载后，侧栏展示直接读取该轻量字段，避免为了渲染列表而读盘唤醒全部历史会话。
    #[serde(default)]
    pub(super) last_turn_outcome: Value,
    /// 阶段 0.6-1：已确认落盘用户输入对应的原生 `step_index` 映射（item_id -> step_index），
    /// 用来排序并跳过已归属行；用模型输出确认或旧版本留下的条目由后台补记。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) confirmed_input_steps: BTreeMap<String, u64>,
    /// 阶段 0.6-1 / 0.6-2：已接收但尚未确认生效（`pendingSteering: true`）引导消息的完整恢复元数据（item_id -> record）。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) pending_steering_records: BTreeMap<String, PendingSteeringRecord>,
    /// AGY-016：流式执行期最近一次将活跃轮次增量落盘（检查点）的毫秒时间戳（纯运行态不序列化），
    /// 配合 4 秒节流窗口避免高频逐 token 刷写 SQLite WAL。
    #[serde(skip)]
    pub(super) last_stream_checkpoint_at_ms: u64,
    /// AGY-016：自上次检查点落盘以来当前活跃轮次累计公开 `agentMessage` 字节数（纯运行态不序列化）；
    /// 达到 1024 字节或发生新增工具/工具终态/思考块结束（拉齐至阈值）且满 4 秒节流窗即触发增量落盘。
    #[serde(skip)]
    pub(super) stream_checkpoint_agent_bytes: usize,
    #[serde(default, skip_serializing)]
    pub(super) turns: SharedTurns,
}

/// 编码持久化 `last_turn_outcome`：`Value::Null` 保留给“旧版存档尚未建索引”，
/// 已确认无异常/空会话编码为 `Value::Bool(false)`，实际结果对象原样存为 `Value::Object`。
pub(super) fn encode_cached_outcome(outcome: Value) -> Value {
    if outcome.is_null() {
        Value::Bool(false)
    } else {
        outcome
    }
}

/// 解码持久化 `last_turn_outcome`：`None` 表示旧版升级前未建索引（需按需/后台回填），
/// `Some(Value::Null)` 表示已确认无失败，`Some(Object)` 表示已确认的失败/结果摘要。
pub(super) fn decode_cached_outcome(cached: &Value) -> Option<Value> {
    match cached {
        Value::Null => None,
        Value::Bool(false) => Some(Value::Null),
        other => Some(other.clone()),
    }
}

/// 构造 Antigravity 历史正文冷加载器（委托共享 `turn_list::SqliteTurnLoader`，保留归一化回调与 R25-Q1a 诊断字段）。
pub(super) fn antigravity_turn_loader(
    session_id: String,
    path: PathBuf,
    native_id: String,
    session_store: &Arc<crate::session_store_bridge::SessionStoreBridge>,
) -> Arc<dyn crate::turn_cache::TurnLoader> {
    Arc::new(crate::turn_list::SqliteTurnLoader::new(
        session_id,
        path,
        Arc::clone(session_store),
        Some(Box::new(move |turns| {
            let _ = normalize_loaded_turns(turns, &native_id);
        })),
        Box::new(|kind, session_id, legacy_path, err| {
            let file_name = legacy_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            // R25-Q1a：保留原有事件名与 path 字段，同时为旧 JSON 损坏/不可读诊断补充 sessionId 便于排查。
            let (event, detail) = match kind {
                crate::turn_list::TurnLoadDiagKind::SqliteUnreadable => (
                    "antigravity.turns.sqlite-unreadable",
                    json!({"sessionId": session_id, "error": err}),
                ),
                crate::turn_list::TurnLoadDiagKind::LegacyCorrupt => (
                    "antigravity.turns.corrupt",
                    json!({"sessionId": session_id, "path": file_name, "error": err}),
                ),
                crate::turn_list::TurnLoadDiagKind::LegacyUnreadable => (
                    "antigravity.turns.unreadable",
                    json!({"sessionId": session_id, "path": file_name, "error": err}),
                ),
            };
            let _ = crate::diagnostic_log::append_diagnostic_log(event, detail);
        }),
    ))
}

pub(super) type SharedTurns = crate::turn_list::TurnList;

pub(super) fn unloaded_turns_with_cache(
    session_id: String,
    path: PathBuf,
    native_id: String,
    cache: &Arc<crate::turn_cache::BoundedTurnCache>,
    session_store: &Arc<crate::session_store_bridge::SessionStoreBridge>,
) -> SharedTurns {
    let loader = antigravity_turn_loader(session_id.clone(), path, native_id, session_store);
    let slot = crate::turn_cache::TurnSlot::new(session_id, Arc::clone(cache), loader);
    SharedTurns::unloaded_with_slot(slot)
}

pub(super) struct InflightMapGuard<'a, K: Eq + std::hash::Hash, V> {
    pub(super) map: &'a std::sync::Mutex<HashMap<K, V>>,
    pub(super) key: Option<K>,
}

impl<K: Eq + std::hash::Hash, V> Drop for InflightMapGuard<'_, K, V> {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            self.map
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
        }
    }
}

pub(super) struct TranscriptSyncInflightGuard {
    pub(super) service: Arc<Antigravity>,
    pub(super) key: Option<String>,
}

impl Drop for TranscriptSyncInflightGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            self.service
                .transcript_sync_inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
        }
    }
}

pub(super) const READ_OCCUPANCY_CACHE_TTL: Duration = Duration::from_secs(2);
/// 侧栏列表 WSL 外部占用短 TTL 缓存（仅用于 `merge_sidebar_instances` 展示锁图标，绝不用于发送/删除/回退等写路径）：
/// - 5 秒内新鲜直接复用，消除每次刷新冷启 `wsl.exe python3`（实测 245~322ms）；
/// - 5~15 秒内先返回上次快照并后台异步刷新，状态变化时自动广播 `remote/sidebarChanged`；
/// - 任何自托管租约切换均会递增 `read_occupancy_cache_epoch` 立即失效缓存。
pub(super) const SIDEBAR_WSL_OCCUPANCY_FRESH_TTL: Duration = Duration::from_secs(5);
pub(super) const SIDEBAR_WSL_OCCUPANCY_STALE_TTL: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub(super) struct SidebarWslOccupancyCacheEntry {
    pub(super) checked_at: Instant,
    pub(super) epoch: u64,
    pub(super) states: HashMap<String, Option<&'static str>>,
}

pub(super) fn antigravity_backend() -> String {
    "antigravity".into()
}

/// 纯内存被动唤醒（Reactive Wakeup）状态机：与旧末轮历史终态（completed/failed/interrupted/_stopRequested）解耦。
#[derive(Clone, Default)]
pub(super) struct PassiveWakeupState {
    pub(super) turn_id: Option<String>,
    pub(super) started_at_ms: Option<u64>,
    pub(super) stop_requested: bool,
    pub(super) stop_deadline_ms: Option<u64>,
    /// 最近一次因用户手动停止收敛退出被动活跃态的时间戳（ms），用于在短冷却窗内屏蔽残余尾帧复活及取消迟到审批。
    pub(super) recent_stopped_at_ms: Option<u64>,
    pub(super) baseline_tail: Option<local_store::TranscriptTailCursor>,
    pub(super) last_known_tail: Option<local_store::TranscriptTailCursor>,
    /// 自上次本地转录同步或捕获最新 `IdleYielded` 尾游标以来是否启动过新受管轮次/压缩/原位回退：
    /// 为 true 时禁止拿更早轮次的 `local_transcript_mtime_ms` 当回退基线，防止跨轮误判旧 DONE。
    pub(super) dirty_since_sync: bool,
    /// 启动新受管轮次/压缩前记录的上一轮尾游标：异步尾读仅采纳严格推进于该游标的新 `IdleYielded`，
    /// 防止 ACP `PromptResponse` 先于 JSONL 刷盘时误把旧轮 DONE 写回 `last_known_tail` 击穿 `dirty_since_sync`。
    pub(super) pre_dirty_baseline: Option<local_store::TranscriptTailCursor>,
    /// 当 `dirty_since_sync == true && pre_dirty_baseline.is_none()` 时，
    /// 明确标记磁盘上不存在可能被误采的旧轮 `IdleYielded`（如尚未观测到任何本地转录的新会话、
    /// 原位 `/rewind` 已有 `rewound_transcript_len` 守门、或刚在磁盘观测到非旧 DONE 的 `ActiveOrPending`），
    /// 允许后续首次落盘的 `IdleYielded` 建基线并清脏，防止多轮重试或半途刷盘后永久锁死脏态。
    pub(super) allow_unbaselined_idle_capture: bool,
    /// 本轮/本波脏态放行授权（无论是 `pre_dirty_baseline` 还是 `allow_unbaselined_idle_capture`）是否已被当前工作单元消费：
    /// 一旦尚未清脏即再次进入下一轮受管写入（`mark_dirty_for_new_work`）或下一波被动唤醒（`on_enter_passive_wave` / `settle_passive_active(None)`），
    /// 必须立即撤销已消费的旧基线/一次性许可并清零 `last_canonical_watermark`，回退 `(dirty=true, pre=None, allow=false)` 维持 Fail-Closed。
    pub(super) dirty_authorization_consumed: bool,
    /// 本 `native_id` 尚未在磁盘观测到任何非空本地转录文件（新建会话、单轮回退清空或预检确认磁盘无文件）；
    /// 一旦任意只读同步/尾读见到转录文件即置为 false。
    pub(super) confirmed_no_transcript_on_disk: bool,
    /// `handle_session_update` 等路径为强制重读清零 `local_transcript_mtime_ms/len` 前缓存的同源规范水位 `(mtime_ms, file_len)`，
    /// 防止清零后遇到半途刷盘或新一轮受管写入时丢失原有回退基线。
    pub(super) last_canonical_watermark: Option<(u64, u64)>,
}

impl PassiveWakeupState {
    pub(super) fn new_without_transcript() -> Self {
        Self {
            confirmed_no_transcript_on_disk: true,
            ..Self::default()
        }
    }

    /// `session/fork` 创建分支或侧边会话时，原生 CLI 会在磁盘复制父会话转录；
    /// 仅当父会话本身确无任何轮次与磁盘转录时才继承 `confirmed_no_transcript_on_disk = true`，
    /// 防止首轮结束异步尾读误把继承自父会话的旧 `IdleYielded` 当作新轮次落盘基线。
    pub(super) fn from_forked_parent(parent: &Conversation) -> Self {
        if parent.turns.is_empty()
            && parent.local_transcript_len == 0
            && parent.passive_wakeup.confirmed_no_transcript_on_disk
        {
            Self::new_without_transcript()
        } else {
            Self::default()
        }
    }

    pub(super) fn is_active(&self) -> bool {
        self.turn_id.is_some()
    }

    pub(super) fn turn_id(&self) -> Option<&str> {
        self.turn_id.as_deref()
    }

    pub(super) fn in_post_stop_cooldown(&self, now: u64) -> bool {
        self.recent_stopped_at_ms.is_some_and(|stopped| {
            now.saturating_sub(stopped) < PASSIVE_POST_STOP_REENTRY_COOLDOWN.as_millis() as u64
        })
    }

    pub(super) fn on_enter_passive_wave(&mut self) {
        self.confirmed_no_transcript_on_disk = false;
        if self.dirty_since_sync && self.dirty_authorization_consumed {
            self.pre_dirty_baseline = None;
            self.allow_unbaselined_idle_capture = false;
            self.dirty_authorization_consumed = false;
            self.last_canonical_watermark = None;
        }
    }

    pub(super) fn effective_canonical_watermark(
        &self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) -> Option<(u64, u64)> {
        if local_transcript_mtime_ms > 0 {
            Some((local_transcript_mtime_ms, local_transcript_len))
        } else {
            self.last_canonical_watermark
        }
    }

    pub(super) fn effective_baseline(
        &self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) -> Option<local_store::TranscriptTailCursor> {
        let canonical =
            self.effective_canonical_watermark(local_transcript_mtime_ms, local_transcript_len);
        self.last_known_tail.or_else(|| {
            (!self.dirty_since_sync)
                .then_some(canonical)
                .flatten()
                .map(|(mtime_ms, file_len)| {
                    local_store::TranscriptTailCursor::from_canonical_watermark(mtime_ms, file_len)
                })
        })
    }

    pub(super) fn clear_active(&mut self) {
        self.turn_id = None;
        self.started_at_ms = None;
        self.stop_requested = false;
        self.stop_deadline_ms = None;
        self.baseline_tail = None;
    }

    /// 将已确认推进的空闲转录尾游标写入基线，并同步清空脏态、旧基线与一次性放行水位。
    pub(super) fn settle_tail_cursor(&mut self, cursor: local_store::TranscriptTailCursor) {
        self.last_known_tail = Some(cursor);
        self.dirty_since_sync = false;
        self.pre_dirty_baseline = None;
        self.allow_unbaselined_idle_capture = false;
        self.dirty_authorization_consumed = false;
        self.confirmed_no_transcript_on_disk = false;
        self.last_canonical_watermark = None;
    }

    /// 轨迹切换/回退/重载或启动新受管轮次时彻底清空运行态与旧转录尾游标，防止旧分支较大 `step_index` 污染后续收敛判断。
    pub(super) fn reset_all(&mut self) {
        self.clear_active();
        self.recent_stopped_at_ms = None;
        self.last_known_tail = None;
        self.dirty_since_sync = false;
        self.pre_dirty_baseline = None;
        self.allow_unbaselined_idle_capture = false;
        self.dirty_authorization_consumed = false;
        self.confirmed_no_transcript_on_disk = false;
        self.last_canonical_watermark = None;
    }

    /// 新受管轮次或手动压缩启动时保留旧轮基线并标脏，供结束后异步尾读核验磁盘确已推进再清脏。
    /// 若上一脏态工作单元已消费过基线/一次性许可且尚未清脏，则绝不把更早轮次的旧基线或 `RewoundInPlace` 许可继续续借给本轮。
    pub(super) fn mark_dirty_for_new_work(
        &mut self,
        local_transcript_mtime_ms: u64,
        local_transcript_len: u64,
    ) {
        let was_dirty = self.dirty_since_sync;
        let was_consumed = self.dirty_authorization_consumed;
        let was_confirmed_absent = self.confirmed_no_transcript_on_disk;
        let was_fresh_unbaselined = self.allow_unbaselined_idle_capture && !was_consumed;
        let fresh_pre_dirty = (!was_consumed).then_some(self.pre_dirty_baseline).flatten();
        // 与 `effective_baseline()` 保持同一不变式：仅在非脏态允许参考 `local_transcript_mtime_ms/len`，
        // 一旦进入脏态绝不再拿旧水位复活 `pre_dirty_baseline` 或 `last_canonical_watermark`。
        let canonical = (!was_dirty)
            .then(|| {
                self.effective_canonical_watermark(local_transcript_mtime_ms, local_transcript_len)
            })
            .flatten();
        let prev = self.last_known_tail.or(fresh_pre_dirty).or_else(|| {
            canonical.map(|(mtime_ms, file_len)| {
                local_store::TranscriptTailCursor::from_canonical_watermark(mtime_ms, file_len)
            })
        });
        let allow_unbaselined = prev.is_none() && (was_confirmed_absent || was_fresh_unbaselined);
        self.reset_all();
        self.dirty_since_sync = true;
        self.pre_dirty_baseline = prev;
        self.allow_unbaselined_idle_capture = allow_unbaselined;
        // 消费一次性脏态放行授权且不再跨轮透传 `confirmed_no_transcript_on_disk`：
        // 若后续未清脏即进入下一轮受管写入或被动唤醒波次即刻撤销；
        // 若本轮确未落盘失败，下次发消息前的 sync 会经 `confirm_transcript_absent` 实测重设。
        self.dirty_authorization_consumed = prev.is_some() || allow_unbaselined;
        self.last_canonical_watermark = canonical;
    }

    pub(super) fn can_capture_idle_tail(
        &self,
        tail_snap: &local_store::TranscriptTailSnapshot,
    ) -> bool {
        if tail_snap.state != local_store::TranscriptTailState::IdleYielded
            || tail_snap.file_len == 0
        {
            return false;
        }
        if !self.dirty_since_sync {
            return true;
        }
        match self.pre_dirty_baseline {
            Some(prev) => tail_snap.is_advanced_past(Some(prev), None),
            None => self.allow_unbaselined_idle_capture,
        }
    }

    /// 统一将只读同步观测到的磁盘尾快照收敛到被动唤醒基线状态机：
    /// - 满足推进门禁的 `IdleYielded` 立即更新 `last_known_tail` 并清脏；
    /// - 脏态且 `pre_dirty_baseline == None` 时：遇到 `ActiveOrPending` 放开下一份 `IdleYielded` 清脏（且挂一次性撤销守卫）；
    ///   遇到来源不明的 `IdleYielded` 本次保守维持脏态，同时以该游标锚定未消费的 `pre_dirty_baseline`，
    ///   确保后续磁盘再推进时即可清脏自愈，彻底消除 `(dirty=true, pre=None, allow=false)` 永久锁死；
    /// - 非脏状态遇到半途落盘（`ActiveOrPending` / `Unknown`）置脏前保留旧基线到 `pre_dirty_baseline` 并标记已挂一次性消费守卫。
    pub(super) fn record_observed_tail(
        &mut self,
        tail_snap: &local_store::TranscriptTailSnapshot,
        prev_canonical_watermark: Option<(u64, u64)>,
        current_canonical_watermark: Option<(u64, u64)>,
    ) {
        self.confirmed_no_transcript_on_disk = false;
        if self.can_capture_idle_tail(tail_snap) {
            self.last_known_tail = Some(tail_snap.cursor());
            self.dirty_since_sync = false;
            self.pre_dirty_baseline = None;
            self.allow_unbaselined_idle_capture = false;
            self.dirty_authorization_consumed = false;
            self.last_canonical_watermark = None;
            return;
        }
        if self.dirty_since_sync {
            self.last_known_tail = None;
            if self.pre_dirty_baseline.is_none() {
                if tail_snap.state == local_store::TranscriptTailState::ActiveOrPending {
                    self.allow_unbaselined_idle_capture = true;
                    // 空闲态半途刷盘授予的一次性放行许可在进入新一波被动唤醒或新受管轮次时必须撤销，
                    // 防止前序轮次随后刷完旧 DONE 却被后续新工作误采。
                    self.dirty_authorization_consumed = true;
                } else if tail_snap.state == local_store::TranscriptTailState::IdleYielded
                    && tail_snap.file_len > 0
                    && !self.allow_unbaselined_idle_capture
                {
                    self.pre_dirty_baseline = Some(tail_snap.cursor());
                    self.dirty_authorization_consumed = false;
                }
            }
            return;
        }
        if tail_snap.state != local_store::TranscriptTailState::IdleYielded {
            let preserved_prev = self
                .last_known_tail
                .or(self.pre_dirty_baseline)
                .or_else(|| {
                    prev_canonical_watermark.and_then(|(mtime_ms, file_len)| {
                        (mtime_ms > 0).then_some(
                            local_store::TranscriptTailCursor::from_canonical_watermark(
                                mtime_ms, file_len,
                            ),
                        )
                    })
                });
            self.last_known_tail = None;
            self.dirty_since_sync = true;
            if let Some(prev) = preserved_prev {
                self.pre_dirty_baseline = Some(prev);
                self.allow_unbaselined_idle_capture = false;
                self.dirty_authorization_consumed = true;
            } else if tail_snap.state == local_store::TranscriptTailState::ActiveOrPending {
                self.pre_dirty_baseline = None;
                self.allow_unbaselined_idle_capture = true;
                self.dirty_authorization_consumed = true;
            } else {
                self.pre_dirty_baseline =
                    current_canonical_watermark.and_then(|(mtime_ms, file_len)| {
                        (mtime_ms > 0).then_some(
                            local_store::TranscriptTailCursor::from_canonical_watermark(
                                mtime_ms, file_len,
                            ),
                        )
                    });
                self.allow_unbaselined_idle_capture = false;
                self.dirty_authorization_consumed = self.pre_dirty_baseline.is_some();
            }
        }
    }
}

/// 若末轮最后一条即为官方 `agy acp` 拆分出的实时错误项，返回该条错误专属的去重暂停键
///（`<turn_id>:<error_item_id>`），使同一末轮在被动唤醒期间再次出现新错误时仍可重新暂停队列。
pub(super) fn turn_ended_with_acp_error_key(turn: &Value, fallback_index: usize) -> Option<String> {
    let last_item = turn["items"].as_array()?.last()?;
    if last_item["type"] != "error" || last_item["source"] != "antigravity" {
        return None;
    }
    let turn_id = turn["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("turn-index-{fallback_index}"));
    let item_id = last_item["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("error");
    Some(format!("{turn_id}:{item_id}"))
}

/// 收尾被动唤醒末轮中残留的进行中条目（排除独立生命周期的 `collabAgentToolCall` 与用户消息），
/// 返回状态发生变更的条目快照列表，供 `settle_passive_active` 广播与 `Antigravity::new` 启动自愈共用。
pub(super) fn finalize_lingering_passive_items(
    turn: &mut Value,
    now: u64,
    session: &str,
) -> Vec<Value> {
    let mut updated = Vec::new();
    let Some(items) = turn["items"].as_array_mut() else {
        return updated;
    };
    for item in items.iter_mut() {
        if projection::try_close_in_progress_text_item(item) {
            updated.push(item.clone());
        } else if !matches!(
            item["type"].as_str(),
            Some(
                "agentMessage"
                    | "reasoning"
                    | "collabAgentToolCall"
                    | "userMessage"
                    | "steeringUserMessage"
            )
        ) && matches!(
            item["status"].as_str(),
            Some("inProgress" | "running" | "pending")
        ) {
            // 工具已把执行交给原生后台任务：父轮空闲不代表命令被中断，后台终态仍要等同任务回执。
            if task_notices::background_handoff(item, session) {
                item["status"] = json!("completed");
                if item["backgroundStatus"].is_null() {
                    item["backgroundStatus"] = json!("unknown");
                }
            } else {
                item["status"] = json!("interrupted");
            }
            if item["completedAtMs"].is_null() {
                item["completedAtMs"] = json!(now);
            }
            updated.push(item.clone());
        }
    }
    updated
}

impl Conversation {
    /// 统一写保护与活跃状态判定真源：已删除会话与已关闭临时侧边均不可再接受运行态回写、活跃统计或队列/审批写回。
    pub(super) fn can_accept_runtime_write(&self) -> bool {
        !self.deleted && !self.is_closed_side()
    }

    pub(super) fn active(&self) -> bool {
        if !self.can_accept_runtime_write() {
            return false;
        }
        self.active_turn_id.is_some()
            || self.passive_wakeup.is_active()
            || self
                .turns
                .loaded_arc()
                .and_then(|turns| turns.last().map(Arc::clone))
                .is_some_and(|t| t["status"] == "inProgress")
    }

    pub(super) fn has_pending_native_wait(&self) -> bool {
        let Some(turns) = self.turns.loaded_arc() else {
            return false;
        };
        let now = now_ms();
        turns
            .iter()
            .any(|turn| task_notices::has_pending_wait(turn, &self.native_id, now))
    }

    pub(super) fn needs_wait_receipt_refresh(&self, include_pending_native_wait: bool) -> bool {
        !self.active()
            && ((include_pending_native_wait && self.has_pending_native_wait())
                || self
                    .turns
                    .last()
                    .is_some_and(task_notices::may_have_wait_receipts))
    }

    /// 原子收尾已关闭的临时侧边会话状态：将所有残留 `inProgress` 轮次及条目收敛为 `interrupted`，
    /// 清空活跃游标、被动唤醒、压缩、目标与远程队列，保证即使后续原生删盘因共享宿主/占用暂缓，
    /// 也不会永久残留活跃态而阻塞父会话删除或升级。
    pub(super) fn finalize_closed_ephemeral_side(&mut self, now: u64) {
        if let Some(side_state) = self.side.as_mut() {
            side_state.closed = true;
        }
        for turn in &mut self.turns {
            if turn["status"] == "inProgress" {
                turn["status"] = json!("interrupted");
                if turn["turnCompletedAtMs"].is_null() {
                    turn["turnCompletedAtMs"] = json!(now);
                }
                if turn["completedAt"].is_null() {
                    turn["completedAt"] = json!(now);
                }
                let mut tm = TurnMut::new(turn);
                tm.clear_pending_user_item();
                tm.clear_pending_prompts();
                tm.clear_side_boundary_injected();
                tm.clear_side_boundary_steering_id();
                projection::finalize_turn_items(turn, false, true, now);
            }
        }
        self.active_turn_id = None;
        self.passive_wakeup.clear_active();
        self.compaction = json!({ "state": "idle" });
        self.goal = Value::Null;
        self.remote_queue = queue::AntigravityQueue::default();
        self.unread = false;
    }

    pub(super) fn effective_active_turn_id(&self) -> Option<&str> {
        self.active_turn_id
            .as_deref()
            .or(self.passive_wakeup.turn_id())
    }

    /// 检查被动活跃末轮中是否仍有在途非子代理工具调用（排除独立生命周期的 `collabAgentToolCall` 与文本项）。
    pub(super) fn has_active_passive_tool(&self) -> bool {
        let Some(turn_id) = self.passive_wakeup.turn_id() else {
            return false;
        };
        let Some(turn) = self
            .turns
            .iter()
            .rev()
            .find(|t| t["id"].as_str() == Some(turn_id))
            .or_else(|| self.turns.last())
        else {
            return false;
        };
        turn["items"].as_array().into_iter().flatten().any(|item| {
            !matches!(
                item["type"].as_str(),
                Some(
                    "agentMessage"
                        | "reasoning"
                        | "collabAgentToolCall"
                        | "userMessage"
                        | "steeringUserMessage"
                )
            ) && !task_notices::background_handoff(item, &self.native_id)
                && matches!(
                    item["status"].as_str(),
                    Some("inProgress" | "running" | "pending")
                )
        })
    }

    pub(super) fn compacting(&self) -> bool {
        matches!(
            self.compaction["state"].as_str(),
            Some("pending" | "running" | "unknown")
        )
    }

    /// 单一真源判定本会话原生转录是否仍处于 `session/fork` 派生来源（未经历单轮 `/rewind` 清空重建）。
    pub(super) fn is_forked_native_session(&self) -> bool {
        self.superseded_native_ids.is_empty()
            && (self.side.is_some()
                || self.forked_from.is_some()
                || self.turns.iter().any(is_inherited_turn))
    }

    /// 单一真源计算原生转录基线来源（替代分散布尔组合）：
    /// - `check_rewound = true` 时，原位回退水位优先返回 `RewoundInPlace`（普通派发场景）；
    /// - 非继承轮次数 `<= max_own_turns_for_first` 视为首轮（派发为 `0`，运行中引导首轮尚未建盘时为 `1`，同样允许 `offset=0` 启动后台晋升）。
    pub(super) fn transcript_origin(
        &self,
        check_rewound: bool,
        max_own_turns_for_first: usize,
    ) -> input_receipt::TranscriptOrigin {
        if check_rewound && self.rewound_transcript_len.is_some() {
            return input_receipt::TranscriptOrigin::RewoundInPlace;
        }
        let is_first_own_turn =
            self.turns.iter().filter(|t| !is_inherited_turn(t)).count() <= max_own_turns_for_first;
        if !is_first_own_turn {
            return input_receipt::TranscriptOrigin::Existing;
        }
        if self.is_forked_native_session() {
            input_receipt::TranscriptOrigin::ForkedFromParent
        } else {
            input_receipt::TranscriptOrigin::FreshNew
        }
    }

    /// UI-011：完成的检查点使此前的占用失效。手动压缩由本轮回执确认，不能被转录抢先结算。
    pub(super) fn apply_context_checkpoint(&mut self, step: u64, at_ms: u64) {
        if self.compacting()
            || self.observed_usage_step.is_some_and(|seen| seen >= step)
            || (self.context_updated_at_ms > 0 && self.context_updated_at_ms >= at_ms)
        {
            return;
        }
        self.observed_usage_step = Some(step);
        self.context_updated_at_ms = at_ms;
        crate::compaction_facts::update_context(&mut self.token_usage, None);
    }

    /// None 表示无变化，空列表表示只读外部会话尚无可定位的轮次，必须补读。
    pub(super) fn observe_checkpoints(
        &mut self,
        events: &[checkpoints::Checkpoint],
    ) -> Option<Vec<Value>> {
        let latest = events.last()?;
        // OPT-055：冷会话未驻留内存时绝不解引用 `self.turns` 触发同步水合或留下未提交 `staged`；
        // 仅刚发现且尚未加载历史的外部会话按检查点签名触发一次补读。
        let Some(loaded) = self.turns.loaded_arc() else {
            if self.discovered && !self.history_loaded {
                let signature = latest.signature();
                if self
                    .observed_checkpoint_step
                    .is_none_or(|previous| previous < signature)
                {
                    self.observed_checkpoint_step = Some(signature);
                    return Some(vec![]);
                }
            }
            return None;
        };
        if self.discovered && !loaded.iter().any(|t| is_agy_conversation_turn(t)) {
            // 原版 App 正在写入的只读会话可能刚开始新轮，旧页面还没有锚点；每个新边界只唤起一次所属历史读取。
            let signature = latest.signature();
            if self
                .observed_checkpoint_step
                .is_none_or(|previous| previous < signature)
            {
                self.observed_checkpoint_step = Some(signature);
                return Some(vec![]);
            }
            return None;
        }
        let mut candidate: Vec<Arc<Value>> = (*loaded).clone();
        drop(loaded);
        let updates = checkpoints::recent_updates(&mut candidate, events);
        if updates.is_empty() {
            return None;
        }
        // OPT-055：仅在确有新增检查点展示更新时才写回内存，且空闲已入槽会话立即归还缓存槽（绝不置 `slot.dirty = true`
        // 永久钉死缓存槽拒绝 LRU 驱逐；原本已在写暂存态的活跃轮次保持原 `staged` 状态）。
        let had_staged = self.turns.has_staged();
        let has_slot = self.turns.has_slot();
        *self.turns.untracked_arcs_mut() = candidate;
        if !had_staged && has_slot {
            self.turns.commit_to_slot(self.active());
        }
        Some(updates)
    }

    #[cfg(test)]
    pub(super) fn stop_requested(&self) -> bool {
        self.turns.iter().rev().any(|turn| {
            turn["status"] == "inProgress"
                && TurnRef::new(turn).stop_requested()
                && self
                    .active_turn_id
                    .as_deref()
                    .is_none_or(|id| turn["id"] == id)
        })
    }

    pub(super) fn effective_cwd(&self) -> &str {
        if self.config.is_local() {
            &self.cwd
        } else if !self.linux_cwd.is_empty() {
            &self.linux_cwd
        } else {
            &self.cwd
        }
    }

    /// 用户要求（2026-12-02）：Antigravity 仅开放最后一条原始用户消息通过官方 `/rewind` 编辑。
    /// 用户要求（2026-12-09）：队列门控与 Claude 保持一致——允许会话存在普通/已暂停排队消息及排队取回草稿时编辑最后一条消息
    /// （如点击“停止”后保留已暂停队列的场景），仅拦截存在发送中或送达未知（`sending` / `unknown`）的未确认消息；
    /// 同时仍要求会话未删除、非侧边、历史已加载、空闲、非压缩且存在有效原生 ID，
    /// 末轮为已完成或已被原生确认取消（用户点“停止”）且无错误（含 ACP 错误帧拆出的尾部 `error` 项）、
    /// 无未落盘挂起输入、非继承快照、非纯压缩、不含引导消息且仅含单条用户消息时返回 `(turn_id, message_id)`。
    ///
    /// 用户要求（AGY-003，2026-12-06）：点击“停止”后的最后一条消息必须仍可编辑。
    /// 2026-12-06 用隔离目录里的真实 agy 1.5.24 验证过：停止在生成中、停在工具调用中、发出后立即停止，
    /// 原生都已落盘该用户消息，官方 `/rewind` 面板能列出它并原位回退，回退后原生有效历史只剩此前各轮，可继续对话；
    /// 因此“中断轮次不可编辑”只是 Elves 自己的限制，不是 AGY 的限制。
    /// 必须保留的边界：只放行原生确认取消的 `interrupted`，且 `error` 为空——服务重启时把进行中轮次补记为
    /// `interrupted` 会同时写入 `error`，那种轮次原生是否已落盘用户消息未验证，继续拒绝；`failed` 同样未验证，继续拒绝。
    /// 目标是否真是原生末条消息仍由 `/rewind` 面板末条文本核对兜底，不一致时在回退前取消。
    /// 用户要求（2026-12-22）：保持 `ROWS = 40`，开放最近 `MAX_EDITABLE_TURNS`（7）条合规轮次编辑；
    /// 实测 Windows `agy 1.6.2`（`COLS = 160`）下 `/rewind` 末页固定显示 `floor((40 - 8) / 4) = 8` 项（7 条消息 + `> (current)`），免翻页。
    /// 须与 `rewind_tui.rs` 的 `ROWS` 联动核对。
    pub(super) const MAX_EDITABLE_TURNS: usize = 7;

    /// 判断轮次是否属于“已结算且含 ≥ 2 条已确认（非 `pendingSteering`）用户消息”的待拆轮形态。
    pub(super) fn has_splittable_steered_turn(turn: &Value) -> bool {
        if turn["status"] == "inProgress" {
            return false;
        }
        let Some(items) = turn["items"].as_array() else {
            return false;
        };
        let mut confirmed_users = 0usize;
        for item in items {
            if item["type"] == "userMessage" && item["pendingSteering"] != true {
                confirmed_users += 1;
                if confirmed_users >= 2 {
                    return true;
                }
            }
        }
        false
    }

    /// 提取轮次中第一条原始用户消息的可读文本（供多条 `/rewind` 的邻域消歧指纹使用）。
    pub(super) fn extract_turn_user_text(turn: &Value) -> Option<String> {
        let user = turn["items"]
            .as_array()?
            .iter()
            .find(|item| item["type"] == "userMessage")?;
        let text = user["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|part| part["type"] == "text")
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        Some(text)
    }

    /// 方案 B（2026-12-22）：将已结算轮次中已确认落盘（非 `pendingSteering`）的后续引导 `userMessage`
    /// 按原生 `USER_INPUT` 边界拆分为独立轮次，保证每轮仅含单条原始用户消息并可独立经 `/rewind` 编辑。
    /// 未命中拆分条件时返回 `None`（普通单用户轮次零分配）。
    pub(super) fn split_settled_turn_at_steered_users(turn: &Value) -> Option<Vec<Value>> {
        if !Self::has_splittable_steered_turn(turn) {
            return None;
        }
        let items = turn["items"].as_array()?;
        let orig_turn_id = turn["id"].as_str().unwrap_or("");
        let mut split_points: Vec<usize> = Vec::new();
        let mut saw_first_confirmed = false;
        for (idx, item) in items.iter().enumerate() {
            if item["type"] == "userMessage" && item["pendingSteering"] != true {
                if saw_first_confirmed {
                    split_points.push(idx);
                } else {
                    saw_first_confirmed = true;
                }
            }
        }
        if split_points.is_empty() {
            return None;
        }
        let mut bounds = Vec::with_capacity(split_points.len() + 2);
        bounds.push(0usize);
        bounds.extend(split_points);
        bounds.push(items.len());
        let seg_count = bounds.len() - 1;
        let mut result = Vec::with_capacity(seg_count);
        for seg_idx in 0..seg_count {
            let start = bounds[seg_idx];
            let end = bounds[seg_idx + 1];
            let is_first = seg_idx == 0;
            let is_last = seg_idx + 1 == seg_count;
            let seg_items = items[start..end].to_vec();
            let first_user = &seg_items[0];
            let seg_started_at = if is_first {
                turn.get("turnStartedAtMs")
                    .or_else(|| turn.get("startedAtMs"))
                    .or_else(|| first_user.get("sentAtMs"))
                    .cloned()
                    .unwrap_or(Value::Null)
            } else {
                first_user.get("sentAtMs").cloned().unwrap_or(Value::Null)
            };
            let seg_id = if is_first {
                orig_turn_id.to_owned()
            } else {
                let client_id = first_user["clientId"].as_str().filter(|s| !s.is_empty());
                if let Some(cid) = client_id {
                    format!("{orig_turn_id}-steer-turn-{cid}")
                } else {
                    let item_id = first_user["id"].as_str().unwrap_or("steer");
                    format!("{item_id}-turn")
                }
            };
            let mut seg = if is_last {
                let mut cloned = turn.clone();
                if let Some(obj) = cloned.as_object_mut() {
                    obj.insert("id".into(), json!(seg_id));
                    obj.insert("items".into(), Value::Array(seg_items));
                    obj.insert("turnStartedAtMs".into(), seg_started_at.clone());
                    obj.insert("startedAtMs".into(), seg_started_at);
                }
                cloned
            } else {
                let next_started = items[end].get("sentAtMs").cloned().unwrap_or(Value::Null);
                let completed_at = if !next_started.is_null() {
                    next_started
                } else {
                    seg_items
                        .iter()
                        .rev()
                        .find_map(|it| {
                            it.get("completedAtMs")
                                .or_else(|| it.get("sentAtMs"))
                                .filter(|v| !v.is_null())
                                .cloned()
                        })
                        .unwrap_or_else(|| seg_started_at.clone())
                };
                json!({
                    "id": seg_id,
                    "status": "completed",
                    "startedAtMs": seg_started_at.clone(),
                    "turnStartedAtMs": seg_started_at,
                    "completedAt": completed_at.clone(),
                    "turnCompletedAtMs": completed_at,
                    "items": seg_items,
                })
            };
            let mut tm = TurnMut::new(&mut seg);
            tm.set_pending_prompts(0);
            // 清理旧的硬编码 editable: false，展示层按最新滑窗动态投影。
            tm.clear_pending_user_item();
            result.push(seg);
        }
        Some(result)
    }

    pub(super) fn split_steered_turns_in_shared(turns: &mut SharedTurns) -> bool {
        let needs_split = turns.iter().any(Self::has_splittable_steered_turn);
        if !needs_split {
            return false;
        }
        let mut next: Vec<Value> = Vec::with_capacity(turns.len() + 2);
        for turn in turns.iter() {
            if let Some(parts) = Self::split_settled_turn_at_steered_users(turn) {
                next.extend(parts);
            } else {
                next.push(turn.clone());
            }
        }
        *turns = next.into();
        true
    }

    /// 判定某轮是否属于原生 `/rewind` 会列出的真实用户轮次（排除纯压缩轮次和无用户消息的系统轮次）。
    pub(super) fn is_rewindable_user_turn(turn: &Value) -> bool {
        !turn["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("agy-compact-turn-"))
            && turn["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|it| it["type"] == "userMessage"))
    }

    /// 构造多条 `/rewind` 闭环校验所需的 `TargetSpec`（预期倒序位置仅计真实用户轮次，并附前后邻域文本指纹）。
    pub(super) fn build_rewind_target_spec(
        &self,
        target_idx: usize,
        original_text: &str,
    ) -> rewind_tui::TargetSpec {
        let expected_offset = self.turns[target_idx..]
            .iter()
            .filter(|turn| Self::is_rewindable_user_turn(turn))
            .count()
            .max(1);
        let older_text = (0..target_idx)
            .rev()
            .find(|&idx| Self::is_rewindable_user_turn(&self.turns[idx]))
            .and_then(|idx| Self::extract_turn_user_text(&self.turns[idx]));
        let newer_text = (target_idx + 1..self.turns.len())
            .find(|&idx| Self::is_rewindable_user_turn(&self.turns[idx]))
            .and_then(|idx| Self::extract_turn_user_text(&self.turns[idx]));
        rewind_tui::TargetSpec::new(
            original_text,
            expected_offset,
            older_text.as_deref(),
            newer_text.as_deref(),
        )
    }

    /// 在末尾 `MAX_EDITABLE_TURNS` 窗口内按 `(turn_id, message_id)` 定位合规可编辑轮次索引。
    pub(super) fn editable_turn_target_at(&self, turn_id: &str, message_id: &str) -> Option<usize> {
        if !self.editable_window_open() {
            return None;
        }
        let len = self.turns.len();
        let start = len.saturating_sub(Self::MAX_EDITABLE_TURNS);
        for idx in (start..len).rev() {
            if let Some((t_id, m_id)) = self.editable_last_message_from_turn(idx, &self.turns[idx])
                && t_id == turn_id
                && m_id == message_id
            {
                return Some(idx);
            }
        }
        None
    }

    pub(super) fn editable_window_open(&self) -> bool {
        !(self.deleted
            || self.is_side()
            || self.native_id.is_empty()
            || (self.discovered && !self.history_loaded)
            || self.active()
            || self.compacting()
            || crate::queue_input::has_unconfirmed_message_state(
                self.remote_queue.messages.iter().map(|m| m.state.as_str()),
            ))
    }

    pub(super) fn editable_last_message(&self) -> Option<(String, String)> {
        let last_idx = self.turns.len().checked_sub(1)?;
        let last = self.turns.get(last_idx)?;
        self.editable_last_message_from_turn(last_idx, last)
    }

    /// 仅在尾部 `MAX_EDITABLE_TURNS`（7）窗口内收集全部合规可编辑目标，保持 O(7) 常量开销。
    pub(super) fn editable_turn_targets(&self) -> Vec<(String, String)> {
        if !self.editable_window_open() {
            return Vec::new();
        }
        let len = self.turns.len();
        let start = len.saturating_sub(Self::MAX_EDITABLE_TURNS);
        let mut out = Vec::with_capacity(len - start);
        for idx in start..len {
            if let Some(pair) = self.editable_last_message_from_turn(idx, &self.turns[idx]) {
                out.push(pair);
            }
        }
        out
    }

    /// 按显式 `total_turns` 与轮次索引检查该轮是否落入末尾 `MAX_EDITABLE_TURNS` 窗口并满足单轮编辑门禁。
    pub(super) fn editable_message_for_turn_at(
        &self,
        total_turns: usize,
        turn_idx: usize,
        turn: &Value,
    ) -> Option<(String, String)> {
        if turn_idx.saturating_add(Self::MAX_EDITABLE_TURNS) < total_turns {
            return None;
        }
        self.editable_last_message_from_turn(turn_idx, turn)
    }

    /// 按显式传入的轮次计算可编辑目标（供 SQLite 主读路径在不唤醒冷会话 `OnceLock` 的前提下复用同一判定）。
    pub(super) fn editable_last_message_from_turn(
        &self,
        last_idx: usize,
        last: &Value,
    ) -> Option<(String, String)> {
        if !self.editable_window_open() {
            return None;
        }
        if !matches!(last["status"].as_str(), Some("completed" | "interrupted"))
            || !last["error"].is_null()
            || turn_ended_with_acp_error_key(last, last_idx).is_some()
            || TurnRef::new(last).has_pending_user_item()
            || TurnRef::new(last).pending_prompts() > 0
            || TurnRef::new(last).agy_inherited_history()
            || TurnRef::new(last).rejected_input_id().is_some()
            || last["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("agy-compact-turn-"))
        {
            return None;
        }
        let items = last["items"].as_array()?;
        if items.iter().any(|i| i["type"] == "steeringUserMessage") {
            return None;
        }
        let mut user_items = items.iter().filter(|i| i["type"] == "userMessage");
        let only_user = user_items.next()?;
        if user_items.next().is_some() {
            return None;
        }
        let turn_id = last["id"].as_str()?.trim();
        let message_id = only_user["id"].as_str()?.trim();
        if turn_id.is_empty() || message_id.is_empty() {
            return None;
        }
        Some((turn_id.to_owned(), message_id.to_owned()))
    }

    pub(super) fn displayed_turn(&self, turn: &Value) -> Value {
        self.displayed_turn_with_edit(turn, true)
    }

    pub(super) fn displayed_turn_with_edit(&self, turn: &Value, allow_edit: bool) -> Value {
        let mut value = turn.clone();
        let editable_targets = if allow_edit {
            self.editable_turn_targets()
        } else {
            Vec::new()
        };
        super::project_antigravity_displayed_turn_with_edit(
            &self.id,
            &self.native_id,
            &mut value,
            &editable_targets,
        );
        value
    }

    #[cfg(test)]
    pub(super) fn sync_local_turns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
    ) -> SyncLocalTurnsOutcome {
        self.sync_local_turns_with_spawns(turns, checkpoints, &[], &[])
    }

    /// 把原生转录投影同步进已保存的轮次。`rewound` 为解析器确认的、被官方 `/rewind` 截掉的失效分支轮次。
    pub(super) fn sync_local_turns_with_spawns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
        subagent_spawns: &[subagents::SubagentSpawnCandidate],
        rewound: &[Value],
    ) -> SyncLocalTurnsOutcome {
        let reverted = self.retire_rewound_turns(&turns, rewound);
        let mut outcome = self.merge_local_turns(turns, checkpoints, subagent_spawns);
        if reverted {
            // 已移除的旧轮次让视图发生变化，即使尾部合并无增量也要让调用方落盘、广播并释放过期的空闲连接。
            outcome.tail_changed = true;
            outcome.reverted = true;
        }
        outcome
    }

    /// 收集当前已加载 `turns` 中仍然存在的所有条目 ID（含 `items` 与 `_pendingUserItem`）。
    fn collect_present_turn_item_ids(&self) -> HashSet<String> {
        let mut present = HashSet::new();
        for turn in self.turns.iter() {
            for item in turn["items"].as_array().into_iter().flatten() {
                if let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) {
                    present.insert(id.to_owned());
                }
            }
            if let Some(id) = TurnRef::new(turn)
                .pending_user_item()
                .and_then(|item| item["id"].as_str())
                .filter(|s| !s.is_empty())
            {
                present.insert(id.to_owned());
            }
        }
        present
    }

    /// 阶段 0.6 返工 T3：截断或外部回退轮次后清理已不在 `turns` 中的 `confirmed_input_steps` 与
    /// `pending_steering_records`，避免官方 `/rewind` 复用旧 `step_index` 时被已删消息占用的步号误跳过。
    pub(super) fn retain_input_tracking_for_turns(&mut self) {
        if !self.turns.is_loaded()
            || (self.confirmed_input_steps.is_empty() && self.pending_steering_records.is_empty())
        {
            return;
        }
        let present = self.collect_present_turn_item_ids();
        self.confirmed_input_steps
            .retain(|item_id, _| present.contains(item_id));
        self.pending_steering_records
            .retain(|item_id, _| present.contains(item_id));
    }

    /// 返回当前仍归属于会话现存轮次条目的原生 `step_index` 集合：
    /// 若 `turns` 已加载，仅计入仍在 `turns` 中的条目（防止历史存档残留的已回退步号误跳过 `/rewind` 复用的新步号）。
    pub(super) fn claimed_input_steps(&self) -> HashSet<u64> {
        if self.confirmed_input_steps.is_empty() {
            return HashSet::new();
        }
        if !self.turns.is_loaded() {
            return self.confirmed_input_steps.values().copied().collect();
        }
        let present = self.collect_present_turn_item_ids();
        self.confirmed_input_steps
            .iter()
            .filter(|(item_id, _)| present.contains(*item_id))
            .map(|(_, &step)| step)
            .collect()
    }

    /// 阶段 0.6 返工 T4：判断指定轮次（或整个会话）是否已有原生转录应已建盘的证据：
    /// 1) 该会话确认过任何一条用户输入（现存 `confirmed_input_steps` 非空）；或
    /// 2) 对应轮次（含拆出的引导子轮次）的 `items` 里存在任何非 `userMessage` 条目（模型输出/思考/工具步骤）。
    /// 任一成立时，原生记录文件暂时找不到必须视为读失败并保持待生效继续重试，不得当作“完整读完且无此条”。
    pub(super) fn expect_existing_transcript_for_turn(&self, turn_id: Option<&str>) -> bool {
        if !self.claimed_input_steps().is_empty() {
            return true;
        }
        let split_prefix = turn_id.map(|want| format!("{want}-steer-turn-"));
        self.turns.iter().any(|turn| {
            let tid = turn["id"].as_str().unwrap_or_default();
            let matches_turn = match (turn_id, split_prefix.as_deref()) {
                (None, _) => true,
                (Some(want), Some(prefix)) => {
                    tid == want
                        || tid.starts_with(prefix)
                        || turn["items"].as_array().into_iter().flatten().any(|item| {
                            item["turnId"].as_str() == Some(want)
                                || item["id"].as_str().is_some_and(|iid| {
                                    self.pending_steering_records
                                        .get(iid)
                                        .is_some_and(|r| r.turn_id == want)
                                })
                        })
                }
                _ => false,
            };
            matches_turn
                && turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|item| item["type"] != "userMessage")
        })
    }

    /// AGY-008 用户要求：外部 CLI 执行官方 `/rewind` 并重新发送后，Elves 此前已展示的被回退消息必须随之消失
    /// （与 Claude 外部回退一致），不得继续留在正文里。
    /// 只有解析器从转录里亲自确认被截掉的轮次才会被移除：已保存轮次须在失效分支中按文本与时间窗口命中，
    /// 且在生效分支中没有命中；正在执行的轮次与编辑历史继承轮次一律保留。回退后历史头改为新的唯一值，
    /// 使依赖旧历史头的并发编辑、续聊校验自然失败，而不是在旧视图上继续写入。
    pub(super) fn retire_rewound_turns(&mut self, active: &[Value], rewound: &[Value]) -> bool {
        if rewound.is_empty() || self.turns.is_empty() {
            return false;
        }
        let running = self
            .active_turn_id
            .clone()
            .or_else(|| self.passive_wakeup.turn_id().map(str::to_owned));
        let before = self.turns.len();
        self.turns.retain(|saved| {
            let protected = is_inherited_turn(saved)
                || saved["id"]
                    .as_str()
                    .is_some_and(|id| running.as_deref() == Some(id));
            protected
                || match_saved_turn_by_content(saved, rewound).is_none()
                || match_saved_turn_by_content(saved, active).is_some()
        });
        if self.turns.len() == before {
            return false;
        }
        // 外部回退后 step_index 可能倒退，同步清理已移除轮次的步号与待生效引导记录，并重置 observed_usage_step 避免上下文环被旧高位步号永久锁死。
        self.retain_input_tracking_for_turns();
        self.observed_usage_step = None;
        self.context_updated_at_ms = 0;
        self.edit_history_head = format!("agy-head-{}", uuid::Uuid::new_v4());
        true
    }

    pub(super) fn is_side(&self) -> bool {
        self.side.is_some()
    }

    pub(super) fn is_closed_side(&self) -> bool {
        self.side.as_ref().is_some_and(|s| s.closed)
    }

    pub(super) fn side_parent_id(&self) -> Option<&str> {
        self.side.as_ref().map(|s| s.parent_id.as_str())
    }

    pub(super) fn side_ephemeral(&self) -> Option<bool> {
        self.side.as_ref().map(|s| s.ephemeral)
    }

    pub(super) fn merge_local_turns(
        &mut self,
        turns: Vec<Value>,
        checkpoints: &[checkpoints::Checkpoint],
        subagent_spawns: &[subagents::SubagentSpawnCandidate],
    ) -> SyncLocalTurnsOutcome {
        let turns = if let Some(side) = self.side.as_mut() {
            let (cleaned, saw_boundary) = sides::sanitize_side_local_turns(side, turns);
            if saw_boundary {
                side.boundary_injected = true;
            }
            cleaned
        } else {
            turns
        };
        // 用户要求 Elves 托管会话在外部 CLI 接续执行后能同步最新对话，同时不能覆盖托管轮次
        // 已保存的最终原生错误、已确认正文及手动 `/compact` 实测耗时与指定模型：
        // - 空会话或尚未在 Elves 接续执行（无 `agy-turn-` / `agy-compact-turn-` 且无历史编辑继承）
        //   的外部发现会话，仍整段采用本地转录；
        // - 已托管或含继承历史的会话保留受保护前缀（至最后一个非 `agy-local-` 轮次），
        //   仅对前缀回填用量/后台任务/检查点，再将转录尾部严格晚于前缀的外部轮次增量同步到末尾。
        let replace_all_from_local =
            |conv: &mut Self, next_turns: Vec<Value>| -> SyncLocalTurnsOutcome {
                let tail_changed = conv.turns != next_turns;
                let latest_external_at_ms = latest_external_turns_ms(&next_turns);
                conv.turns = next_turns.into();
                conv.retain_input_tracking_for_turns();
                if tail_changed {
                    conv.edit_history_head = format!("agy-head-{}", conv.turns.len());
                }
                SyncLocalTurnsOutcome {
                    tail_changed,
                    task_view_changed: false,
                    latest_external_at_ms,
                    reverted: false,
                }
            };
        let has_managed_turn = self.turns.iter().any(is_managed_turn);
        let has_inherited_turn = self.turns.iter().any(is_inherited_turn);
        if self.turns.is_empty() || (self.discovered && !has_managed_turn && !has_inherited_turn) {
            return replace_all_from_local(self, turns);
        }
        let protected_len = self
            .turns
            .iter()
            .rposition(|turn| !is_local_turn(turn) || is_inherited_turn(turn))
            .map_or(0, |idx| idx + 1);
        if protected_len == 0 {
            if turns.is_empty() {
                return SyncLocalTurnsOutcome::default();
            }
            return replace_all_from_local(self, turns);
        }
        // 只对受保护前缀中属于当前会话自身（跳过 `_agyInheritedHistory` 继承历史）的轮次回填统计、
        // 后台命令终态、历史 ask_question 问答气泡、托管子智能体卡片身份与自动压缩标记；
        // 防止分支会话新增的独立 transcript.jsonl 误匹配并污染继承自源会话的历史轮次。
        let own_prefix_start = self.turns[..protected_len]
            .iter()
            .rposition(|turn| is_inherited_turn(turn))
            .map_or(0, |idx| idx + 1);
        let mut task_view_changed = false;
        let mut prefix_backfilled = false;
        if own_prefix_start < protected_len {
            let own_prefix = &mut self.turns.tracked_arcs_mut()[own_prefix_start..protected_len];
            // AGY-016：先对服务重启/中断导致内容残缺的托管轮次按用户消息指纹保序回填缺失思考、工具与公开回复，
            // 再执行用量、分叉锚点、问答、子代理、后台任务、波次边界与检查点同步，避免先同步时遗漏新补回条目。
            if backfill_interrupted_managed_turns_from_transcript(own_prefix, &turns) {
                prefix_backfilled = true;
                task_view_changed = true;
            }
            sync_turn_usage_from_transcript(own_prefix, &turns);
            sync_turn_fork_message_ids_from_transcript(own_prefix, &turns);
            sync_turn_question_answers_from_transcript(own_prefix, &turns);
            subagents::sync_managed_turns_from_transcript(
                &self.native_id,
                own_prefix,
                &turns,
                subagent_spawns,
                self.active_turn_id
                    .as_deref()
                    .or(self.passive_wakeup.turn_id()),
            );
            task_view_changed |= task_notices::merge_managed(own_prefix, &turns);
            if sync_turn_wave_boundaries_from_transcript(own_prefix, &turns) {
                task_view_changed = true;
            }
            checkpoints::merge(own_prefix, checkpoints);
        }
        if prefix_backfilled {
            self.edit_history_head =
                format!("agy-head-{}-{}", self.turns.len(), uuid::Uuid::new_v4());
        }

        let Some(tail_start) = find_external_tail_start(&self.turns[..protected_len], &turns)
        else {
            return SyncLocalTurnsOutcome {
                tail_changed: prefix_backfilled,
                task_view_changed,
                ..Default::default()
            };
        };
        let new_tail = &turns[tail_start..];
        let existing_tail = &self.turns[protected_len..];
        let tail_equal = existing_tail.len() == new_tail.len()
            && existing_tail
                .iter()
                .zip(new_tail.iter())
                .all(|(old, new)| old.as_ref() == new);
        if new_tail.is_empty() || new_tail.len() < existing_tail.len() || tail_equal {
            return SyncLocalTurnsOutcome {
                tail_changed: prefix_backfilled,
                task_view_changed,
                ..Default::default()
            };
        }
        let tail_ids_changed = existing_tail.len() != new_tail.len()
            || existing_tail
                .iter()
                .zip(new_tail.iter())
                .any(|(old, new)| old["id"] != new["id"]);
        let latest_external_at_ms = latest_external_turns_ms(new_tail);
        self.turns.truncate(protected_len);
        self.turns.extend_from_slice(new_tail);
        self.retain_input_tracking_for_turns();
        if tail_ids_changed {
            let tail_suffix = new_tail
                .last()
                .and_then(|turn| turn["id"].as_str())
                .unwrap_or("ext");
            self.edit_history_head = format!("agy-head-{}-{tail_suffix}", self.turns.len());
        }
        SyncLocalTurnsOutcome {
            tail_changed: true,
            task_view_changed,
            latest_external_at_ms,
            reverted: false,
        }
    }

    pub(super) fn view(
        &self,
        has_waiting_request: bool,
        queue_epoch: &str,
        configured_context_window: Option<u64>,
        catalog_supports_goal: Option<bool>,
    ) -> Value {
        self.view_with_capabilities(
            has_waiting_request,
            queue_epoch,
            configured_context_window,
            catalog_supports_goal,
            None,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn view_with_capabilities(
        &self,
        has_waiting_request: bool,
        queue_epoch: &str,
        configured_context_window: Option<u64>,
        catalog_supports_goal: Option<bool>,
        catalog_supports_fork: Option<bool>,
        catalog_supports_fork_history: Option<bool>,
        catalog_supports_side: Option<bool>,
    ) -> Value {
        let instance_id = self.config.instance_id();
        let instance_label =
            crate::instances::label("antigravity", &self.config.distribution, &self.config.user);
        // 用户确认方案 A（2026-12-01）：Antigravity 目标能力须由 ACP available_commands_update 动态探测确认，
        // 且原生 agy acp 仅支持单轮 `/goal <objective>`，不支持暂停、恢复、编辑或清除，不能在宿主侧伪造。
        let known_goal_support = self.supports_native_goal.or(catalog_supports_goal);
        let supports_native_goal = known_goal_support.unwrap_or(false);
        // Antigravity 标准 ACP `session/fork`：按 `initialize` 宣告的 `sessionCapabilities.fork` 开放分支；
        // `agy >= 1.5.28` 通过 `_meta.jetbrains.air.fork.messageId` 进一步解锁历史任意轮次分叉（`forkHistory: true`）；
        // 实时实例级目录探测结果优先于单会话历史落盘值，确保升级 CLI 后立即生效。
        let known_fork_support = catalog_supports_fork.or(self.supports_native_fork);
        let supports_native_fork =
            known_fork_support.unwrap_or(false) && !self.native_id.is_empty();
        let known_fork_history_support =
            catalog_supports_fork_history.or(self.supports_native_fork_history);
        let supports_native_fork_history =
            supports_native_fork && known_fork_history_support.unwrap_or(false) && !self.is_side();
        // 用户要求（2026-12-07）：Antigravity 侧边会话须同时依赖 `sessionCapabilities.fork` 与
        // `_meta.antigravity.systemPrompt.append`，仅主会话开放创建入口，侧边会话禁止嵌套。
        let known_side_support = catalog_supports_side.or(self.supports_native_side);
        let supports_native_side =
            known_side_support.unwrap_or(false) && !self.native_id.is_empty() && !self.is_side();
        let editable_targets = if has_waiting_request || self.is_side() || !self.turns.is_loaded() {
            Vec::new()
        } else {
            self.editable_turn_targets()
        };
        let editable_last = if has_waiting_request || self.is_side() || !self.turns.is_loaded() {
            None
        } else {
            self.editable_last_message()
        };
        let capabilities = json!({
            "sideThreads": supports_native_side,
            "subagents": true,
            "goalComposer": supports_native_goal,
            "goalPause": false,
            "goalResume": false,
            "goalClear": false,
            "goalEdit": false,
            // 用户要求（2026-12-22）：保持 ROWS = 40，开放最近 MAX_EDITABLE_TURNS（7）条合规轮次经官方 `/rewind` 编辑
            // （免翻页）；messageEditHistory 设为 true 以按各条 messageMetadata.editable 开放最近 7 条，更早轮次仍保持 false。
            // messageEditRevertsFiles 为 true 以在前端按钮行左侧提示会回退文件。
            "messageEdit": true,
            "messageEditHistory": true,
            "messageEditRevertsFiles": true,
            "messageEditModelSettings": true,
            "queue": true,
            "queueSendNow": true,
            "remoteQueue": true,
            "queueEditRecovery": true,
            "queuedImageEditing": true,
            "queuedDraftEditing": true,
            "queuedImageRemoval": true,
            "compact": true,
            "sessionPermissions": true,
            "forkThread": supports_native_fork,
            "forkHistory": supports_native_fork_history,
        });
        let active = self.active();
        let status = if has_waiting_request {
            // 用户要求审批与回复图标精准区分，未知类型不猜成审批；具体 activeFlags 由 apply_waiting_requests 按请求方法写入。
            json!({ "type": "waiting", "activeFlags": [] })
        } else if active {
            json!({ "type": "active" })
        } else {
            json!({ "type": "idle" })
        };
        // 用户要求三端会话列表状态图标一致（标题区已按 UI-001 去除状态图标）：从持久化末轮投影 lastTurnOutcome 与 priority.attentionState，
        // 使执行失败/触发流量限制在刷新侧栏或重启服务后仍持续显示红三角，新轮次开始后自动清除。
        // 已加载正文的会话实时计算；未加载的冷会话优先复用已建索引的持久化摘要（0 读盘）；
        // 仅当旧存档尚未建索引（decode_cached_outcome 为 None）时按需解引用正文，防止红三角消失或误清优先事项。
        let last_turn_outcome = if let Some(loaded) = self.turns.loaded_arc() {
            crate::service_history::latest_turn_outcome(&loaded, active)
        } else if active {
            Value::Null
        } else if let Some(cached) = decode_cached_outcome(&self.last_turn_outcome) {
            cached
        } else {
            crate::service_history::latest_turn_outcome(&self.turns, active)
        };
        let failed = crate::service_history::turn_outcome_is_failed(&last_turn_outcome);
        let priority = json!({
            "status": status,
            "active": active,
            "eligible": true,
            "attentionState": if has_waiting_request {
                "waiting"
            } else if active {
                "active"
            } else if failed {
                "error"
            } else if self.unread {
                "unread"
            } else {
                "idle"
            },
            "error": failed,
        });
        // 单轮运行态目标仅在当前轮次执行中展示；空闲或历史旧脏状态统一投影为 null。
        let active_goal = if active && !self.goal.is_null() && self.goal["status"] == "active" {
            turn_sync::normalize_active_antigravity_goal(&self.goal)
        } else {
            Value::Null
        };
        let queue = self.remote_queue.snapshot(&self.id, queue_epoch);
        let mut view = json!({
            "id": self.id,
            "nativeId": self.native_id,
            "backend": self.backend,
            "instanceId": instance_id,
            "instanceLabel": instance_label,
            "wslDistribution": if self.config.is_local() { Value::Null } else { json!(self.config.distribution) },
            "wslUser": if self.config.is_local() { Value::Null } else { json!(self.config.user) },
            "title": self.title,
            "cwd": self.cwd,
            "projectId": self.project_id,
            "model": self.model,
            "reasoningEffort": self.effort,
            "permissionMode": self.permission_mode,
            "permissionRevision": self.permission_revision,
            "permissionModes": json!(exposed_permission_modes(&self.available_modes)),
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "recencyAt": self.updated_at,
            "pinned": self.pinned,
            "hasUnreadTurn": self.unread && !active,
            "hostId": "local",
            "ephemeral": false,
            "status": status,
            "passiveActiveTurnId": self.passive_wakeup.turn_id,
            "passiveStartedAtMs": self.passive_wakeup.started_at_ms,
            "lastTurnOutcome": last_turn_outcome,
            "priority": priority,
            "editableMessage": editable_last.as_ref().map(|(turn_id, message_id)| json!({
                "turnId": turn_id,
                "messageId": message_id,
                "editable": true,
            })).unwrap_or(Value::Null),
            "editHistoryHead": if self.edit_history_head.is_empty() {
                Value::Null
            } else {
                json!(self.edit_history_head)
            },
            "messageEditReady": !editable_targets.is_empty(),
            "compaction": if self.compaction.is_object() {
                self.compaction.clone()
            } else {
                json!({ "state": "idle" })
            },
            "goal": active_goal,
            "tokenUsage": projection::apply_configured_context_window(
                &self.token_usage,
                &self.model,
                configured_context_window,
            ),
            "capabilities": capabilities,
            "queuedMessages": queue["queuedMessages"],
            "queuedEdits": queue["queuedEdits"],
            "queueEpoch": queue["queueEpoch"],
            "queueRevision": queue["queueRevision"],
            "queuePaused": queue["queuePaused"],
            "hasActiveQueue": self.remote_queue.has_active_queue(),
        });
        view["forkedFrom"] = self.forked_from.clone().unwrap_or(Value::Null);
        // 显式透传当前会话/工作区作用域的已确认能力（未探测时 goal/fork/side 为 null），供前端按项目/实例隔离判断。
        view["nativeCapabilities"] = json!({
            "goal": known_goal_support,
            "compact": true,
            "fork": known_fork_support,
            "forkHistory": known_fork_history_support,
            "side": known_side_support,
        });
        if let Some(side) = &self.side {
            sides::decorate_side_view(&mut view, side);
        }
        view
    }
}

/// 参与自动更新的实例：已识别可接入、在「设置 → 会话实例」里显式启用，且未开启「禁用自动升级」。
/// Antigravity 实例默认关闭，没启用或用户已禁用自动升级的实例不替用户自动更新。
pub(super) fn update_targets(
    instances: &[crate::instances::Instance],
    enabled: &[String],
    disabled_auto_update: &HashSet<String>,
) -> Vec<EnvConfig> {
    instances
        .iter()
        .filter(|instance| {
            crate::instances::is_ready_enabled_backend_instance(instance, "antigravity", enabled)
                && !disabled_auto_update.contains(&instance.id)
        })
        .map(|instance| EnvConfig {
            distribution: instance.distribution.clone(),
            user: instance.user.clone(),
            executable: instance.executable.clone(),
        })
        .collect()
}
