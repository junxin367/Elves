//! 会话内容、工作区文件/Diff 与原位整文件引用的单一真源校验、组装与旁路索引（OPT-011）。
//!
//! 用户定稿要求（2026-12-08）：
//! 1. 保持「引用在前、提问在后」零私有 XML 标签纯净自然 Markdown，对齐主流 App 与长上下文近因效应；
//! 2. 允许仅引用无提问直接发送（方案 B）；上限 5 条引用 / 单条 4,000 字 / 总引用 12,000 字，受全站 128 KiB UTF-8 兜底；
//! 3. 旁路索引复用 `harness.db` 既有表（`Domain::QuoteReferences`），只存 `< 1 KB` 轻量元数据与 0-based 行号区间，不重复存全文；
//! 4. 出口投影热路径（实时事件与持锁回执）只查内存 LRU 缓存、绝不同步查 SQLite；仅写入公开新字段 `quotedReferences` / `quotePromptText`，绝不覆写旧前端消费的 `displayText`；
//! 5. 仅当前工作区内相对路径允许带路径引用与原位整文件引用；项目外路径一概拒绝，防止远程设备路径泄漏。

use anyhow::{Context, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::{Arc, RwLock},
};

use crate::item_ref::{PayloadMapMut, PayloadMapRef, PayloadMut};
use crate::{ApiError, storage};

/// 用户定稿上限：单条消息顶部块级引用最多 5 条。
pub(crate) const MAX_QUOTES: usize = 5;
/// 用户要求（2026-12-09）：短内容引用直接内联在编辑信息正文中，长内容放顶部；单条消息行内短引用上限 10 条。
pub(crate) const MAX_INLINE_QUOTES: usize = 10;
/// 用户要求（2026-12-09）：单行且不超过 60 字符的无路径会话/代码短摘录归入编辑信息行内；超长、多行或带路径归入顶部。
pub(crate) const MAX_INLINE_QUOTE_CHARS: usize = 60;
/// 用户选择方案 A：行内 `@path` 提及单条消息提取上限（与前端 `composerDraft.fileMentions` 及 `queue_input::MAX_FILE_MENTIONS` 保持一致）。
pub(crate) const MAX_INLINE_WORKSPACE_MENTIONS: usize = 32;
/// 用户定稿上限：单条引用摘录最多 4,000 个 Unicode 字符。
pub(crate) const MAX_SINGLE_QUOTE_CHARS: usize = 4_000;
/// 用户定稿上限：单条消息全部引用摘录合计最多 12,000 个 Unicode 字符。
pub(crate) const MAX_TOTAL_QUOTE_CHARS: usize = 12_000;
/// 与全站消息上限对齐：组装后 UTF-8 字节数不得超过 128 KiB。
pub(crate) const MAX_ASSEMBLED_PROMPT_BYTES: usize = 128 * 1024;
/// 旁路轻量预览摘录上限（单行），确保单条消息旁路元数据 < 1 KB，不放大 DB 与回放缓存。
const MAX_PREVIEW_CHARS: usize = 120;
/// 进程内热读缓存最多保留最近活跃的 64 个会话，LRU 淘汰。
const MAX_CACHED_THREADS: usize = 64;
/// 单个会话最多保留最近 512 条带引用消息的旁路索引，超出淘汰最旧记录。
const MAX_ENTRIES_PER_THREAD: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotedReferenceInput {
    #[serde(default)]
    pub(crate) id: String,
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_thread_id: Option<String>,
    /// 新建会话跨项目保留工作区引用时记录的原项目 ID（后端按受信任项目根解析物理路径，绝不接受裸绝对路径）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line_end: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) file_kind: Option<String>,
    /// 引用归属位置：`"inline"` 表示短内容内联于正文；缺省或 `"top"` 表示置顶块级引用。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) placement: Option<String>,
    /// 仅 `placement == "inline"` 时有效：对应序列化 token 在 `pure_prompt` 中的 0-based Unicode 码点 `[start, end]` 区间。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_range: Option<[usize; 2]>,
    #[serde(default)]
    pub(crate) text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuoteSummary {
    pub(crate) id: String,
    pub(crate) kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_thread_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) source_project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) line_end: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) section: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) location: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) file_kind: Option<String>,
    /// 经工作区严格校验后为 Codex 附带原生 `UserInput::Mention` 时记录的真实规范化路径，
    /// 作为后端编辑剥离与前端去重共享的单一真源（避免 Git 子目录/软链接词法拼接失配）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) resolved_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) placement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_range: Option<[usize; 2]>,
    pub(crate) preview: String,
    #[serde(default)]
    pub(crate) line_range: [usize; 2],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessageQuoteEntry {
    pub(crate) hash: String,
    /// 句首 `/skill` 首词与后续正文之间的非常规空白（如 `\n`、`\t` 或多空格）被 Claude 原生规整为单个空格后的内容哈希。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) collapsed_hash: Option<String>,
    /// 记录原始首词分隔空白，供命中 `collapsed_hash` 时无损还原原文与前端行号偏移。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) collapsed_separator: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) client_user_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) prompt_line_range: Option<[usize; 2]>,
    pub(crate) quotes: Vec<QuoteSummary>,
    pub(crate) updated_at_ms: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadQuoteBucket {
    #[serde(default)]
    thread_id: String,
    #[serde(default)]
    entries: Vec<MessageQuoteEntry>,
    #[serde(default)]
    updated_at_ms: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct AssembledMessage {
    pub(crate) assembled_prompt: String,
    pub(crate) pure_prompt: String,
    pub(crate) quotes: Vec<QuotedReferenceInput>,
    pub(crate) entry: MessageQuoteEntry,
    /// `(显示名, 工作区相对路径, 是否为目录, 来源项目 ID)`，已按 `(来源项目 ID, 相对路径)` 去重。
    pub(crate) workspace_file_paths: Vec<(String, String, bool, Option<String>)>,
}

impl AssembledMessage {
    /// 将 Codex 实际解析并写入原生 `UserInput::Mention` 的物理路径回填至 `QuoteSummary.resolved_path`，
    /// 使编辑剥离与前端气泡去重共享同一份已核验真源；
    /// 跨项目作用域版优先按 `(source_project_id, path)` 命中，未命中时退回 `(None, path)`。
    pub(crate) fn attach_resolved_workspace_paths_scoped(
        &mut self,
        resolved: &HashMap<(Option<String>, String), String>,
    ) {
        if resolved.is_empty() {
            return;
        }
        for summary in &mut self.entry.quotes {
            if summary.kind == "workspaceFile"
                && let Some(rel) = summary.path.as_deref()
                && let Some(full) = resolved
                    .get(&(summary.source_project_id.clone(), rel.to_owned()))
                    .or_else(|| resolved.get(&(None, rel.to_owned())))
            {
                summary.resolved_path = Some(full.clone());
            }
        }
    }
}

#[derive(Clone, Debug)]
struct PendingQuoteEntry {
    /// `None` 表示 `create` 尚未分配 `thread_id`；`Some(tid)` 表示绑定到已有会话的在途请求。
    thread_id: Option<String>,
    entry: MessageQuoteEntry,
}

#[derive(Clone, Copy)]
enum PendingThreadMatch<'a> {
    Exact(&'a str),
    Unassigned,
    AnyOrExact(&'a str),
}

fn pending_entry_matches(
    pending: &PendingQuoteEntry,
    target_digest: &str,
    thread_match: PendingThreadMatch<'_>,
    use_collapsed_hash: bool,
) -> bool {
    let hash_matches = if use_collapsed_hash {
        pending.entry.collapsed_hash.as_deref() == Some(target_digest)
    } else {
        pending.entry.hash == target_digest
    };
    if !hash_matches {
        return false;
    }
    match thread_match {
        PendingThreadMatch::Exact(tid) => pending.thread_id.as_deref() == Some(tid),
        PendingThreadMatch::Unassigned => pending.thread_id.is_none(),
        PendingThreadMatch::AnyOrExact(tid) => {
            pending.thread_id.as_deref().is_none_or(|id| id == tid)
        }
    }
}

#[derive(Default)]
struct CacheState {
    buckets: HashMap<String, ThreadQuoteBucket>,
    order: VecDeque<String>,
    /// 在途写请求（`create`/`send`/`editMessage`/`editQueued`）派发前按 key 暂存的旁路索引，
    /// 消除实时事件早于命令响应返回的竞态，同时避免请求失败时误落盘。
    pending: HashMap<String, PendingQuoteEntry>,
    pending_order: VecDeque<String>,
}

impl CacheState {
    fn touch(&mut self, thread_id: &str) {
        if let Some(pos) = self.order.iter().position(|id| id == thread_id) {
            self.order.remove(pos);
        }
        self.order.push_back(thread_id.to_owned());
        while self.order.len() > MAX_CACHED_THREADS {
            if let Some(evicted) = self.order.pop_front() {
                self.buckets.remove(&evicted);
            }
        }
    }

    fn insert(&mut self, thread_id: String, bucket: ThreadQuoteBucket) {
        self.buckets.insert(thread_id.clone(), bucket);
        self.touch(&thread_id);
    }

    fn remove(&mut self, thread_id: &str) {
        self.buckets.remove(thread_id);
        if let Some(pos) = self.order.iter().position(|id| id == thread_id) {
            self.order.remove(pos);
        }
    }

    fn stage_pending(&mut self, key: String, thread_id: Option<String>, entry: MessageQuoteEntry) {
        self.pending
            .insert(key.clone(), PendingQuoteEntry { thread_id, entry });
        if let Some(pos) = self.pending_order.iter().position(|id| id == &key) {
            self.pending_order.remove(pos);
        }
        self.pending_order.push_back(key);
        while self.pending_order.len() > MAX_CACHED_THREADS {
            if let Some(evicted) = self.pending_order.pop_front() {
                self.pending.remove(&evicted);
            }
        }
    }

    fn take_pending(&mut self, key: &str) -> Option<MessageQuoteEntry> {
        if let Some(pos) = self.pending_order.iter().position(|id| id == key) {
            self.pending_order.remove(pos);
        }
        self.pending.remove(key).map(|item| item.entry)
    }

    fn lookup_entry_for_attach(
        &self,
        thread_id: &str,
        client_id: Option<&str>,
        target_digest: &str,
        use_collapsed_hash: bool,
    ) -> Option<MessageQuoteEntry> {
        let bucket_known = self.buckets.contains_key(thread_id);
        if let Some(entry) = self.buckets.get(thread_id).and_then(|bucket| {
            find_matching_entry(
                &bucket.entries,
                client_id,
                target_digest,
                use_collapsed_hash,
            )
        }) {
            return Some(entry.clone());
        }
        if let Some(cid) = client_id
            && let Some(pending) = self.pending.get(cid)
            && pending_entry_matches(
                pending,
                target_digest,
                PendingThreadMatch::AnyOrExact(thread_id),
                use_collapsed_hash,
            )
        {
            return Some(pending.entry.clone());
        }
        if let Some(pending) = self.pending.values().find(|pending| {
            pending_entry_matches(
                pending,
                target_digest,
                PendingThreadMatch::Exact(thread_id),
                use_collapsed_hash,
            )
        }) {
            return Some(pending.entry.clone());
        }
        if !bucket_known
            && let Some(pending) = self.pending.values().find(|pending| {
                pending_entry_matches(
                    pending,
                    target_digest,
                    PendingThreadMatch::Unassigned,
                    use_collapsed_hash,
                )
            })
        {
            // 仅允许对尚未落桶的新建会话按 `thread_id: None` 兜底，绝不跨已存在的老会话误绑。
            return Some(pending.entry.clone());
        }
        None
    }
}

#[derive(Clone)]
pub(crate) struct QuoteStore {
    storage: storage::Database,
    cache: Arc<RwLock<CacheState>>,
}

impl QuoteStore {
    pub(crate) fn new(storage: storage::Database) -> Self {
        Self {
            storage,
            cache: Arc::new(RwLock::new(CacheState::default())),
        }
    }

    /// 检查目标会话是否已预热到内存缓存（纯内存只读，不阻塞）。
    pub(crate) fn is_thread_loaded(&self, thread_id: &str) -> bool {
        if thread_id.is_empty() {
            return false;
        }
        let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
        cache.buckets.contains_key(thread_id)
    }

    /// 供服务启动后在 blocking 池一次性预热最近活跃的会话旁路索引（最多 `MAX_CACHED_THREADS` 条），
    /// 避免重启后未打开历史即自动派发持久化队列项时首次事件漏投影。
    pub(crate) fn warmup_recent(&self) {
        let Ok(Some(Value::Object(map))) = self.storage.read(storage::Domain::QuoteReferences)
        else {
            return;
        };
        let mut buckets: Vec<(String, ThreadQuoteBucket)> = map
            .into_iter()
            .filter_map(|(key, val)| {
                if key.is_empty() {
                    return None;
                }
                let mut bucket = serde_json::from_value::<ThreadQuoteBucket>(val).ok()?;
                if bucket.entries.is_empty() {
                    return None;
                }
                if bucket.thread_id.is_empty() {
                    bucket.thread_id = key.clone();
                }
                Some((key, bucket))
            })
            .collect();
        buckets.sort_by_key(|(_, bucket)| bucket.updated_at_ms);
        let skip = buckets.len().saturating_sub(MAX_CACHED_THREADS);
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        for (key, bucket) in buckets.into_iter().skip(skip) {
            if !cache.buckets.contains_key(&key) {
                cache.insert(key, bucket);
            }
        }
    }

    /// 检查目标会话是否已存在任意旁路引用条目（供 `forkThread` 快速跳过无引用会话的额外历史分页）。
    pub(crate) fn has_entries(&self, thread_id: &str) -> bool {
        if thread_id.is_empty() {
            return false;
        }
        self.ensure_thread_loaded(thread_id);
        let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
        cache
            .buckets
            .get(thread_id)
            .is_some_and(|bucket| !bucket.entries.is_empty())
    }

    /// 收集该会话历史引用中登记的工作区整文件目标（返回 `(已落盘真实路径, 尚无真实路径的相对路径兜底)`），
    /// 供 Codex `editMessage` 直接按单源 `resolved_path` 剥离旧 mention，并兼容老记录相对路径兜底。
    pub(crate) fn workspace_file_targets_for_thread(
        &self,
        thread_id: &str,
    ) -> (Vec<String>, Vec<String>) {
        if thread_id.is_empty() {
            return (Vec::new(), Vec::new());
        }
        self.ensure_thread_loaded(thread_id);
        let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
        let Some(bucket) = cache.buckets.get(thread_id) else {
            return (Vec::new(), Vec::new());
        };
        let mut seen_resolved = HashSet::new();
        let mut seen_rel = HashSet::new();
        let mut resolved_out = Vec::new();
        let mut rel_out = Vec::new();
        for entry in &bucket.entries {
            for quote in &entry.quotes {
                if quote.kind != "workspaceFile" {
                    continue;
                }
                if let Some(full) = quote.resolved_path.as_deref().filter(|s| !s.is_empty()) {
                    if seen_resolved.insert(full.to_owned()) {
                        resolved_out.push(full.to_owned());
                    }
                } else if let Some(path) = quote.path.as_deref().filter(|s| !s.is_empty())
                    && seen_rel.insert(path.to_owned())
                {
                    rel_out.push(path.to_owned());
                }
            }
        }
        (resolved_out, rel_out)
    }

    fn resolve_cached_quote_match<F>(
        &self,
        digest: &str,
        direct_text: &str,
        restore_input: &str,
        collapsed_expanded: Option<String>,
        expanded_digest: Option<&str>,
        lookup: F,
    ) -> Option<(MessageQuoteEntry, String, Option<String>)>
    where
        F: Fn(&CacheState, &str, bool) -> Option<MessageQuoteEntry>,
    {
        let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = lookup(&cache, digest, false) {
            Some((entry, direct_text.to_owned(), None))
        } else if let Some(entry) = lookup(&cache, digest, true) {
            if let Some(sep) = entry.collapsed_separator.as_deref()
                && let Some(restored) = restore_collapsed_slash_text(restore_input, sep)
            {
                let sep_owned = sep.to_owned();
                Some((entry, restored, Some(sep_owned)))
            } else {
                collapsed_expanded.map(|expanded| (entry, expanded, None))
            }
        } else if let (Some(expanded), Some(exp_digest)) = (collapsed_expanded, expanded_digest)
            && let Some(entry) = lookup(&cache, exp_digest, false)
        {
            Some((entry, expanded, None))
        } else {
            None
        }
    }

    /// 供自动命名在后台读取上下文时统一还原带引用首条消息的「纯提问置前 + 引用出处摘要」文本：
    /// 严格按剥离尾端上传文件后的规范化 SHA-256 精确命中 `QuoteStore`（含同会话/未绑定 pending 槽位），
    /// 既覆盖三引擎且兼容历史编辑后重命名，又绝不误伤普通以 `>` 开头的 Markdown 消息。
    pub(crate) fn naming_prompt_for_message(
        &self,
        thread_id: &str,
        raw_text: &str,
        max_chars: usize,
    ) -> Option<String> {
        if thread_id.is_empty() || raw_text.trim().is_empty() {
            return None;
        }
        let body = strip_trailing_input_files(raw_text);
        let normalized_body = normalize_newlines(&body);
        let hash_input = normalized_body.trim();
        if hash_input.is_empty() {
            return None;
        }
        let digest = elves_core::sha256_hex(hash_input);
        let collapsed_expanded = expand_claude_collapsed_slash_skill(hash_input);
        let expanded_digest = collapsed_expanded.as_deref().map(elves_core::sha256_hex);
        self.ensure_thread_loaded(thread_id);
        let (matched, effective_text, _) = self.resolve_cached_quote_match(
            &digest,
            normalized_body.trim_matches('\n'),
            hash_input,
            collapsed_expanded,
            expanded_digest.as_deref(),
            |cache, target_digest, use_collapsed_hash| {
                cache
                    .buckets
                    .get(thread_id)
                    .and_then(|bucket| {
                        find_matching_entry(
                            &bucket.entries,
                            None,
                            target_digest,
                            use_collapsed_hash,
                        )
                        .cloned()
                    })
                    .or_else(|| {
                        cache
                            .pending
                            .values()
                            .filter(|item| {
                                pending_entry_matches(
                                    item,
                                    target_digest,
                                    PendingThreadMatch::AnyOrExact(thread_id),
                                    use_collapsed_hash,
                                )
                            })
                            .max_by_key(|item| item.entry.updated_at_ms)
                            .map(|item| item.entry.clone())
                    })
            },
        )?;
        let lines: Vec<&str> = effective_text.split('\n').collect();
        let pure_prompt = matched
            .prompt_line_range
            .filter(|r| r[0] < r[1] && r[1] <= lines.len())
            .map(|r| lines[r[0]..r[1]].join("\n"))
            .unwrap_or_default();
        let formatted = naming_prompt_from_summaries(&pure_prompt, &matched.quotes);
        if formatted.trim().is_empty() {
            return None;
        }
        Some(formatted.chars().take(max_chars).collect())
    }

    /// 仅在 blocking 读取路径（如 `/api/read/history` / `/api/read/thread`）按需将目标会话旁路索引加载到内存缓存；
    /// 实时事件广播与持锁回执热路径绝不调用此方法，避免阻塞 Tokio worker 或全局 `auth` 锁。
    pub(crate) fn ensure_thread_loaded(&self, thread_id: &str) {
        if thread_id.is_empty() {
            return;
        }
        {
            let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
            if cache.buckets.contains_key(thread_id) {
                return;
            }
        }
        let bucket =
            match self
                .storage
                .record(storage::Domain::QuoteReferences, thread_id)
            {
                Ok(Some(value)) => serde_json::from_value::<ThreadQuoteBucket>(value)
                    .unwrap_or_else(|_| ThreadQuoteBucket {
                        thread_id: thread_id.to_owned(),
                        entries: Vec::new(),
                        updated_at_ms: 0,
                    }),
                Ok(None) => ThreadQuoteBucket {
                    thread_id: thread_id.to_owned(),
                    entries: Vec::new(),
                    updated_at_ms: 0,
                },
                Err(_) => return,
            };
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        if !cache.buckets.contains_key(thread_id) {
            cache.insert(thread_id.to_owned(), bucket);
        }
    }

    /// 登记单条带引用消息的旁路索引：先更新内存缓存确保实时事件立即可命中，再异步提交 SQLite 落盘。
    pub(crate) fn register(&self, thread_id: &str, entry: MessageQuoteEntry) {
        if thread_id.is_empty() || entry.quotes.is_empty() {
            return;
        }
        self.ensure_thread_loaded(thread_id);
        let serialized = {
            let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
            let mut bucket = cache
                .buckets
                .remove(thread_id)
                .unwrap_or_else(|| ThreadQuoteBucket {
                    thread_id: thread_id.to_owned(),
                    entries: Vec::new(),
                    updated_at_ms: 0,
                });
            bucket.thread_id = thread_id.to_owned();
            // 同一 clientUserMessageId 重复重放（如回执重试）原地覆盖，避免产生重复项。
            if let Some(client_id) = entry.client_user_message_id.as_deref() {
                bucket.entries.retain(|existing| {
                    existing.client_user_message_id.as_deref() != Some(client_id)
                });
            }
            bucket.updated_at_ms = entry.updated_at_ms;
            bucket.entries.push(entry);
            if bucket.entries.len() > MAX_ENTRIES_PER_THREAD {
                let excess = bucket.entries.len() - MAX_ENTRIES_PER_THREAD;
                bucket.entries.drain(0..excess);
            }
            let value = serde_json::to_value(&bucket).ok();
            cache.insert(thread_id.to_owned(), bucket);
            value
        };
        if let Some(value) = serialized {
            let _ = self.storage.submit_record(
                storage::Domain::QuoteReferences,
                thread_id.to_owned(),
                Some(value),
            );
        }
    }

    /// 分支到新聊天（`forkThread`）时，将父会话截至分叉点的旁路引用索引浅拷贝一份绑定到新分支，
    /// 独立生命周期（后续删除父会话不影响新分支历史中的紧凑引用展示）。
    pub(crate) fn copy_thread(&self, source_thread_id: &str, target_thread_id: &str) {
        self.copy_thread_filtered(source_thread_id, target_thread_id, None);
    }

    /// 按可选分叉点消息哈希白名单过滤拷贝旁路引用索引，确保从历史中间分叉时不泄漏分叉点之后的消息索引。
    pub(crate) fn copy_thread_filtered(
        &self,
        source_thread_id: &str,
        target_thread_id: &str,
        keep_hashes: Option<&HashSet<String>>,
    ) {
        if source_thread_id.is_empty()
            || target_thread_id.is_empty()
            || source_thread_id == target_thread_id
        {
            return;
        }
        self.ensure_thread_loaded(source_thread_id);
        let copied = {
            let cache = self.cache.read().unwrap_or_else(|e| e.into_inner());
            cache
                .buckets
                .get(source_thread_id)
                .filter(|bucket| !bucket.entries.is_empty())
                .cloned()
        };
        let Some(mut bucket) = copied else {
            return;
        };
        if let Some(allowed) = keep_hashes {
            bucket.entries.retain(|entry| {
                allowed.contains(&entry.hash)
                    || entry
                        .collapsed_hash
                        .as_deref()
                        .is_some_and(|ch| allowed.contains(ch))
            });
            if bucket.entries.is_empty() {
                return;
            }
        }
        bucket.thread_id = target_thread_id.to_owned();
        bucket.updated_at_ms = elves_core::now_ms();
        let serialized = serde_json::to_value(&bucket).ok();
        {
            let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
            cache.insert(target_thread_id.to_owned(), bucket);
        }
        if let Some(value) = serialized {
            let _ = self.storage.submit_record(
                storage::Domain::QuoteReferences,
                target_thread_id.to_owned(),
                Some(value),
            );
        }
    }

    /// 在途写命令派发前先纯内存暂存旁路索引（不写 SQLite），消除早于命令返回的首条实时事件竞态。
    pub(crate) fn stage_pending(
        &self,
        key: &str,
        thread_id: Option<&str>,
        entry: MessageQuoteEntry,
    ) {
        if key.is_empty() || entry.quotes.is_empty() {
            return;
        }
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        cache.stage_pending(
            key.to_owned(),
            thread_id.filter(|id| !id.is_empty()).map(str::to_owned),
            entry,
        );
    }

    /// 写命令确认接受（或结果未知但可能已落盘）后，将暂存条目正式绑定到目标 `thread_id` 并落盘。
    pub(crate) fn commit_pending(&self, key: &str, thread_id: &str, fallback: MessageQuoteEntry) {
        let entry = {
            let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
            cache.take_pending(key).unwrap_or(fallback)
        };
        self.register(thread_id, entry);
    }

    /// 写命令被拒绝或失败时丢弃内存暂存条目，不留下脏记录。
    pub(crate) fn discard_pending(&self, key: &str) {
        if key.is_empty() {
            return;
        }
        let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
        let _ = cache.take_pending(key);
    }

    /// 会话永久删除、临时侧边关闭或闲置退订时，原子清理对应旁路引用索引。
    pub(crate) fn remove_thread(&self, thread_id: &str) {
        if thread_id.is_empty() {
            return;
        }
        {
            let mut cache = self.cache.write().unwrap_or_else(|e| e.into_inner());
            cache.remove(thread_id);
        }
        let _ = self.storage.submit_record(
            storage::Domain::QuoteReferences,
            thread_id.to_owned(),
            None,
        );
    }

    /// 统一出口投影（仅读内存缓存，零阻塞）：
    /// 同时覆盖普通 `userMessage` 与 Codex 引导 `steeringUserMessage`；
    /// 严禁覆写旧前端消费的 `displayText`，仅输出新公开字段 `quotedReferences` 与 `quotePromptText`。
    pub(crate) fn attach_item(&self, thread_id: Option<&str>, item: &mut Value) {
        let Some(item_type) = item["type"].as_str() else {
            return;
        };
        if !matches!(item_type, "userMessage" | "steeringUserMessage") {
            return;
        }
        let resolved_thread = thread_id
            .filter(|id| !id.is_empty())
            .or_else(|| item["threadId"].as_str().filter(|id| !id.is_empty()));
        let Some(thread_id) = resolved_thread else {
            return;
        };
        let Some(raw_text) = extract_item_raw_text(item) else {
            return;
        };
        // 先独立尝试剥离 input_files 尾端附件块，再规范化算指纹，避免暂存附件失效时牵连引用失配。
        let body = strip_trailing_input_files(&raw_text);
        let normalized = normalize_for_hash(&body);
        if normalized.is_empty() {
            return;
        }
        let digest = elves_core::sha256_hex(&normalized);
        let collapsed_expanded = expand_claude_collapsed_slash_skill(&normalized);
        let expanded_digest = collapsed_expanded.as_deref().map(elves_core::sha256_hex);
        let client_id = item["clientUserMessageId"]
            .as_str()
            .or_else(|| item["clientId"].as_str())
            .filter(|id| !id.is_empty());

        let normalized_lines_len = normalized.split('\n').count();
        // 严格纯内存只读投影（不抢写锁、不触发 SQLite 写入），落盘统一由命令确认回调 commit_pending 负责。
        let Some((entry, effective_text, matched_collapsed_sep)) = self.resolve_cached_quote_match(
            &digest,
            &normalized,
            &normalized,
            collapsed_expanded,
            expanded_digest.as_deref(),
            |cache, target_digest, use_collapsed_hash| {
                cache.lookup_entry_for_attach(
                    thread_id,
                    client_id,
                    target_digest,
                    use_collapsed_hash,
                )
            },
        ) else {
            return;
        };

        let lines: Vec<&str> = effective_text.split('\n').collect();
        let prompt_range_valid = entry
            .prompt_line_range
            .is_none_or(|r| r[0] < r[1] && r[1] <= lines.len());
        if !prompt_range_valid {
            return;
        }
        let pure_prompt = entry
            .prompt_line_range
            .map(|r| lines[r[0]..r[1]].join("\n"))
            .unwrap_or_default();
        let pure_prompt_chars = pure_prompt.chars().count();
        // Fail-Safe：顶部引用校验行号区间不越界，行内短引用校验在 pure_prompt 中的 Unicode 码点区间不越界。
        let ranges_valid = entry.quotes.iter().all(|q| {
            if q.placement.as_deref() == Some("inline") {
                q.prompt_range
                    .is_some_and(|r| r[0] < r[1] && r[1] <= pure_prompt_chars)
            } else {
                q.line_range[0] < q.line_range[1] && q.line_range[1] <= lines.len()
            }
        });
        if !ranges_valid {
            return;
        }

        let mut output_quotes = entry.quotes;
        // 命中 `collapsed_hash` 且按 `collapsed_separator` 还原原文时的前端行号精准对齐：
        // - 带参技能（如 `/fai-ops\n123\n\n> [AI] ...` 被规整为 `/fai-ops 123\n\n> [AI] ...`）：
        //   顶部引用块整体上移 `sep_newlines` 行，直接平移下发使前端按规整后文本无损切片；行内短引用使用 `promptRange` 无需平移；
        // - 裸技能（如 `/fai-ops\n\n> [AI] ...` 被规整为 `/fai-ops > [AI] ...`）：
        //   首条引用与 `/fai-ops ` 并到第 0 行，保留原 `lineRange` 不平移，由前端 `maxEnd > lines.length` 展开还原。
        // 同步核对：assets/harness/features/quotes/model.js（extractEditableQuotesFromItem）。
        if let Some(sep) = matched_collapsed_sep.as_deref() {
            let has_non_empty_args = pure_prompt
                .split_once(char::is_whitespace)
                .is_some_and(|(_, r)| !r.trim().is_empty());
            if has_non_empty_args {
                let sep_newlines = sep.bytes().filter(|&b| b == b'\n').count();
                if sep_newlines > 0 {
                    let can_shift = output_quotes
                        .iter()
                        .filter(|q| q.placement.as_deref() != Some("inline"))
                        .all(|q| {
                            q.line_range[0] >= sep_newlines
                                && q.line_range[1] >= sep_newlines
                                && q.line_range[1] - sep_newlines <= normalized_lines_len
                        });
                    if can_shift {
                        for q in &mut output_quotes {
                            if q.placement.as_deref() != Some("inline") {
                                q.line_range = [
                                    q.line_range[0] - sep_newlines,
                                    q.line_range[1] - sep_newlines,
                                ];
                            }
                        }
                    }
                }
            }
        }

        if let Some(obj) = item.as_object_mut() {
            obj.insert("quotedReferences".into(), json!(output_quotes));
            obj.insert("quotePromptText".into(), json!(pure_prompt));
        }
    }
}

fn find_matching_entry<'a>(
    entries: &'a [MessageQuoteEntry],
    client_id: Option<&str>,
    digest: &str,
    use_collapsed_hash: bool,
) -> Option<&'a MessageQuoteEntry> {
    let matches_digest = |entry: &MessageQuoteEntry| {
        if use_collapsed_hash {
            entry.collapsed_hash.as_deref() == Some(digest)
        } else {
            entry.hash == digest
        }
    };
    if let Some(cid) = client_id
        && let Some(exact) = entries.iter().rev().find(|entry| {
            matches_digest(entry) && entry.client_user_message_id.as_deref() == Some(cid)
        })
    {
        return Some(exact);
    }
    entries.iter().rev().find(|entry| matches_digest(entry))
}

/// 计算单条用户消息项（含 `userMessage` / `steeringUserMessage`）剥离尾端 `input_files` 后的规范化内容哈希。
pub(crate) fn item_text_hash(item: &Value) -> Option<String> {
    let raw_text = extract_item_raw_text(item)?;
    let body = strip_trailing_input_files(&raw_text);
    let normalized = normalize_for_hash(&body);
    if normalized.is_empty() {
        return None;
    }
    Some(elves_core::sha256_hex(&normalized))
}

/// 剥离外部客户端不得伪造的服务端内部下划线控制字段（必须在 `call_authorized` 最前端调用）。
pub(crate) fn strip_internal_fields(payload: &mut Value) {
    PayloadMut::new(payload).strip_client_forged_internal_fields();
}

fn extract_item_raw_text(item: &Value) -> Option<String> {
    let parts = item["content"]
        .as_array()
        .or_else(|| item["input"].as_array());
    if let Some(parts) = parts {
        let mut texts = Vec::new();
        for part in parts {
            if part["type"] == "text"
                && let Some(text) = part["text"].as_str()
            {
                texts.push(text);
            }
        }
        if !texts.is_empty() {
            return Some(texts.join("\n"));
        }
    }
    item["text"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn strip_trailing_input_files(raw: &str) -> String {
    if let Some((head, _)) = crate::input_files::bridged_paths(raw) {
        head.to_owned()
    } else {
        raw.to_owned()
    }
}

pub(crate) fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

pub(crate) fn normalize_for_hash(text: &str) -> String {
    normalize_newlines(text).trim().to_owned()
}

/// 核查 payload 权威顶层 `quotes` 是否为非空数组。
pub(crate) fn has_quotes(payload: &Value) -> bool {
    payload["quotes"]
        .as_array()
        .is_some_and(|list| !list.is_empty())
}

/// 核查 `composerDraft.quotes` 或 `composerDraft.inlineQuotes` 是否为非空数组（用于拦截省略/置空顶层 `quotes` 却偷传草稿引用的协议撕裂）。
pub(crate) fn has_composer_draft_quotes(payload: &Value) -> bool {
    payload["composerDraft"]["quotes"]
        .as_array()
        .is_some_and(|list| !list.is_empty())
        || payload["composerDraft"]["inlineQuotes"]
            .as_array()
            .is_some_and(|list| !list.is_empty())
}

/// 判断单条引用是否符合行内短引用条件（与前端 `quotes/model.js::isInlineQuoteCandidate` 单一真源对齐）：
/// 仅无路径的会话正文/消息代码块单行短摘录（1..=60 Unicode 字符，无换行）允许内联在编辑信息正文；
/// 多行、超长、或带工作区路径的文件/Diff/文档/整文件引用固定走顶部引用栏以保留路径与块级上下文。
pub(crate) fn is_inline_quote_candidate(quote: &QuotedReferenceInput) -> bool {
    if !matches!(quote.kind.as_str(), "message" | "code") {
        return false;
    }
    if quote.path.as_deref().is_some_and(|p| !p.is_empty()) {
        return false;
    }
    if quote.text.is_empty() || quote.text.contains('\n') || quote.text.contains('\r') {
        return false;
    }
    let count = quote.text.chars().count();
    (1..=MAX_INLINE_QUOTE_CHARS).contains(&count)
}

fn format_inline_code_span(text: &str) -> String {
    let mut longest = 0usize;
    let mut current = 0usize;
    for ch in text.chars() {
        if ch == '`' {
            current += 1;
            longest = longest.max(current);
        } else {
            current = 0;
        }
    }
    let ticks = "`".repeat(longest + 1);
    if text.starts_with('`') || text.ends_with('`') || text.starts_with(' ') || text.ends_with(' ')
    {
        format!("{ticks} {text} {ticks}")
    } else {
        format!("{ticks}{text}{ticks}")
    }
}

/// 生成行内短引用发给 AI 的零私有标签纯净 Markdown 边界串（与前端 `quotes/model.js::formatInlineQuoteToken` 保持 100% 同构）：
/// - 代码短引用统一用自适应行内反引号包裹（如 `` `handleSubmit` ``）；
/// - 普通文本短引用优先用全角直角引号 `「...」`，文本含直角引号时依次退避双引号 `"..."` 与自适应反引号。
pub(crate) fn format_inline_quote_token(quote: &QuotedReferenceInput) -> String {
    let text = clean_quote_body(&quote.text);
    if quote.kind == "code" {
        return format_inline_code_span(&text);
    }
    if !text.contains('「') && !text.contains('」') {
        return format!("「{text}」");
    }
    if !text.contains('"') {
        return format!("\"{text}\"");
    }
    format_inline_code_span(&text)
}

/// 校验并解析入站 `quotes` 数组（用于 `send` / `create` / `editMessage` / `editQueued` / `createScheduledMessage`）。
pub(crate) fn parse_and_validate_quotes(
    value: &Value,
) -> Result<Vec<QuotedReferenceInput>, ApiError> {
    let Some(array) = value.as_array() else {
        return Err(ApiError::new(400, "引用内容格式无效"));
    };
    if array.len() > MAX_QUOTES + MAX_INLINE_QUOTES {
        return Err(ApiError::new(
            400,
            format!("单条消息最多包含 {MAX_QUOTES} 处顶部引用与 {MAX_INLINE_QUOTES} 处行内短引用"),
        ));
    }
    let mut total_chars = 0usize;
    let mut top_count = 0usize;
    let mut inline_count = 0usize;
    let mut normalized = Vec::with_capacity(array.len());
    for (idx, item) in array.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(ApiError::new(400, "引用项格式无效"));
        };
        if obj.keys().any(|key| key.starts_with('_')) {
            return Err(ApiError::new(400, "引用项包含不允许的内部字段"));
        }
        let mut parsed: QuotedReferenceInput = serde_json::from_value(item.clone())
            .map_err(|_| ApiError::new(400, "引用项字段类型无效"))?;
        if !matches!(
            parsed.kind.as_str(),
            "message" | "code" | "file" | "diff" | "doc" | "workspaceFile"
        ) {
            return Err(ApiError::new(400, "不支持的引用类型"));
        }
        let is_inline = match parsed.placement.as_deref() {
            None | Some("top") => {
                parsed.placement = None;
                false
            }
            Some("inline") => true,
            Some(_) => return Err(ApiError::new(400, "引用位置类型无效")),
        };
        if is_inline {
            inline_count += 1;
            if inline_count > MAX_INLINE_QUOTES {
                return Err(ApiError::new(
                    400,
                    format!("单条消息最多插入 {MAX_INLINE_QUOTES} 处行内短引用"),
                ));
            }
        } else {
            top_count += 1;
            if top_count > MAX_QUOTES {
                return Err(ApiError::new(
                    400,
                    format!("单条消息最多引用 {MAX_QUOTES} 处内容"),
                ));
            }
        }
        if parsed.id.trim().is_empty() {
            parsed.id = format!("q-{}", idx + 1);
        }
        if parsed.id.len() > 120 || has_forbidden_control(&parsed.id) {
            return Err(ApiError::new(400, "引用标识无效"));
        }
        if let Some(role) = parsed.role.as_deref()
            && !matches!(role, "assistant" | "user" | "tool" | "thinking" | "error")
        {
            return Err(ApiError::new(400, "引用来源角色无效"));
        }
        if let Some(label) = parsed.label.as_mut() {
            *label = sanitize_single_line(label, 120);
            if label.is_empty() {
                parsed.label = None;
            }
        }
        if let Some(mid) = parsed.source_message_id.as_deref()
            && (mid.is_empty() || mid.len() > 160 || has_forbidden_control(mid))
        {
            return Err(ApiError::new(400, "引用源消息 ID 无效"));
        }
        if let Some(tid) = parsed.source_thread_id.as_deref()
            && (tid.is_empty() || tid.len() > 160 || has_forbidden_control(tid))
        {
            return Err(ApiError::new(400, "引用源会话 ID 无效"));
        }
        if let Some(pid) = parsed.source_project_id.as_deref()
            && (pid.is_empty() || pid.len() > 160 || has_forbidden_control(pid))
        {
            return Err(ApiError::new(400, "引用源项目 ID 无效"));
        }
        if let Some(lang) = parsed.language.as_mut() {
            let cleaned: String = lang
                .trim()
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+' | '#' | '.'))
                .take(48)
                .collect();
            if cleaned.is_empty() {
                parsed.language = None;
            } else {
                *lang = cleaned;
            }
        }
        if let Some(section) = parsed.section.as_deref()
            && !matches!(section, "staged" | "unstaged" | "untracked")
        {
            return Err(ApiError::new(400, "变更分区参数无效"));
        }
        if let Some(repo) = parsed.repository.as_mut() {
            *repo = validate_workspace_relative_path(repo)?;
        }
        if let Some(loc) = parsed.location.as_mut() {
            *loc = sanitize_single_line(loc, 120);
            if loc.is_empty() {
                parsed.location = None;
            }
        }
        if let Some(fk) = parsed.file_kind.as_deref()
            && !matches!(fk, "file" | "folder")
        {
            return Err(ApiError::new(400, "工作区引用文件类型无效"));
        }
        if let (Some(start), Some(end)) = (parsed.line_start, parsed.line_end)
            && (start == 0 || end < start)
        {
            return Err(ApiError::new(400, "引用行号范围无效"));
        }
        if parsed.line_start == Some(0) || parsed.line_end == Some(0) {
            return Err(ApiError::new(400, "引用行号必须从 1 开始"));
        }

        let requires_workspace_path = matches!(
            parsed.kind.as_str(),
            "file" | "diff" | "doc" | "workspaceFile"
        );
        if requires_workspace_path {
            let Some(path) = parsed.path.as_deref() else {
                return Err(ApiError::new(400, "文件或变更引用缺少工作区相对路径"));
            };
            parsed.path = Some(validate_workspace_relative_path(path)?);
        } else if let Some(path) = parsed.path.as_deref() {
            // 非工作区文件类型不允许携带绝对路径或越界路径；仅允许合法工作区相对路径或清空。
            parsed.path = Some(validate_workspace_relative_path(path)?);
        }

        let clean_text = clean_quote_body(&parsed.text);
        if parsed.kind == "workspaceFile" {
            if !clean_text.is_empty() {
                let count = clean_text.chars().count();
                if count > MAX_SINGLE_QUOTE_CHARS {
                    return Err(ApiError::new(
                        400,
                        format!("单条引用内容不能超过 {MAX_SINGLE_QUOTE_CHARS} 字符"),
                    ));
                }
                total_chars += count;
            }
            parsed.text = clean_text;
        } else {
            if clean_text.is_empty() {
                return Err(ApiError::new(400, "引用内容不能为空"));
            }
            let count = clean_text.chars().count();
            if count > MAX_SINGLE_QUOTE_CHARS {
                return Err(ApiError::new(
                    400,
                    format!("单条引用内容不能超过 {MAX_SINGLE_QUOTE_CHARS} 字符"),
                ));
            }
            total_chars += count;
            parsed.text = clean_text;
        }
        if total_chars > MAX_TOTAL_QUOTE_CHARS {
            return Err(ApiError::new(
                400,
                format!("引用内容总长度不能超过 {MAX_TOTAL_QUOTE_CHARS} 字符"),
            ));
        }
        if is_inline {
            if !is_inline_quote_candidate(&parsed) {
                return Err(ApiError::new(
                    400,
                    format!(
                        "行内引用仅支持无路径、单行且不超过 {MAX_INLINE_QUOTE_CHARS} 字符的短内容"
                    ),
                ));
            }
            let Some([start, end]) = parsed.prompt_range else {
                return Err(ApiError::new(400, "行内引用缺少正文位置范围"));
            };
            if end <= start || end > MAX_ASSEMBLED_PROMPT_BYTES {
                return Err(ApiError::new(400, "行内引用位置范围无效"));
            }
        } else if parsed.prompt_range.is_some() {
            return Err(ApiError::new(400, "顶部引用不应携带行内位置范围"));
        }
        normalized.push(parsed);
    }
    Ok(normalized)
}

/// 校验队列/草稿中的 `composerDraft.inlineQuotes` 行内短引用数组（含 `_offset` 与可选 `_order` 白名单校验）。
pub(crate) fn validate_draft_inline_quotes(value: &Value) -> Result<(), ApiError> {
    let Some(array) = value.as_array() else {
        return Err(ApiError::new(400, "输入草稿格式无效"));
    };
    if array.len() > MAX_INLINE_QUOTES {
        return Err(ApiError::new(400, "输入草稿格式无效"));
    }
    for item in array {
        let Some(obj) = item.as_object() else {
            return Err(ApiError::new(400, "输入草稿格式无效"));
        };
        if !PayloadMapRef::new(obj).has_only_allowed_draft_inline_quote_keys() {
            return Err(ApiError::new(400, "输入草稿格式无效"));
        }
        let offset_ok = PayloadMapRef::new(obj)
            .offset()
            .is_some_and(|n| n <= MAX_ASSEMBLED_PROMPT_BYTES as u64);
        let order_ok = PayloadMapRef::new(obj)
            .order_value()
            .is_none_or(|v| v.as_u64().is_some_and(|n| n <= 100_000));
        if !(offset_ok && order_ok) {
            return Err(ApiError::new(400, "输入草稿格式无效"));
        }
        let mut stripped = obj.clone();
        {
            let mut stripped_mut = PayloadMapMut::new(&mut stripped);
            stripped_mut.clear_offset();
            stripped_mut.clear_order();
        }
        stripped.remove("preview");
        stripped.insert("placement".into(), json!("inline"));
        // 复用单条校验逻辑（用临时占位 promptRange 检查内容/类型/长度/字段合法性）。
        let text = stripped
            .get("text")
            .and_then(Value::as_str)
            .map(clean_quote_body)
            .unwrap_or_default();
        let token_len = if stripped.get("kind").and_then(Value::as_str) == Some("code") {
            format_inline_code_span(&text).chars().count()
        } else {
            text.chars().count() + 2
        };
        stripped.insert("promptRange".into(), json!([0, token_len.max(1)]));
        parse_and_validate_quotes(&Value::Array(vec![Value::Object(stripped)]))
            .map_err(|_| ApiError::new(400, "输入草稿格式无效"))?;
    }
    Ok(())
}

/// 严格校验工作区相对路径：复用 `elves_core::paths::safe_relative_path` 单一安全真源，
/// 禁止静默裁剪首尾空白与控制字符，拦截 Windows 盘符、任意大小写 `file:`/NTFS ADS 冒号、绝对路径、UNC、目录穿越（`..`）、`.git` 及尾随点/空格。
pub(crate) fn validate_workspace_relative_path(raw: &str) -> Result<String, ApiError> {
    if raw.is_empty()
        || raw.len() > 1024
        || has_forbidden_control(raw)
        || raw.starts_with(char::is_whitespace)
        || raw.ends_with(char::is_whitespace)
    {
        return Err(ApiError::new(400, "引用文件路径无效"));
    }
    if raw.starts_with('/') || raw.starts_with('\\') || raw.contains('\0') || raw.contains(':') {
        return Err(ApiError::new(
            400,
            "仅支持引用当前工作区内的相对路径文件，项目外文件请使用纯文本引用",
        ));
    }
    let normalized = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        parts.push(segment);
    }
    let candidate = parts.join("/");
    if candidate.is_empty() {
        return Err(ApiError::new(400, "引用文件路径无效"));
    }
    if !elves_core::paths::safe_relative_path(&candidate) {
        return Err(ApiError::new(400, "引用文件路径超出工作区安全范围"));
    }
    Ok(candidate)
}

fn has_forbidden_control(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_control() || c == '\u{7f}' || c == '\u{200b}')
}

fn sanitize_single_line(text: &str, max_chars: usize) -> String {
    let collapsed: String = text
        .replace('\u{200b}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    collapsed.chars().take(max_chars).collect()
}

fn clean_quote_body(raw: &str) -> String {
    let normalized = normalize_newlines(&raw.replace('\u{200b}', ""));
    let trimmed_lines = normalized.trim_matches('\n');
    trimmed_lines.trim_end().to_owned()
}

/// 提取输入正文句首 `/` 命令名（不含前导 `/`），供 `/goal` 目标模式互斥判定与句首 `/skill` 引用排布共用：
/// 严格要求 `/` 后紧邻非空白命令名，避免将 `"/ hello"`、`"/\nhello"` 误判为斜杠命令，
/// 与前端 `/^\/([^\s]+)/` 及 `antigravity::strip_leading_goal_command` 保持一致。
/// 同步核对：assets/harness/features/quotes/model.js（isLeadingSlashSkillPrompt）。
pub(crate) fn leading_slash_command(prompt: &str) -> Option<&str> {
    let rest = prompt.trim_start().strip_prefix('/')?;
    if rest.is_empty() || rest.starts_with(char::is_whitespace) {
        return None;
    }
    rest.split_whitespace().next().filter(|cmd| !cmd.is_empty())
}

/// 将句首 `/skill` 首词与后续非空正文之间的非常规空白（如 `\n`、`\n\n`、`\t`、多空格）规整为单空格，
/// 返回 `(规整后文本, 原始分隔空白)`，与 Claude 原生 `<command-name>/<command-args>` 空白规整一致。
fn collapse_slash_skill_head(text: &str) -> Option<(String, String)> {
    if !leading_slash_command(text).is_some_and(|cmd| !cmd.eq_ignore_ascii_case("goal")) {
        return None;
    }
    let cmd_start = text.len() - text.trim_start().len();
    let tail = &text[cmd_start..];
    let rel_ws_start = tail.find(char::is_whitespace)?;
    let ws_start = cmd_start + rel_ws_start;
    let after_ws = &text[ws_start..];
    let ws_end = after_ws
        .find(|c: char| !c.is_whitespace())
        .map(|rel| ws_start + rel)
        .unwrap_or(text.len());
    if ws_end >= text.len() {
        return None;
    }
    let sep = &text[ws_start..ws_end];
    if sep == " " {
        return None;
    }
    Some((
        format!("{} {}", &text[..ws_start], &text[ws_end..]),
        sep.to_owned(),
    ))
}

/// 按记录的原始分隔空白 `sep` 将 Claude 单空格规整后的句首 `/skill <rest>` 无损还原为原组装文本。
fn restore_collapsed_slash_text(collapsed_text: &str, sep: &str) -> Option<String> {
    let (head, rest) = collapsed_text.split_once(' ')?;
    if head.is_empty() || head.contains('\n') {
        return None;
    }
    Some(format!("{head}{sep}{rest}"))
}

/// 兼容 Claude 原生 `<command-name>/<command-args>` 空白规整（旧 DB 无 `collapsed_hash` 记录兜底）：
/// 纯技能无正文（如 `/fai-ops\n\n> [AI] ...`）在 Claude JSONL 回读时会规整为 `/fai-ops > [AI] ...`，
/// 仅在直接哈希与 `collapsed_hash` 均未命中时展开回双换行形态并经 SHA-256 精确核验。
fn expand_claude_collapsed_slash_skill(normalized: &str) -> Option<String> {
    let (head, rest) = normalized.split_once(' ')?;
    if !leading_slash_command(head).is_some_and(|cmd| !cmd.eq_ignore_ascii_case("goal"))
        || head.contains('\n')
    {
        return None;
    }
    let trimmed_rest = rest.trim_start();
    if trimmed_rest.is_empty() {
        return None;
    }
    Some(format!("{head}\n\n{trimmed_rest}"))
}

/// 组装零私有标签纯净自然 Markdown，并记录每段 0-based 行号区间、行内短引用码点区间与内容哈希：
/// - 行内短引用（`placement == "inline"`）：校验其在 `pure_prompt` 中对应的 `promptRange` 切片与 `format_inline_quote_token` 严格一致，
///   不额外生成顶部引用块；
/// - 顶部块级引用（缺省或 `placement == "top"`）：
///   - 普通消息与 Codex `$skill`：坚持「引用在前、提问在后」；
///   - 句首命令型 Skill（如 Claude / Antigravity 的 `/fai-ops`）：保持「技能与提问在前、引用在后」，
///     确保原生 CLI 能在首字符识别 `/command` 触发技能，同时完整传递引用作为技能上下文。
#[allow(dead_code)]
pub(crate) fn assemble_message(
    raw_prompt: &str,
    quotes: Vec<QuotedReferenceInput>,
    client_user_message_id: Option<String>,
) -> Result<AssembledMessage, ApiError> {
    assemble_message_with_cross_project_paths(raw_prompt, quotes, client_user_message_id, None)
}

/// 与 `assemble_message` 同源；当存在经服务端受信任项目根解析的跨项目真实路径 `cross_project_paths` 时，
/// 在引用块标题中使用真实绝对路径（对齐 Codex App `fsPath`），同时在 `QuoteSummary` 保留相对路径与 `source_project_id`。
pub(crate) fn assemble_message_with_cross_project_paths(
    raw_prompt: &str,
    quotes: Vec<QuotedReferenceInput>,
    client_user_message_id: Option<String>,
    cross_project_paths: Option<&HashMap<(String, String), String>>,
) -> Result<AssembledMessage, ApiError> {
    if quotes.is_empty() {
        return Err(ApiError::new(400, "引用列表不能为空"));
    }
    let pure_prompt = normalize_for_hash(raw_prompt);
    // 用户要求（2026-12-08）：去除“斜杠命令暂不支持附带引用”限制与提示，使用技能及句首 `/` 指令均可正常附带引用，
    // 仅 `/goal` 目标模式与引用互斥。
    let leading_cmd = leading_slash_command(&pure_prompt);
    if leading_cmd.is_some_and(|cmd| cmd.eq_ignore_ascii_case("goal")) {
        return Err(ApiError::new(400, "目标模式暂不支持携带引用内容"));
    }
    let prompt_first = leading_cmd.is_some();

    let mut top_quotes: Vec<QuotedReferenceInput> = Vec::new();
    let mut inline_quotes: Vec<QuotedReferenceInput> = Vec::new();
    for mut quote in quotes {
        quote.text = clean_quote_body(&quote.text);
        if quote.placement.as_deref() == Some("inline") {
            if !is_inline_quote_candidate(&quote) {
                return Err(ApiError::new(
                    400,
                    format!(
                        "行内引用仅支持无路径、单行且不超过 {MAX_INLINE_QUOTE_CHARS} 字符的短内容"
                    ),
                ));
            }
            inline_quotes.push(quote);
        } else {
            quote.placement = None;
            quote.prompt_range = None;
            top_quotes.push(quote);
        }
    }
    if top_quotes.len() > MAX_QUOTES {
        return Err(ApiError::new(
            400,
            format!("单条消息最多引用 {MAX_QUOTES} 处内容"),
        ));
    }
    if inline_quotes.len() > MAX_INLINE_QUOTES {
        return Err(ApiError::new(
            400,
            format!("单条消息最多插入 {MAX_INLINE_QUOTES} 处行内短引用"),
        ));
    }

    // 强一致性校验：每条行内短引用在 `pure_prompt` 内的 `[start, end]` Unicode 码点切片必须互不重叠且严格等于规范 token。
    if !inline_quotes.is_empty() {
        let prompt_chars: Vec<char> = pure_prompt.chars().collect();
        inline_quotes.sort_by_key(|q| q.prompt_range.map_or(usize::MAX, |r| r[0]));
        let mut prev_end = 0usize;
        for quote in &inline_quotes {
            let Some([start, end]) = quote.prompt_range else {
                return Err(ApiError::new(400, "行内引用缺少正文位置范围"));
            };
            if start < prev_end || start >= end || end > prompt_chars.len() {
                return Err(ApiError::new(400, "行内引用位置范围无效或存在重叠"));
            }
            let slice: String = prompt_chars[start..end].iter().collect();
            let expected = format_inline_quote_token(quote);
            if slice != expected {
                return Err(ApiError::new(400, "行内引用与正文内容不一致"));
            }
            prev_end = end;
        }
    }

    let mut lines: Vec<String> = Vec::new();
    let mut summaries: Vec<QuoteSummary> =
        Vec::with_capacity(top_quotes.len() + inline_quotes.len());
    let mut workspace_file_paths: Vec<(String, String, bool, Option<String>)> = Vec::new();
    let mut seen_workspace_paths: HashSet<(Option<String>, String)> = HashSet::new();

    let mut prompt_line_range =
        if (prompt_first || top_quotes.is_empty()) && !pure_prompt.is_empty() {
            let start_line = lines.len();
            lines.extend(pure_prompt.split('\n').map(str::to_owned));
            let end_line = lines.len();
            Some([start_line, end_line])
        } else {
            None
        };

    for normalized_quote in &top_quotes {
        if !lines.is_empty() {
            lines.push(String::new());
        }
        let cross_display_path = cross_project_paths.and_then(|map| {
            let pid = normalized_quote.source_project_id.as_deref()?;
            let rel = normalized_quote.path.as_deref()?;
            map.get(&(pid.to_owned(), rel.to_owned()))
                .map(String::as_str)
        });
        let start_line = lines.len();
        let block_lines = format_quote_block(normalized_quote, cross_display_path);
        lines.extend(block_lines);
        let end_line = lines.len();

        if normalized_quote.kind == "workspaceFile"
            && let Some(path) = normalized_quote.path.as_deref()
            && seen_workspace_paths
                .insert((normalized_quote.source_project_id.clone(), path.to_owned()))
        {
            let name = Path::new(path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(path)
                .to_owned();
            let is_dir = normalized_quote.file_kind.as_deref() == Some("folder");
            workspace_file_paths.push((
                name,
                path.to_owned(),
                is_dir,
                normalized_quote.source_project_id.clone(),
            ));
        }

        summaries.push(QuoteSummary {
            id: normalized_quote.id.clone(),
            kind: normalized_quote.kind.clone(),
            role: normalized_quote.role.clone(),
            label: Some(resolve_display_label(normalized_quote)),
            source_message_id: normalized_quote.source_message_id.clone(),
            source_thread_id: normalized_quote.source_thread_id.clone(),
            source_project_id: normalized_quote.source_project_id.clone(),
            path: normalized_quote.path.clone(),
            line_start: normalized_quote.line_start,
            line_end: normalized_quote.line_end,
            language: normalized_quote.language.clone(),
            section: normalized_quote.section.clone(),
            repository: normalized_quote.repository.clone(),
            location: normalized_quote.location.clone(),
            file_kind: normalized_quote.file_kind.clone(),
            resolved_path: None,
            placement: None,
            prompt_range: None,
            preview: build_preview(normalized_quote),
            line_range: [start_line, end_line],
        });
    }

    if !top_quotes.is_empty() && !prompt_first && !pure_prompt.is_empty() {
        lines.push(String::new());
        let start_line = lines.len();
        lines.extend(pure_prompt.split('\n').map(str::to_owned));
        let end_line = lines.len();
        prompt_line_range = Some([start_line, end_line]);
    }

    for normalized_quote in &inline_quotes {
        summaries.push(QuoteSummary {
            id: normalized_quote.id.clone(),
            kind: normalized_quote.kind.clone(),
            role: normalized_quote.role.clone(),
            label: Some(resolve_display_label(normalized_quote)),
            source_message_id: normalized_quote.source_message_id.clone(),
            source_thread_id: normalized_quote.source_thread_id.clone(),
            source_project_id: None,
            path: None,
            line_start: None,
            line_end: None,
            language: normalized_quote.language.clone(),
            section: None,
            repository: None,
            location: None,
            file_kind: None,
            resolved_path: None,
            placement: Some("inline".into()),
            prompt_range: normalized_quote.prompt_range,
            preview: build_preview(normalized_quote),
            line_range: [0, 0],
        });
    }

    let mut all_quotes = Vec::with_capacity(top_quotes.len() + inline_quotes.len());
    all_quotes.extend(top_quotes);
    all_quotes.extend(inline_quotes);

    let assembled = lines.join("\n");
    if assembled.len() > MAX_ASSEMBLED_PROMPT_BYTES {
        return Err(ApiError::new(
            400,
            "包含引用后的消息总长度超过 128 KiB，请缩减引用或正文内容",
        ));
    }
    let normalized_for_hash = normalize_for_hash(&assembled);
    let normalized_hash = elves_core::sha256_hex(&normalized_for_hash);
    let (collapsed_hash, collapsed_separator) = if prompt_first
        && let Some((collapsed, sep)) = collapse_slash_skill_head(&normalized_for_hash)
        && sep.len() <= 64
    {
        (Some(elves_core::sha256_hex(&collapsed)), Some(sep))
    } else {
        (None, None)
    };
    let entry = MessageQuoteEntry {
        hash: normalized_hash,
        collapsed_hash,
        collapsed_separator,
        client_user_message_id,
        prompt_line_range,
        quotes: summaries,
        updated_at_ms: elves_core::now_ms(),
    };

    Ok(AssembledMessage {
        assembled_prompt: assembled,
        pure_prompt,
        quotes: all_quotes,
        entry,
        workspace_file_paths,
    })
}

fn format_quote_block(quote: &QuotedReferenceInput, path_override: Option<&str>) -> Vec<String> {
    match quote.kind.as_str() {
        "workspaceFile" => {
            let path = path_override.or(quote.path.as_deref()).unwrap_or("");
            let prefix = if quote.file_kind.as_deref() == Some("folder") {
                "引用目录"
            } else {
                "引用文件"
            };
            vec![format!("{prefix}：`{path}`")]
        }
        "file" => {
            let header = format_path_location_header(quote, false, path_override);
            let mut out = vec![header];
            out.extend(format_fenced_code(
                &quote.text,
                quote.language.as_deref().unwrap_or(""),
            ));
            out
        }
        "diff" => {
            let header = format_path_location_header(quote, true, path_override);
            let mut out = vec![header];
            out.extend(format_fenced_code(&quote.text, "diff"));
            out
        }
        "doc" => {
            let path = path_override.or(quote.path.as_deref()).unwrap_or("");
            let header = match quote.location.as_deref() {
                Some(loc) if !loc.is_empty() => format!("`{path} · {loc}`"),
                _ => format!("`{path}`"),
            };
            let mut out = vec![header];
            out.extend(format_blockquote(&quote.text, None));
            out
        }
        "code" => {
            let mut out = Vec::new();
            if let Some(tag) = short_role_tag(quote.role.as_deref()) {
                out.push(format!("> {tag} 代码片段"));
            }
            out.extend(format_fenced_code(
                &quote.text,
                quote.language.as_deref().unwrap_or(""),
            ));
            out
        }
        _ => {
            // message：使用极短内联来源标头（如 `> [AI] 摘录首句`），兼顾多源混引角色辨识与 AGY /rewind 首行指纹差异度。
            let tag = short_role_tag(quote.role.as_deref());
            format_blockquote(&quote.text, tag)
        }
    }
}

fn short_role_tag(role: Option<&str>) -> Option<&'static str> {
    match role {
        Some("assistant") => Some("[AI]"),
        Some("user") => Some("[我]"),
        Some("thinking") => Some("[思考]"),
        Some("tool") => Some("[输出]"),
        Some("error") => Some("[错误]"),
        _ => None,
    }
}

fn format_path_location_header(
    quote: &QuotedReferenceInput,
    is_diff: bool,
    path_override: Option<&str>,
) -> String {
    let path = path_override.or(quote.path.as_deref()).unwrap_or("");
    let line_part = match (quote.line_start, quote.line_end) {
        (Some(start), Some(end)) if end > start => format!(":L{start}-L{end}"),
        (Some(start), _) => format!(":L{start}"),
        _ => String::new(),
    };
    if is_diff {
        match quote.section.as_deref() {
            Some(section) if !section.is_empty() => {
                format!("`{path}{line_part} (Diff · {section})`")
            }
            _ => format!("`{path}{line_part} (Diff)`"),
        }
    } else {
        format!("`{path}{line_part}`")
    }
}

/// 自适应反引号围栏：长度始终大于正文中出现的最长连续反引号（最少 3 个），防止嵌套 Markdown 代码块提前闭合。
fn format_fenced_code(text: &str, language: &str) -> Vec<String> {
    let mut longest = 0usize;
    let mut current = 0usize;
    for byte in text.bytes() {
        if byte == b'`' {
            current += 1;
            longest = longest.max(current);
        } else {
            current = 0;
        }
    }
    let fence = "`".repeat(longest.max(2) + 1);
    let mut lines = Vec::new();
    if language.is_empty() {
        lines.push(fence.clone());
    } else {
        lines.push(format!("{fence}{language}"));
    }
    lines.extend(text.split('\n').map(str::to_owned));
    lines.push(fence);
    lines
}

fn format_blockquote(text: &str, first_line_tag: Option<&str>) -> Vec<String> {
    let mut lines = Vec::new();
    for (idx, line) in text.split('\n').enumerate() {
        if idx == 0
            && let Some(tag) = first_line_tag
        {
            if line.is_empty() {
                lines.push(format!("> {tag}"));
            } else {
                lines.push(format!("> {tag} {line}"));
            }
        } else if line.is_empty() {
            lines.push(">".into());
        } else {
            lines.push(format!("> {line}"));
        }
    }
    lines
}

fn resolve_display_label(quote: &QuotedReferenceInput) -> String {
    if let Some(label) = quote.label.as_deref().filter(|s| !s.trim().is_empty()) {
        return label.to_owned();
    }
    if let Some(path) = quote.path.as_deref() {
        let base = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path);
        return match quote.kind.as_str() {
            "workspaceFile" => base.to_owned(),
            "diff" => match (quote.line_start, quote.line_end) {
                (Some(s), Some(e)) if e > s => format!("± {base}:L{s}-L{e}"),
                (Some(s), _) => format!("± {base}:L{s}"),
                _ => format!("± {base}"),
            },
            "file" => match (quote.line_start, quote.line_end) {
                (Some(s), Some(e)) if e > s => format!("{base}:L{s}-L{e}"),
                (Some(s), _) => format!("{base}:L{s}"),
                _ => base.to_owned(),
            },
            "doc" => match quote.location.as_deref() {
                Some(loc) if !loc.is_empty() => format!("{base} · {loc}"),
                _ => base.to_owned(),
            },
            _ => base.to_owned(),
        };
    }
    match quote.role.as_deref() {
        Some("assistant") => {
            if quote.kind == "code" {
                "AI 代码".into()
            } else {
                "AI 回复".into()
            }
        }
        Some("user") => "我的消息".into(),
        Some("thinking") => "思考过程".into(),
        Some("tool") => "命令输出".into(),
        Some("error") => "错误详情".into(),
        _ => {
            if quote.kind == "code" {
                "代码片段".into()
            } else {
                "引用内容".into()
            }
        }
    }
}

fn build_preview(quote: &QuotedReferenceInput) -> String {
    if quote.kind == "workspaceFile" {
        return quote.path.clone().unwrap_or_default();
    }
    sanitize_single_line(&quote.text, MAX_PREVIEW_CHARS)
}

/// 生成供会话默认标题（侧边 15 字 / Claude 30 字 / AGY 36 字）使用的纯净文本：
/// 纯提问非空时直接返回纯提问；仅引用无提问（方案 B）时回退取首条引用摘要，避免首行 `> [AI]` 污染标题。
pub(crate) fn default_title_source(pure_prompt: &str, quotes: &[QuotedReferenceInput]) -> String {
    let trimmed = pure_prompt.trim();
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    let Some(first) = quotes.first() else {
        return String::new();
    };
    if first.kind == "workspaceFile" {
        return resolve_display_label(first);
    }
    let snippet = sanitize_single_line(&first.text, 80);
    if !snippet.is_empty() {
        if let Some(path) = first.path.as_deref() {
            let base = Path::new(path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(path);
            return format!("{base} {snippet}");
        }
        return snippet;
    }
    resolve_display_label(first)
}

/// 生成供 AI 自动命名使用的文本：纯提问置于最前（避免被 `FIRST_INPUT_CHARS = 2000` 截断），
/// 末尾仅对顶部块级引用附极简出处摘要（行内短引用已原位位于正文中，避免重复追加噪音）；空正文仅引用时取首条引用摘要。
pub(crate) fn naming_prompt_source(pure_prompt: &str, quotes: &[QuotedReferenceInput]) -> String {
    let trimmed = pure_prompt.trim();
    if trimmed.is_empty() {
        return default_title_source(pure_prompt, quotes);
    }
    let labels: Vec<String> = quotes
        .iter()
        .filter(|q| q.placement.as_deref() != Some("inline"))
        .take(3)
        .map(resolve_display_label)
        .collect();
    if labels.is_empty() {
        return trimmed.to_owned();
    }
    format!("{trimmed}\n[引用：{}]", labels.join("、"))
}

fn naming_prompt_from_summaries(pure_prompt: &str, summaries: &[QuoteSummary]) -> String {
    let trimmed = pure_prompt.trim();
    if trimmed.is_empty() {
        let Some(first) = summaries.first() else {
            return String::new();
        };
        let label = first
            .label
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(first.path.as_deref().unwrap_or("引用内容"));
        if first.kind == "workspaceFile" {
            return label.to_owned();
        }
        let snippet = sanitize_single_line(&first.preview, 80);
        if !snippet.is_empty() {
            if let Some(path) = first.path.as_deref() {
                let base = Path::new(path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(path);
                return format!("{base} {snippet}");
            }
            return snippet;
        }
        return label.to_owned();
    }
    let labels: Vec<String> = summaries
        .iter()
        .filter(|s| s.placement.as_deref() != Some("inline"))
        .take(3)
        .map(|s| {
            s.label
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    s.path
                        .as_deref()
                        .and_then(|p| Path::new(p).file_name().and_then(|n| n.to_str()))
                        .unwrap_or("引用内容")
                        .to_owned()
                })
        })
        .collect();
    if labels.is_empty() {
        return trimmed.to_owned();
    }
    format!("{trimmed}\n[引用：{}]", labels.join("、"))
}

/// 判断会话当前标题是否仍是“由首条消息（含引用前置）派生的未手动修改默认标题”，
/// 供 Codex 侧边（15 字）、Claude（30 字）与 Antigravity（36 字）自动命名判断是否可覆盖默认标题。
pub(crate) fn matches_default_title(title: &str, raw_first: &str, max_chars: usize) -> bool {
    if title.is_empty() || raw_first.is_empty() {
        return false;
    }
    // 先剥离尾端 `input_files` 桥接附件列表（与 `attach_item` 一致），避免「引用 + 上传文件 + 短提问」误判为自定义标题。
    let raw_without_files = strip_trailing_input_files(raw_first);
    if title == crate::conversation_naming::compact_title_preview(raw_first, max_chars)
        || title == crate::conversation_naming::compact_title_preview(&raw_without_files, max_chars)
    {
        return true;
    }
    let mut normalized = normalize_for_hash(&raw_without_files);
    // 兼容 `naming_prompt_source` 末尾追加的 `\n[引用：...]` 摘要，避免干扰纯提问比对。
    if let Some((head, tail)) = normalized.rsplit_once('\n')
        && tail.starts_with("[引用：")
        && tail.ends_with(']')
    {
        let stripped_head = head.trim();
        if !stripped_head.is_empty() {
            if title == crate::conversation_naming::compact_title_preview(stripped_head, max_chars)
            {
                return true;
            }
            normalized = stripped_head.to_owned();
        }
    }

    // 按实际组装语法逐块跳过顶部引用块，精准还原多段落或反引号/引用符开头的纯提问正文，
    // 以及无正文纯引用时首条引用块派生的默认标题候选。
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut idx = 0usize;
    let mut consumed_any_quote = false;
    let mut first_quote_candidates: Vec<String> = Vec::new();
    while idx < lines.len() {
        while idx < lines.len() && lines[idx].trim().is_empty() {
            idx += 1;
        }
        if idx >= lines.len() {
            break;
        }
        let Some((next_idx, candidates)) = parse_leading_quote_block(&lines, idx) else {
            break;
        };
        if !consumed_any_quote {
            first_quote_candidates = candidates;
        }
        consumed_any_quote = true;
        idx = next_idx;
        if idx < lines.len() && !lines[idx].trim().is_empty() {
            break;
        }
    }
    if consumed_any_quote {
        while idx < lines.len() && lines[idx].trim().is_empty() {
            idx += 1;
        }
        if idx < lines.len() {
            let remaining = lines[idx..].join("\n");
            if !remaining.trim().is_empty()
                && title == crate::conversation_naming::compact_title_preview(&remaining, max_chars)
            {
                return true;
            }
        }
        for candidate in first_quote_candidates {
            if !candidate.is_empty()
                && title == crate::conversation_naming::compact_title_preview(&candidate, max_chars)
            {
                return true;
            }
        }
    } else if leading_slash_command(&normalized)
        .is_some_and(|cmd| !cmd.eq_ignore_ascii_case("goal"))
    {
        // 兼容句首 `/skill` 带引用时的「提问在前、引用在后」组装形态（含 Claude 裸技能单空格规整）。
        // 先基于未展开原文检查是否已具备「句首 /skill 正文 + 尾部引用块」结构；仅未命中时再回退展开，
        // 避免把带参消息（如 `/fai-ops > 检查这段\n\n> [AI] 内容`）误展开为裸技能而错判手动标题 `/fai-ops`。
        let collect_slash_heads = |body: &str| -> Vec<String> {
            let skill_lines: Vec<&str> = body.split('\n').collect();
            let mut heads = Vec::new();
            for sep in 1..skill_lines.len() {
                if !skill_lines[sep].trim().is_empty() {
                    continue;
                }
                let mut q_idx = sep + 1;
                let mut consumed_trailing = false;
                while q_idx < skill_lines.len() {
                    while q_idx < skill_lines.len() && skill_lines[q_idx].trim().is_empty() {
                        q_idx += 1;
                    }
                    if q_idx >= skill_lines.len() {
                        break;
                    }
                    let Some((next_idx, _)) = parse_leading_quote_block(&skill_lines, q_idx) else {
                        consumed_trailing = false;
                        break;
                    };
                    consumed_trailing = true;
                    q_idx = next_idx;
                }
                if consumed_trailing && q_idx >= skill_lines.len() {
                    let head = skill_lines[..sep].join("\n");
                    if !head.trim().is_empty() {
                        heads.push(head);
                    }
                }
            }
            heads
        };
        let direct_heads = collect_slash_heads(&normalized);
        if direct_heads
            .iter()
            .any(|head| title == crate::conversation_naming::compact_title_preview(head, max_chars))
        {
            return true;
        }
        // 当直接形态未命中默认标题时：
        // - 若无直接形态（如裸技能 + 1 条引用规整成单行），或
        // - 首词后的 `rest` 以明确的结构化引用前缀开头（覆盖裸技能 + ≥2 条引用规整形态，
        //   同时刻意排除无角色标签的普通 `> ...` 手动参数），
        // 则按 Claude 裸技能规整规则展开后再核对默认标题。
        let should_try_expand = direct_heads.is_empty()
            || normalized.split_once(' ').is_some_and(|(head, rest)| {
                !head.contains('\n') && starts_with_explicit_quote_header(rest.trim_start())
            });
        if should_try_expand
            && let Some(expanded) = expand_claude_collapsed_slash_skill(&normalized)
            && collect_slash_heads(&expanded).iter().any(|head| {
                title == crate::conversation_naming::compact_title_preview(head, max_chars)
            })
        {
            return true;
        }
    }
    false
}

/// 判断被 Claude 规整拼到第 0 行首词后的 `rest` 是否以 `format_quote_block` 产出的明确结构化引用前缀开头：
/// 刻意排除无角色标签的普通 `> ...` 手动参数，防止把带参命令（如 `/fai-ops > 检查这段`）误当成裸技能展开。
fn starts_with_explicit_quote_header(rest: &str) -> bool {
    let mut lines = rest.split('\n');
    let Some(first_line) = lines.next() else {
        return false;
    };
    if first_line.starts_with("引用文件：`") || first_line.starts_with("引用目录：`") {
        return true;
    }
    for prefix in ["> [AI]", "> [我]", "> [思考]", "> [输出]", "> [错误]"] {
        if let Some(after) = first_line.strip_prefix(prefix)
            && (after.is_empty() || after.starts_with(char::is_whitespace))
        {
            return true;
        }
    }
    if first_line.starts_with("```") {
        return true;
    }
    if let Some(inner) = first_line
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix('`'))
        && !inner.is_empty()
        && !inner.starts_with('`')
        && let Some(next_line) = lines.next()
        && (next_line.starts_with("```") || next_line.starts_with("> "))
    {
        return true;
    }
    false
}

/// 识别并消费由 `format_quote_block` 生成的单个前置引用块，返回 `(块结束后的下一行索引, 仅引用模式默认标题候选)`。
fn parse_leading_quote_block(lines: &[&str], start: usize) -> Option<(usize, Vec<String>)> {
    let line = lines.get(start)?;
    // 1. workspaceFile：`引用文件：`path`` 或 `引用目录：`path``
    if let Some(rest) = line
        .strip_prefix("引用文件：`")
        .or_else(|| line.strip_prefix("引用目录：`"))
        && let Some(path) = rest.strip_suffix('`')
        && !path.is_empty()
    {
        let base = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path);
        return Some((start + 1, vec![base.to_owned(), path.to_owned()]));
    }

    // 2. code（带角色提示行）：`> [角色] 代码片段` + 紧随反引号围栏
    if let Some(rest) = line.strip_prefix("> ")
        && rest.ends_with(" 代码片段")
        && let Some((fence_end, body)) = consume_fenced_block(lines, start + 1)
    {
        let snippet = sanitize_single_line(&body, 80);
        return Some((
            fence_end,
            vec![snippet, "代码片段".into(), "AI 代码".into()],
        ));
    }

    // 3. file / diff / doc：头部反引号位置行 + 紧随围栏或 blockquote
    if let Some(inner) = line.strip_prefix('`').and_then(|s| s.strip_suffix('`'))
        && !inner.is_empty()
        && !inner.starts_with('`')
    {
        let path_part = inner
            .split(" · ")
            .next()
            .unwrap_or(inner)
            .split(" (Diff")
            .next()
            .unwrap_or(inner);
        let path_clean = path_part.split(":L").next().unwrap_or(path_part);
        let base = Path::new(path_clean)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path_clean);
        if let Some((fence_end, body)) = consume_fenced_block(lines, start + 1) {
            let snippet = sanitize_single_line(&body, 80);
            let mut candidates = Vec::new();
            if !snippet.is_empty() {
                candidates.push(format!("{base} {snippet}"));
                candidates.push(snippet);
            }
            candidates.push(base.to_owned());
            return Some((fence_end, candidates));
        }
        if let Some((quote_end, body)) = consume_blockquote(lines, start + 1) {
            let snippet = sanitize_single_line(&body, 80);
            let mut candidates = Vec::new();
            if !snippet.is_empty() {
                candidates.push(format!("{base} {snippet}"));
                candidates.push(snippet);
            }
            candidates.push(base.to_owned());
            return Some((quote_end, candidates));
        }
    }

    // 4. 纯代码片段（无角色标头）
    if let Some((fence_end, body)) = consume_fenced_block(lines, start) {
        let snippet = sanitize_single_line(&body, 80);
        return Some((fence_end, vec![snippet, "代码片段".into()]));
    }

    // 5. message：`> [角色] ...` 连续引用块
    if let Some((quote_end, body)) = consume_blockquote(lines, start) {
        let snippet = sanitize_single_line(&body, 80);
        return Some((quote_end, vec![snippet]));
    }

    None
}

fn consume_fenced_block(lines: &[&str], start: usize) -> Option<(usize, String)> {
    let opener = *lines.get(start)?;
    let fence_len = opener.bytes().take_while(|&b| b == b'`').count();
    if fence_len < 3 {
        return None;
    }
    let closing = "`".repeat(fence_len);
    let mut i = start + 1;
    while i < lines.len() {
        if lines[i] == closing {
            return Some((i + 1, lines[start + 1..i].join("\n")));
        }
        i += 1;
    }
    None
}

fn consume_blockquote(lines: &[&str], start: usize) -> Option<(usize, String)> {
    let first = *lines.get(start)?;
    if !first.starts_with('>') {
        return None;
    }
    let mut i = start;
    let mut stripped_lines = Vec::new();
    while i < lines.len() && lines[i].starts_with('>') {
        let mut content = lines[i]
            .strip_prefix("> ")
            .unwrap_or_else(|| lines[i].trim_start_matches('>'));
        if i == start {
            content = content
                .strip_prefix("[AI]")
                .or_else(|| content.strip_prefix("[我]"))
                .or_else(|| content.strip_prefix("[思考]"))
                .or_else(|| content.strip_prefix("[输出]"))
                .or_else(|| content.strip_prefix("[错误]"))
                .map(str::trim_start)
                .unwrap_or(content);
        }
        stripped_lines.push(content);
        i += 1;
    }
    Some((i, stripped_lines.join("\n")))
}

/// 供 `storage_upgrade::validate_domain` 核对 `Domain::QuoteReferences` 存储格式。
pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let map = value.as_object().context("引用旁路记录必须是对象")?;
    for (key, item) in map {
        ensure!(!key.is_empty(), "引用旁路会话键不能为空");
        let _: ThreadQuoteBucket =
            serde_json::from_value(item.clone()).context("引用旁路记录格式无效，未启用新版")?;
    }
    Ok(())
}

/// 校验队列/草稿中的 `composerDraft.quotes` 轻量数组。
pub(crate) fn validate_draft_quotes(value: &Value) -> Result<(), ApiError> {
    parse_and_validate_quotes(value).map(|_| ())
}

/// 若对象包含合法的 `quotes`，返回规范化后的引用条数用于队列/定时摘要计数。
pub(crate) fn quote_count(payload: &Value) -> usize {
    payload["quotes"].as_array().map_or(0, Vec::len)
}

/// 写入供 Codex `inputs()` 消费的工作区原位整文件 mention（经工作区路径解析器校验后的真实路径）。
/// 若本次无工作区整文件引用则显式清除旧字段，防止编辑态残留旧 mention。
pub(crate) fn set_codex_workspace_mentions(payload: &mut Value, mentions: Vec<Value>) {
    let Some(obj) = payload.as_object_mut() else {
        return;
    };
    let mut map_mut = PayloadMapMut::new(obj);
    if mentions.is_empty() {
        map_mut.clear_workspace_mentions();
        return;
    }
    map_mut.set_workspace_mentions(Value::Array(mentions));
}

/// 统一规范化工作区物理路径用于 Codex mention 去重、历史编辑剥离比对及跨项目工作区根比对：
/// 先经 `elves_core::strip_extended_and_parse_wsl_unc` 剥离 Windows 扩展前缀（`\\?\UNC\`、`//?/UNC/`、`\\?\`、`//?/`）并统一斜杠为 `/`；
/// 再去尾 `/` 并将 `//wsl.localhost/<distro>/...` 与 `//wsl$/<distro>/...` 归一为 `//wsl/<distro_lower>/...`；
/// - `lowercase_posix = true`：Windows 下对全部路径（含 WSL tail 与 `/...` POSIX 路径）做 ASCII 小写化（用于 mention 去重与历史编辑比对）；
/// - `lowercase_posix = false`：Windows 下仅对非 `/` 开头的本地 Windows 路径做 ASCII 小写化，保留 WSL tail 与 POSIX `/...` 路径大小写（用于项目 cwd / 工作区根比对）。
pub(crate) fn normalize_mention_cmp_path(raw: &str, lowercase_posix: bool) -> String {
    let (normalized, wsl_unc) = elves_core::strip_extended_and_parse_wsl_unc(raw);
    if let Some((distro, tail)) = wsl_unc {
        let distro_lower = distro.to_ascii_lowercase();
        let tail_trimmed = tail.trim_end_matches('/');
        return if tail_trimmed.is_empty() {
            format!("//wsl/{distro_lower}")
        } else if cfg!(windows) && lowercase_posix {
            format!("//wsl/{distro_lower}/{}", tail_trimmed.to_ascii_lowercase())
        } else {
            format!("//wsl/{distro_lower}/{tail_trimmed}")
        };
    }
    let unified = normalized.trim_end_matches('/');
    if cfg!(windows) && (lowercase_posix || !unified.starts_with('/')) {
        unified.to_ascii_lowercase()
    } else {
        unified.to_owned()
    }
}

fn is_inline_mention_left_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '(' | '['
                | '{'
                | '\u{FF08}'
                | '\u{3010}'
                | '，'
                | '。'
                | '、'
                | '；'
                | '：'
                | '！'
                | '？'
                | '“'
                | '‘'
                | '「'
                | '『'
                | '《'
                | ','
                | ';'
                | ':'
                | '!'
                | '?'
        )
}

pub(crate) fn is_inline_mention_unquoted_stop(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '"' | '\''
                | '`'
                | '<'
                | '>'
                | ','
                | ';'
                | '!'
                | '?'
                | '\u{FF08}'
                | '\u{FF09}'
                | '\u{3010}'
                | '\u{3011}'
                | '，'
                | '。'
                | '、'
                | '；'
                | '：'
                | '！'
                | '？'
                | '《'
                | '》'
                | '「'
                | '」'
                | '『'
                | '』'
                | '“'
                | '”'
                | '‘'
                | '’'
        )
}

pub(crate) fn strip_unquoted_mention_tail(raw: &str) -> &str {
    let mut s = raw;
    loop {
        if let Some(stripped) = s.strip_suffix('/').or_else(|| s.strip_suffix('\\')) {
            s = stripped;
            continue;
        }
        let Some(last) = s.chars().next_back() else {
            break;
        };
        let strip_punct = match last {
            ',' | '.' | ';' | ':' | '!' | '?' => true,
            ')' => s.matches(')').count() > s.matches('(').count(),
            ']' => s.matches(']').count() > s.matches('[').count(),
            '}' => s.matches('}').count() > s.matches('{').count(),
            _ => false,
        };
        if strip_punct {
            s = &s[..s.len() - last.len_utf8()];
            continue;
        }
        break;
    }
    s
}

/// 行内 `@path` 提及在正文中的字节级语法跨度（已跳过围栏代码块、行内代码与非词界 `@`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InlineMentionSpan {
    pub start_byte: usize,
    pub end_byte: usize,
    pub raw_path: String,
    pub is_quoted: bool,
}

/// 扫描正文中全部语法合法的 `@path` 跨度（带引号 `@"..."` 与无引号 `@...`），
/// 供 `extract_inline_workspace_mentions`、`extract_inline_absolute_workspace_mentions` 与跨项目精确重写共用同一扫描器。
pub(crate) fn scan_inline_mention_spans(text: &str) -> Vec<InlineMentionSpan> {
    if !text.contains('@') {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut spans = Vec::new();

    while i < len {
        // 1. 行首围栏代码块（```...```）整体跳过，不提取代码块内部的 @ 注解或示例路径（对齐 CommonMark 最多 3 空格缩进）。
        if at_line_start {
            let mut probe = i;
            let mut lead_spaces = 0usize;
            while probe < len && bytes[probe] == b' ' && lead_spaces < 3 {
                probe += 1;
                lead_spaces += 1;
            }
            let fence_start = probe;
            while probe < len && bytes[probe] == b'`' {
                probe += 1;
            }
            let fence_len = probe - fence_start;
            if fence_len >= 3 {
                let line_end = text[probe..]
                    .find('\n')
                    .map(|rel| probe + rel)
                    .unwrap_or(len);
                // CommonMark：围栏信息串不含反引号才视作块级围栏，避免把单行 ```@a``` 误判为未闭合块。
                if !bytes[probe..line_end].contains(&b'`') {
                    let mut cursor = if line_end < len { line_end + 1 } else { len };
                    while cursor < len {
                        let next_end = text[cursor..]
                            .find('\n')
                            .map(|rel| cursor + rel)
                            .unwrap_or(len);
                        let line = text[cursor..next_end].trim_end_matches('\r');
                        let close_spaces = line.bytes().take_while(|&b| b == b' ').count();
                        let trimmed = if close_spaces <= 3 {
                            &line[close_spaces..]
                        } else {
                            ""
                        };
                        let close_ticks = trimmed.bytes().take_while(|&b| b == b'`').count();
                        let rest = &trimmed[close_ticks..];
                        cursor = if next_end < len { next_end + 1 } else { len };
                        if close_ticks >= fence_len
                            && rest.bytes().all(|b| matches!(b, b' ' | b'\t'))
                        {
                            break;
                        }
                    }
                    i = cursor;
                    at_line_start = true;
                    continue;
                }
            }
        }

        // 2. 行内反引号代码段（`...` / ``...``）跳过；未闭合的反引号按普通字符继续扫描，不吞掉后文。
        if bytes[i] == b'`' {
            let tick_start = i;
            while i < len && bytes[i] == b'`' {
                i += 1;
            }
            let tick_len = i - tick_start;
            let mut search = i;
            let mut matched_end = None;
            while search < len {
                if bytes[search] == b'`' {
                    let run_start = search;
                    while search < len && bytes[search] == b'`' {
                        search += 1;
                    }
                    if search - run_start == tick_len {
                        matched_end = Some(search);
                        break;
                    }
                } else {
                    search += 1;
                }
            }
            if let Some(end) = matched_end {
                at_line_start = end > 0 && bytes[end - 1] == b'\n';
                i = end;
            } else {
                at_line_start = false;
            }
            continue;
        }

        // 3. 检测 `@` 提及
        if bytes[i] == b'@' {
            let left_ok = i == 0
                || text[..i]
                    .chars()
                    .next_back()
                    .is_some_and(is_inline_mention_left_boundary);
            if left_ok && i + 1 < len {
                if bytes[i + 1] == b'"' {
                    let mut cursor = i + 2;
                    let mut unescaped = String::new();
                    let mut closed = false;
                    while cursor < len {
                        let ch = text[cursor..].chars().next().unwrap();
                        if ch == '\n' || ch == '\r' {
                            break;
                        }
                        if ch == '\\' && cursor + 1 < len {
                            let next_b = bytes[cursor + 1];
                            if next_b == b'"' {
                                unescaped.push('"');
                                cursor += 2;
                                continue;
                            }
                            if next_b == b'\\' {
                                unescaped.push('\\');
                                cursor += 2;
                                continue;
                            }
                        }
                        if ch == '"' {
                            closed = true;
                            cursor += 1;
                            break;
                        }
                        unescaped.push(ch);
                        cursor += ch.len_utf8();
                    }
                    if closed {
                        spans.push(InlineMentionSpan {
                            start_byte: i,
                            end_byte: cursor,
                            raw_path: unescaped,
                            is_quoted: true,
                        });
                        i = cursor;
                        at_line_start = false;
                        continue;
                    }
                    i += 1;
                    at_line_start = false;
                    continue;
                } else {
                    let mut cursor = i + 1;
                    while cursor < len {
                        let ch = text[cursor..].chars().next().unwrap();
                        if is_inline_mention_unquoted_stop(ch) {
                            break;
                        }
                        cursor += ch.len_utf8();
                    }
                    let raw_candidate = &text[i + 1..cursor];
                    let cleaned = strip_unquoted_mention_tail(raw_candidate);
                    if !cleaned.is_empty() {
                        // 保留目录尾随 `/`（若紧跟在 cleaned 之后），但不把紧跟的标点纳入替换跨度。
                        let mut token_end = i + 1 + cleaned.len();
                        while token_end < cursor && matches!(bytes[token_end], b'/' | b'\\') {
                            token_end += 1;
                        }
                        spans.push(InlineMentionSpan {
                            start_byte: i,
                            end_byte: token_end,
                            raw_path: text[i + 1..token_end].to_owned(),
                            is_quoted: false,
                        });
                    }
                    i = cursor;
                    at_line_start = false;
                    continue;
                }
            }
            i += 1;
            at_line_start = false;
            continue;
        }

        let ch = text[i..].chars().next().unwrap();
        at_line_start = ch == '\n';
        i += ch.len_utf8();
    }

    spans
}

/// 统一行内 `@path` 工作区文件/目录提及提取器（用户选择方案 A）：
/// - 跳过 fenced code block（```` ``` ````）与行内反引号代码段（`` `...` ``）；
/// - `@` 左侧必须为文本起始、空白或允许分隔符（`([{\u{FF08}\u{3010}，。、；：！？,;:!?`），排除邮箱等标识符内 `@`；
/// - 支持带引号 `@"path with spaces"`（非跨行，支持 `\"` / `\\` 转义还原）与无引号 `@relative/path`（剥离末尾误粘连标点及目录尾 `/`）；
/// - 全部候选经 `validate_workspace_relative_path` 严格过滤，非法路径静默跳过不报错，按出现顺序去重，上限 32 条。
/// 同步核对：assets/harness/features/composer/file-mentions.js（保持前后端提取边界与剥离规则 1:1 同构）。
pub(crate) fn extract_inline_workspace_mentions(text: &str) -> Vec<String> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for span in scan_inline_mention_spans(text) {
        if results.len() >= MAX_INLINE_WORKSPACE_MENTIONS {
            break;
        }
        let trimmed = span.raw_path.trim_end_matches(['/', '\\']);
        if let Ok(valid) = validate_workspace_relative_path(trimmed)
            && seen.insert(valid.clone())
        {
            results.push(valid);
        }
    }
    results
}

fn normalize_inline_absolute_mention_path(raw: &str) -> Option<String> {
    let value = raw.trim_end_matches(['/', '\\']);
    if value.is_empty() || value.len() > 1024 {
        return None;
    }
    if value.chars().any(|c| c.is_control() || c == '\u{200b}')
        || value.starts_with(char::is_whitespace)
        || value.ends_with(char::is_whitespace)
    {
        return None;
    }
    let unified = value.replace('\\', "/");
    let lower = unified.to_ascii_lowercase();
    // 排除应用上传暂存目录，避免历史编辑误删外部上传附件的 UserInput::Mention。
    if [
        "/staged-input-files/",
        "/desktop-input-files/",
        "/remote-input-files/",
        "/input-files/",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
    {
        return None;
    }
    let bytes = unified.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        let rest = &unified[3..];
        if rest.contains(':') {
            return None;
        }
        let mut parts = Vec::new();
        for seg in rest.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.eq_ignore_ascii_case(".git") || seg.ends_with([' ', '.']) {
                return None;
            }
            parts.push(seg);
        }
        return (!parts.is_empty()).then(|| {
            format!(
                "{}:/{}",
                (bytes[0] as char).to_ascii_uppercase(),
                parts.join("/")
            )
        });
    }
    let wsl_unc = if lower.starts_with("//wsl.localhost/") {
        Some(("wsl.localhost", &unified["//wsl.localhost/".len()..]))
    } else if lower.starts_with("//wsl$/") {
        Some(("wsl$", &unified["//wsl$/".len()..]))
    } else {
        None
    };
    if let Some((host, rest)) = wsl_unc {
        let mut iter = rest.splitn(2, '/');
        let distro = iter.next().unwrap_or("");
        let tail = iter.next().unwrap_or("");
        if distro.is_empty()
            || distro == "."
            || distro == ".."
            || tail.is_empty()
            || tail.contains(':')
        {
            return None;
        }
        let mut parts = Vec::new();
        for seg in tail.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.eq_ignore_ascii_case(".git") || seg.ends_with([' ', '.']) {
                return None;
            }
            parts.push(seg);
        }
        return (!parts.is_empty()).then(|| format!("//{host}/{distro}/{}", parts.join("/")));
    }
    if unified.starts_with('/') && !unified.starts_with("//") && !unified.contains(':') {
        let mut parts = Vec::new();
        for seg in unified[1..].split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." || seg.eq_ignore_ascii_case(".git") || seg.ends_with([' ', '.']) {
                return None;
            }
            parts.push(seg);
        }
        return (!parts.is_empty()).then(|| format!("/{}", parts.join("/")));
    }
    None
}

/// 提取正文中的合法跨项目绝对路径 `@path` 提及（Windows 盘符、WSL UNC、POSIX 绝对路径，排除上传暂存目录），
/// 供 Codex `editMessage` 在删除旧跨项目 `@file` 时同步清除对应的旧 `UserInput::Mention`。
pub(crate) fn extract_inline_absolute_workspace_mentions(text: &str) -> Vec<String> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for span in scan_inline_mention_spans(text) {
        if results.len() >= MAX_INLINE_WORKSPACE_MENTIONS {
            break;
        }
        if let Some(norm) = normalize_inline_absolute_mention_path(&span.raw_path)
            && seen.insert(norm.clone())
        {
            results.push(norm);
        }
    }
    results
}

/// 将顶层 `quotes`（含顶部块级引用与行内短引用）保留在持久化队列项上。
pub(crate) fn sanitize_quotes_for_storage(quotes: &[QuotedReferenceInput]) -> Value {
    Value::Array(
        quotes
            .iter()
            .filter_map(|q| serde_json::to_value(q).ok())
            .collect(),
    )
}

/// 仅提取顶部块级引用写回 `composerDraft.quotes`，避免将行内短引用误写入顶部引用栏草稿。
pub(crate) fn sanitize_top_quotes_for_draft(quotes: &[QuotedReferenceInput]) -> Value {
    Value::Array(
        quotes
            .iter()
            .filter(|q| q.placement.as_deref() != Some("inline"))
            .filter_map(|q| serde_json::to_value(q).ok())
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_message_quote(text: &str) -> QuotedReferenceInput {
        QuotedReferenceInput {
            id: "q1".into(),
            kind: "message".into(),
            role: Some("assistant".into()),
            label: Some("AI 回复".into()),
            source_message_id: Some("msg-1".into()),
            source_thread_id: None,
            source_project_id: None,
            path: None,
            line_start: None,
            line_end: None,
            language: None,
            section: None,
            repository: None,
            location: None,
            file_kind: None,
            placement: None,
            prompt_range: None,
            text: text.into(),
        }
    }

    #[test]
    fn assembles_quote_before_prompt_with_adaptive_fence_and_line_ranges() {
        let quotes = vec![
            sample_message_quote("第一行内容\r\n第二行内容"),
            QuotedReferenceInput {
                id: "q2".into(),
                kind: "file".into(),
                role: None,
                label: None,
                source_message_id: None,
                source_thread_id: None,
                source_project_id: None,
                path: Some("src/lib.rs".into()),
                line_start: Some(10),
                line_end: Some(12),
                language: Some("rust".into()),
                section: None,
                repository: None,
                location: None,
                file_kind: None,
                placement: None,
                prompt_range: None,
                text: "let fence = \"```\";\nprintln!(\"{fence}\");".into(),
            },
        ];
        let assembled = assemble_message("请检查这两处逻辑", quotes, Some("cid-1".into())).unwrap();
        // 引用在前、提问在后
        assert!(
            assembled
                .assembled_prompt
                .starts_with("> [AI] 第一行内容\n> 第二行内容\n\n`src/lib.rs:L10-L12`\n````rust\n")
        );
        assert!(assembled.assembled_prompt.ends_with("\n\n请检查这两处逻辑"));
        // 含三反引号的内容自动升级为四反引号围栏
        assert!(
            assembled
                .assembled_prompt
                .contains("````rust\nlet fence = \"```\";\nprintln!(\"{fence}\");\n````")
        );

        let lines: Vec<&str> = assembled.assembled_prompt.split('\n').collect();
        let q0_range = assembled.entry.quotes[0].line_range;
        assert_eq!(
            lines[q0_range[0]..q0_range[1]],
            vec!["> [AI] 第一行内容", "> 第二行内容"]
        );
        let pr = assembled.entry.prompt_line_range.unwrap();
        assert_eq!(lines[pr[0]..pr[1]], vec!["请检查这两处逻辑"]);
    }

    #[test]
    fn allows_empty_prompt_with_quotes_and_rejects_goal_mode_and_outside_paths() {
        let assembled = assemble_message(
            "   ",
            vec![sample_message_quote("NullPointerException at line 42")],
            None,
        )
        .unwrap();
        assert_eq!(assembled.pure_prompt, "");
        assert_eq!(assembled.entry.prompt_line_range, None);
        assert_eq!(
            assembled.assembled_prompt,
            "> [AI] NullPointerException at line 42"
        );
        assert_eq!(
            default_title_source(&assembled.pure_prompt, &assembled.quotes),
            "NullPointerException at line 42"
        );

        for blocked in ["/goal 修好测试", "/goal"] {
            assert!(
                assemble_message(blocked, vec![sample_message_quote("hi")], None).is_err(),
                "{blocked} 属于目标模式，应继续禁止附带引用"
            );
        }
        assert!(
            assemble_message("/status 查一下", vec![sample_message_quote("hi")], None).is_ok(),
            "非目标模式的句首 `/` 技能或指令不应再被误拦截"
        );

        // 技能命令（如 Claude/AGY 句首 `/fai-ops 123`、裸技能 `/fai-ops`、命名空间技能 `/ns:skill`）允许正常附带引用，
        // 并采用「技能与提问在前、引用在后」组装以保证原生 CLI 能在首字符触发技能。
        let skill_with_args = assemble_message(
            "/fai-ops 123",
            vec![sample_message_quote("在 Elves 里给 Antigravity 查日志")],
            Some("cid-skill-1".into()),
        )
        .unwrap();
        assert_eq!(
            skill_with_args.assembled_prompt,
            "/fai-ops 123\n\n> [AI] 在 Elves 里给 Antigravity 查日志"
        );
        assert_eq!(skill_with_args.pure_prompt, "/fai-ops 123");
        assert_eq!(skill_with_args.entry.prompt_line_range, Some([0, 1]));
        assert_eq!(skill_with_args.entry.quotes[0].line_range, [2, 3]);
        assert!(matches_default_title(
            "/fai-ops 123",
            &skill_with_args.assembled_prompt,
            36
        ));

        let bare_skill = assemble_message(
            "/fai-ops",
            vec![sample_message_quote("单行引用内容")],
            Some("cid-skill-2".into()),
        )
        .unwrap();
        assert_eq!(
            bare_skill.assembled_prompt,
            "/fai-ops\n\n> [AI] 单行引用内容"
        );
        assert_eq!(bare_skill.entry.prompt_line_range, Some([0, 1]));
        assert_eq!(bare_skill.entry.quotes[0].line_range, [2, 3]);

        // 旁路投影既支持原样文本，也兼容 Claude 裸技能落盘重读时的单空格规整（`/fai-ops > [AI] ...`）。
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        store.register("thread-skill", skill_with_args.entry.clone());
        store.register("thread-skill", bare_skill.entry.clone());

        let mut item_with_args = json!({
            "type": "userMessage",
            "id": "u-skill-1",
            "clientUserMessageId": "cid-skill-1",
            "content": [{"type": "text", "text": skill_with_args.assembled_prompt}]
        });
        store.attach_item(Some("thread-skill"), &mut item_with_args);
        assert_eq!(item_with_args["quotePromptText"], "/fai-ops 123");
        assert_eq!(
            item_with_args["quotedReferences"].as_array().unwrap().len(),
            1
        );

        let mut item_claude_collapsed = json!({
            "type": "userMessage",
            "id": "u-skill-2",
            "clientUserMessageId": "cid-skill-2",
            "content": [{"type": "text", "text": "/fai-ops > [AI] 单行引用内容"}]
        });
        store.attach_item(Some("thread-skill"), &mut item_claude_collapsed);
        assert_eq!(item_claude_collapsed["quotePromptText"], "/fai-ops");
        assert_eq!(
            item_claude_collapsed["quotedReferences"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let naming = store
            .naming_prompt_for_message("thread-skill", "/fai-ops > [AI] 单行引用内容", 2000)
            .unwrap();
        assert!(naming.starts_with("/fai-ops\n[引用："));
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops > [AI] 单行引用内容",
            30
        ));

        assert!(validate_workspace_relative_path(r"C:\Users\junes\secret.txt").is_err());
        assert!(validate_workspace_relative_path("/etc/passwd").is_err());
        assert!(validate_workspace_relative_path("../outside.rs").is_err());
        assert!(validate_workspace_relative_path(".git/config").is_err());
        assert_eq!(
            validate_workspace_relative_path(r".\crates\elves-harness\src\lib.rs").unwrap(),
            "crates/elves-harness/src/lib.rs"
        );
    }

    #[test]
    fn store_projects_user_and_steering_items_without_overwriting_display_text_and_supports_fork_and_delete()
     {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        let assembled = assemble_message(
            "解释这个错误",
            vec![sample_message_quote("lock poisoned\r\nretry failed")],
            Some("client-99".into()),
        )
        .unwrap();
        store.register("thread-a", assembled.entry.clone());

        // 模拟 Claude 带图回读（lines().join("\n") 去 \r 尾换行）与旧 displayText 共存
        let mut user_item = json!({
            "type": "userMessage",
            "id": "u1",
            "clientUserMessageId": "client-99",
            "displayText": "legacy-display-keep",
            "content": [{"type": "text", "text": format!("{}\n", assembled.assembled_prompt)}]
        });
        store.attach_item(Some("thread-a"), &mut user_item);
        // 绝不覆写旧前端消费的 displayText
        assert_eq!(user_item["displayText"], "legacy-display-keep");
        assert_eq!(user_item["quotePromptText"], "解释这个错误");
        assert_eq!(user_item["quotedReferences"].as_array().unwrap().len(), 1);
        assert_eq!(user_item["quotedReferences"][0]["label"], "AI 回复");

        // 覆盖 Codex steeringUserMessage（input 字段）
        let mut steer_item = json!({
            "type": "steeringUserMessage",
            "id": "s1",
            "input": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("thread-a"), &mut steer_item);
        assert_eq!(steer_item["quotePromptText"], "解释这个错误");
        assert_eq!(steer_item["quotedReferences"].as_array().unwrap().len(), 1);

        // 分支浅拷贝到 thread-b 后删除 thread-a，thread-b 依然命中
        store.copy_thread("thread-a", "thread-b");
        store.remove_thread("thread-a");
        let mut deleted_item = json!({
            "type": "userMessage",
            "content": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("thread-a"), &mut deleted_item);
        assert!(deleted_item.get("quotedReferences").is_none());

        let mut forked_item = json!({
            "type": "userMessage",
            "content": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("thread-b"), &mut forked_item);
        assert_eq!(forked_item["quotePromptText"], "解释这个错误");
    }

    #[test]
    fn enforces_count_and_char_limits() {
        let too_many = json!(vec![sample_message_quote("a"); MAX_QUOTES + 1]);
        assert!(parse_and_validate_quotes(&too_many).is_err());

        let too_long_single = json!([sample_message_quote(
            &"x".repeat(MAX_SINGLE_QUOTE_CHARS + 1)
        )]);
        assert!(parse_and_validate_quotes(&too_long_single).is_err());

        let too_long_total = json!([
            sample_message_quote(&"a".repeat(4000)),
            sample_message_quote(&"b".repeat(4000)),
            sample_message_quote(&"c".repeat(4000)),
            sample_message_quote("d"),
        ]);
        assert!(parse_and_validate_quotes(&too_long_total).is_err());
    }

    #[test]
    fn pending_projection_is_read_only_and_never_cross_binds_existing_threads() {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        let assembled = assemble_message(
            "请复查",
            vec![sample_message_quote("相同摘录")],
            Some("cid-new".into()),
        )
        .unwrap();

        // 已存在的老会话先加载空桶
        store.ensure_thread_loaded("old-thread");
        // 新建会话在途暂存（thread_id = None）
        store.stage_pending("cid-new", None, assembled.entry.clone());

        // 老会话收到相同文本但不同 clientId 时，绝不能跨会话误绑 pending
        let mut old_item = json!({
            "type": "userMessage",
            "content": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("old-thread"), &mut old_item);
        assert!(old_item.get("quotedReferences").is_none());

        // 未落桶的新建会话收到首条实时事件时可纯内存只读投影，且不提前写盘
        let mut new_item = json!({
            "type": "userMessage",
            "clientUserMessageId": "cid-new",
            "content": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("brand-new-thread"), &mut new_item);
        assert_eq!(new_item["quotePromptText"], "请复查");
        // 丢弃 pending 后再查 brand-new-thread 不会命中，说明 attach_item 没有私自落盘
        store.discard_pending("cid-new");
        let mut after_discard = json!({
            "type": "userMessage",
            "clientUserMessageId": "cid-new",
            "content": [{"type": "text", "text": assembled.assembled_prompt}]
        });
        store.attach_item(Some("brand-new-thread"), &mut after_discard);
        assert!(after_discard.get("quotedReferences").is_none());
    }

    #[test]
    fn matches_default_title_handles_multiline_backtick_and_quote_only_first_messages() {
        // 多段纯提问 + 以反引号开头
        let multi = assemble_message(
            "`foo()` 为什么报错？\n\n第二段继续补充说明",
            vec![sample_message_quote("panic at foo")],
            None,
        )
        .unwrap();
        let expected_multi: String = "`foo()` 为什么报错？ 第二段继续补充说明"
            .chars()
            .take(30)
            .collect();
        assert!(matches_default_title(
            &expected_multi,
            &multi.assembled_prompt,
            30
        ));
        // 经 naming_prompt_source 生成的带 `[引用：...]` 文本也能匹配
        let naming = naming_prompt_source(&multi.pure_prompt, &multi.quotes);
        assert!(matches_default_title(&expected_multi, &naming, 30));
        // 手动修改后的自定义标题绝不误判为默认标题
        assert!(!matches_default_title(
            "用户手动起的标题",
            &multi.assembled_prompt,
            30
        ));

        // 空正文仅引用 workspaceFile
        let ws_only = assemble_message(
            "",
            vec![QuotedReferenceInput {
                id: "q-ws".into(),
                kind: "workspaceFile".into(),
                role: None,
                label: None,
                source_message_id: None,
                source_thread_id: None,
                source_project_id: None,
                path: Some("crates/elves-harness/src/lib.rs".into()),
                line_start: None,
                line_end: None,
                language: None,
                section: None,
                repository: None,
                location: None,
                file_kind: Some("file".into()),
                placement: None,
                prompt_range: None,
                text: String::new(),
            }],
            None,
        )
        .unwrap();
        assert!(matches_default_title(
            "lib.rs",
            &ws_only.assembled_prompt,
            36
        ));

        // 空正文仅引用文件片段
        let file_only = assemble_message(
            "",
            vec![QuotedReferenceInput {
                id: "q-f".into(),
                kind: "file".into(),
                role: None,
                label: None,
                source_message_id: None,
                source_thread_id: None,
                source_project_id: None,
                path: Some("src/main.rs".into()),
                line_start: Some(1),
                line_end: Some(2),
                language: Some("rust".into()),
                section: None,
                repository: None,
                location: None,
                file_kind: None,
                placement: None,
                prompt_range: None,
                text: "fn main() {\n    println!(\"ok\");\n}".into(),
            }],
            None,
        )
        .unwrap();
        let default_file_title = default_title_source("", &file_only.quotes);
        let clipped: String = default_file_title.chars().take(30).collect();
        assert!(matches_default_title(
            &clipped,
            &file_only.assembled_prompt,
            30
        ));

        // 回归 R2-03：超 2000 字长引用 + 短提问、以及引用 + 上传本地文件附件尾块，均须准确匹配默认标题。
        let long_quote = assemble_message(
            "帮我修复这个内存泄漏",
            vec![sample_message_quote(&"长日志内容".repeat(600))],
            None,
        )
        .unwrap();
        assert!(long_quote.assembled_prompt.chars().count() > 2500);
        assert!(matches_default_title(
            "帮我修复这个内存泄漏",
            &long_quote.assembled_prompt,
            30
        ));
        let with_files_tail = format!(
            "{}\n\n附加的本地文件和文件夹：\n\"report.log\"",
            long_quote.assembled_prompt
        );
        assert!(matches_default_title(
            "帮我修复这个内存泄漏",
            &with_files_tail,
            30
        ));
    }

    #[test]
    fn copy_thread_filtered_excludes_entries_after_fork_point_and_strips_internal_fields() {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        let m1 = assemble_message(
            "问题一",
            vec![sample_message_quote("摘录一")],
            Some("c1".into()),
        )
        .unwrap();
        let m2 = assemble_message(
            "问题二",
            vec![sample_message_quote("摘录二")],
            Some("c2".into()),
        )
        .unwrap();
        store.register("parent", m1.entry.clone());
        store.register("parent", m2.entry.clone());

        let mut keep = HashSet::new();
        keep.insert(m1.entry.hash.clone());
        store.copy_thread_filtered("parent", "forked", Some(&keep));

        let mut item1 = json!({"type": "userMessage", "content": [{"type": "text", "text": m1.assembled_prompt}]});
        let mut item2 = json!({"type": "userMessage", "content": [{"type": "text", "text": m2.assembled_prompt}]});
        store.attach_item(Some("forked"), &mut item1);
        store.attach_item(Some("forked"), &mut item2);
        assert!(item1.get("quotedReferences").is_some());
        assert!(item2.get("quotedReferences").is_none());

        let mut payload = json!({
            "text": "hi",
            "_workspaceMentions": [{"path": "/etc/passwd"}],
            "_previousQuoteWorkspacePaths": ["a"],
            "_quoteTitleSource": "spoof",
            "_quoteNamingSource": "spoof",
            "_namingInput": "spoof",
            "_queueEditFingerprint": "spoof"
        });
        strip_internal_fields(&mut payload);
        assert!(payload.get("_workspaceMentions").is_none());
        assert!(payload.get("_previousQuoteWorkspacePaths").is_none());
        assert!(payload.get("_quoteTitleSource").is_none());
        assert!(payload.get("_quoteNamingSource").is_none());
        assert!(payload.get("_namingInput").is_none());
        assert!(payload.get("_queueEditFingerprint").is_none());
        assert_eq!(payload["text"], "hi");
    }

    #[test]
    fn r3_architecture_regression_path_safety_naming_source_resolved_path_and_queue_edit() {
        // R3-A01：严格复用 elves_core::paths::safe_relative_path，拦截 ./C:/...、FILE:///...、NTFS ADS 与 .git. 尾随点绕过
        for bad in [
            "./C:/Users/victim/.ssh/id_rsa",
            r".\C:\Windows\win.ini",
            "./C:secret.txt",
            "FILE:///etc/passwd",
            "file:///etc/passwd",
            ".git./config",
            "src/foo.rs ",
            "src/foo:stream",
        ] {
            assert!(
                validate_workspace_relative_path(bad).is_err(),
                "非法路径必须被拒绝: {bad}"
            );
        }
        assert_eq!(
            validate_workspace_relative_path("./src/app.rs").unwrap(),
            "src/app.rs"
        );

        // R3-A02 & R3-A05：长引用（> 2500 字）通过 QuoteStore 单源还原纯提问置前命名文本，且落盘 resolved_path 单一真源
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        let mut assembled = assemble_message(
            "帮我修复登录超时重连 bug",
            vec![
                sample_message_quote(&"长输出日志".repeat(600)),
                QuotedReferenceInput {
                    id: "q-ws-link".into(),
                    kind: "workspaceFile".into(),
                    role: None,
                    label: None,
                    source_message_id: None,
                    source_thread_id: None,
                    source_project_id: None,
                    path: Some("src/alias.rs".into()),
                    line_start: None,
                    line_end: None,
                    language: None,
                    section: None,
                    repository: None,
                    location: None,
                    file_kind: Some("file".into()),
                    placement: None,
                    prompt_range: None,
                    text: String::new(),
                },
            ],
            Some("cid-r3".into()),
        )
        .unwrap();
        let mut resolved_map = HashMap::new();
        resolved_map.insert(
            (None, "src/alias.rs".into()),
            r"E:\repo\real\impl.rs".into(),
        );
        assembled.attach_resolved_workspace_paths_scoped(&resolved_map);
        store.register("thread-r3", assembled.entry.clone());

        let sanitized = store
            .naming_prompt_for_message("thread-r3", &assembled.assembled_prompt, 2000)
            .expect("带长引用的首条消息必须命中 QuoteStore 还原纯提问置前命名源");
        assert!(sanitized.starts_with("帮我修复登录超时重连 bug\n[引用："));
        // 普通以 `>` 开头但不属于 QuoteStore 的消息返回 None，绝不误伤
        assert!(
            store
                .naming_prompt_for_message("thread-r3", "> 普通引用块\n\n正常问题", 2000)
                .is_none()
        );

        let (resolved_targets, legacy_rels) = store.workspace_file_targets_for_thread("thread-r3");
        assert_eq!(resolved_targets, vec![r"E:\repo\real\impl.rs".to_owned()]);
        assert!(legacy_rels.is_empty());

        // R3-A03：editQueued 省略顶层 quotes 仅传 composerDraft.quotes 必须报错；旧版省略两者编辑含引用消息必须报 409
        let original = json!({
            "prompt": assembled.assembled_prompt,
            "quotes": [{"id": "q1", "kind": "message", "role": "assistant", "text": "旧引用"}],
            "_workspaceMentions": [{"name": "alias.rs", "path": r"E:\repo\real\impl.rs"}]
        });
        let spoof_draft_only = json!({
            "prompt": "/compact",
            "composerDraft": {
                "text": "/compact",
                "skills": [],
                "quotes": [{"id": "q1", "kind": "message", "role": "assistant", "text": "偷渡引用"}]
            }
        });
        assert!(crate::queue_input::edit_content(&original, &spoof_draft_only, false).is_err());

        let legacy_no_quotes = json!({ "prompt": "仅改文字" });
        let legacy_err =
            crate::queue_input::edit_content(&original, &legacy_no_quotes, false).unwrap_err();
        assert_eq!(
            legacy_err
                .downcast_ref::<ApiError>()
                .map(|e| e.status_code()),
            Some(409)
        );
        // A-02：旧版 queuedDraftEditing 客户端带 composerDraft 但不知 quotes 时也必须报 409，绝不静默清空引用
        let legacy_with_draft = json!({
            "prompt": "仅改文字",
            "composerDraft": { "text": "仅改文字", "skills": [] }
        });
        let legacy_draft_err =
            crate::queue_input::edit_content(&original, &legacy_with_draft, false).unwrap_err();
        assert_eq!(
            legacy_draft_err
                .downcast_ref::<ApiError>()
                .map(|e| e.status_code()),
            Some(409)
        );
        // A-03：任意写请求省略顶层 quotes 却偷渡非空 composerDraft.quotes 必须被 validate_draft 拒绝
        assert!(crate::queue_input::validate_draft(&spoof_draft_only).is_err());
    }

    #[test]
    fn slash_predicates_require_adjacent_command_name_without_whitespace() {
        for not_slash_cmd in ["/ goal", "/\ngoal", "/ hello", "/\nhello", "/", "/   "] {
            assert_eq!(
                leading_slash_command(not_slash_cmd),
                None,
                "{not_slash_cmd:?} 不应被误判为 /goal 或句首 /skill"
            );
        }
        // `/ goal` 和 `/\ngoal` 不是目标模式，应允许附带引用并按普通「引用在前、提问在后」组装。
        let spaced_goal = assemble_message(
            "/ goal 说明一下",
            vec![sample_message_quote("上下文")],
            None,
        )
        .unwrap();
        assert!(
            spaced_goal
                .assembled_prompt
                .starts_with("> [AI] 上下文\n\n/ goal 说明一下")
        );
        let newline_goal = assemble_message(
            "/\ngoal 说明一下",
            vec![sample_message_quote("上下文")],
            None,
        )
        .unwrap();
        assert!(
            newline_goal
                .assembled_prompt
                .starts_with("> [AI] 上下文\n\n/\ngoal 说明一下")
        );

        assert_eq!(leading_slash_command("/goal"), Some("goal"));
        assert_eq!(leading_slash_command("  /GOAL\n目标"), Some("GOAL"));
        assert!(leading_slash_command("/goal").is_some_and(|cmd| cmd.eq_ignore_ascii_case("goal")));
        assert_eq!(leading_slash_command("/fai-ops\n123"), Some("fai-ops"));
        assert_eq!(leading_slash_command("/ns:skill\t参数"), Some("ns:skill"));
    }

    #[test]
    fn collapsed_slash_skill_separator_restores_prompt_naming_and_aligns_line_ranges() {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);

        let quote_text = "第一行引用\n第二行引用";
        let cases = [
            ("/fai-ops\n123", "cid-nl1", [2usize, 4usize]),
            ("/fai-ops\n\n123", "cid-nl2", [2usize, 4usize]),
            ("/fai-ops   123", "cid-sp3", [2usize, 4usize]),
            ("/fai-ops\t123", "cid-tab", [2usize, 4usize]),
        ];

        for (idx, (prompt, cid, expected_range)) in cases.iter().enumerate() {
            let thread_id = format!("thread-collapsed-{idx}");
            let assembled = assemble_message(
                prompt,
                vec![sample_message_quote(quote_text)],
                Some((*cid).to_owned()),
            )
            .unwrap();
            assert!(
                assembled.entry.collapsed_hash.is_some(),
                "{prompt:?} 应记录 collapsed_hash"
            );
            assert!(
                assembled.entry.collapsed_separator.is_some(),
                "{prompt:?} 应记录 collapsed_separator"
            );
            store.register(&thread_id, assembled.entry.clone());

            // 模拟 Claude 原生将首词与参数间的非常规空白规整为单个空格后的落盘文本。
            let claude_collapsed = "/fai-ops 123\n\n> [AI] 第一行引用\n> 第二行引用";
            let mut item = json!({
                "type": "userMessage",
                "id": format!("u-{idx}"),
                "clientUserMessageId": cid,
                "content": [{"type": "text", "text": claude_collapsed}]
            });
            store.attach_item(Some(&thread_id), &mut item);
            assert_eq!(
                item["quotePromptText"], *prompt,
                "{prompt:?} attach_item 应还原原始 quotePromptText"
            );
            let refs = item["quotedReferences"].as_array().unwrap();
            assert_eq!(refs.len(), 1);
            let got_range = [
                refs[0]["lineRange"][0].as_u64().unwrap() as usize,
                refs[0]["lineRange"][1].as_u64().unwrap() as usize,
            ];
            assert_eq!(
                got_range, *expected_range,
                "{prompt:?} 下发给前端的 lineRange 须对齐规整后文本行号"
            );
            // 验证前端按规整后文本与下发 lineRange 切片可直接得到完整引用块。
            let collapsed_lines: Vec<&str> = claude_collapsed.split('\n').collect();
            assert_eq!(
                collapsed_lines[got_range[0]..got_range[1]],
                vec!["> [AI] 第一行引用", "> 第二行引用"]
            );

            // 自动命名同样须通过 collapsed_hash 命中并还原纯提问置前文本。
            let naming = store
                .naming_prompt_for_message(&thread_id, claude_collapsed, 2000)
                .expect("naming_prompt_for_message 必须命中 collapsed_hash");
            assert!(
                naming.starts_with(&format!("{prompt}\n[引用：")),
                "naming={naming:?} 应以原提问开头"
            );
        }

        // 裸技能 `/fai-ops` 带引用被 Claude 规整为单行 `/fai-ops > [AI] ...` 时，
        // 保持原 lineRange [2, 4] 不平移，交由前端 `maxEnd > lines.length` 展开逻辑还原。
        let bare = assemble_message(
            "/fai-ops",
            vec![sample_message_quote(quote_text)],
            Some("cid-bare".into()),
        )
        .unwrap();
        assert_eq!(bare.entry.quotes[0].line_range, [2, 4]);
        store.register("thread-bare", bare.entry.clone());
        let mut bare_item = json!({
            "type": "userMessage",
            "id": "u-bare",
            "clientUserMessageId": "cid-bare",
            "content": [{"type": "text", "text": "/fai-ops > [AI] 第一行引用\n> 第二行引用"}]
        });
        store.attach_item(Some("thread-bare"), &mut bare_item);
        assert_eq!(bare_item["quotePromptText"], "/fai-ops");
        assert_eq!(bare_item["quotedReferences"][0]["lineRange"], json!([2, 4]));
    }

    #[test]
    fn matches_default_title_does_not_misclassify_manual_title_for_quoted_slash_args() {
        let raw = "/fai-ops > 检查这段\n\n> [AI] 内容";
        // 用户手动将标题改为 `/fai-ops` 时，不得因过早展开将 `> 检查这段` 当作尾部引用而误判为默认标题。
        assert!(
            !matches_default_title("/fai-ops", raw, 30),
            "带参 `/fai-ops > 检查这段` 带引用时，手动标题 `/fai-ops` 绝不能误判为默认标题"
        );
        // 原真实默认标题（完整纯提问）仍应准确命中。
        assert!(matches_default_title("/fai-ops > 检查这段", raw, 30));
        // Claude 规整的裸技能单行形态（无空行分隔）仍应回退展开并命中。
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops > [AI] 内容",
            30
        ));

        // Claude 裸技能 + ≥2 条引用规整形态（第 1 条引用并到第 0 行、第 2 条引用由空行分隔）也必须准确命中默认标题。
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops > [AI] 引用一\n\n> [AI] 引用二",
            30
        ));
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops 引用文件：`src/a.rs`\n\n> [AI] 引用二",
            30
        ));
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops `src/a.rs:L1-L2`\n```rs\nfn a(){}\n```\n\n> [AI] 引用二",
            30
        ));
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops `docs/guide.md · 安装`\n> 文档摘录\n\n> [AI] 引用二",
            30
        ));
        assert!(matches_default_title(
            "/fai-ops",
            "/fai-ops ```rs\nfn a(){}\n```\n\n> [AI] 引用二",
            30
        ));
    }

    #[test]
    fn extract_inline_workspace_mentions_covers_paths_quotes_exclusions_and_limit() {
        // 普通路径、目录尾 /、含空格 @"..."、\" 转义、允许左边界与尾部标点剥离
        let text = concat!(
            "请检查 @src/main.rs, (@crates/elves-harness/src/lib.rs) 和 @src/features/。\n",
            "还有 [@src/app/[id]/page.tsx]，【@docs/guide.md】与 @\"my dir/sub file.txt\" ",
            "以及 @\"dir/a\\\"b.txt\" 和 @\"my folder/\"。\n",
            "忽略邮箱 user@example.com 与 foo@src/nope.rs，",
            "忽略行内代码 `@src/inline.rs` 与 ``@src/inline2.rs``，",
            "忽略非法 @../outside.txt @.git/config @/etc/passwd @C:/Windows/win.ini。\n",
            "```rust\n// @src/in_fence.rs\n```\n",
            "重复 @./src/main.rs 与 @src/main.rs 不重复输出，最后补 @README.md?"
        );
        let extracted = extract_inline_workspace_mentions(text);
        assert_eq!(
            extracted,
            vec![
                "src/main.rs",
                "crates/elves-harness/src/lib.rs",
                "src/features",
                "src/app/[id]/page.tsx",
                "docs/guide.md",
                "my dir/sub file.txt",
                "dir/a\"b.txt",
                "my folder",
                "README.md",
            ]
        );

        // 逗号紧邻分隔与未闭合带引号不跨行，且不影响同行/下一行合法提及
        assert_eq!(
            extract_inline_workspace_mentions("@src/a.rs,@src/b.rs;@src/c.rs"),
            vec!["src/a.rs", "src/b.rs", "src/c.rs"]
        );
        let multiline_quote = "@\"unclosed @src/same_line.rs\n@src/next_line.rs";
        assert_eq!(
            extract_inline_workspace_mentions(multiline_quote),
            vec!["src/same_line.rs", "src/next_line.rs"]
        );

        // 超过 32 条上限按出现顺序截断至 32 条
        let many = (0..40)
            .map(|idx| format!("@src/file_{idx}.rs"))
            .collect::<Vec<_>>()
            .join(" ");
        let capped = extract_inline_workspace_mentions(&many);
        assert_eq!(capped.len(), MAX_INLINE_WORKSPACE_MENTIONS);
        assert_eq!(capped[0], "src/file_0.rs");
        assert_eq!(capped[31], "src/file_31.rs");
    }

    #[test]
    fn assembles_inline_short_quotes_alone_and_mixed_with_top_quotes() {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);

        // 1) 仅行内短引用：不额外生成顶部块，直接保持自然语序，按 Unicode 码点校验 promptRange 并精确投影。
        let inline_text_prompt = "使用「暗色 2」并调用 `handleSubmit` 处理";
        let chars: Vec<char> = inline_text_prompt.chars().collect();
        let find_range = |needle: &str| -> [usize; 2] {
            let needle_chars: Vec<char> = needle.chars().collect();
            let start = chars
                .windows(needle_chars.len())
                .position(|w| w == needle_chars.as_slice())
                .unwrap();
            [start, start + needle_chars.len()]
        };
        let mut q_inline_msg = sample_message_quote("暗色 2");
        q_inline_msg.id = "iq-1".into();
        q_inline_msg.placement = Some("inline".into());
        q_inline_msg.prompt_range = Some(find_range("「暗色 2」"));

        let mut q_inline_code = sample_message_quote("handleSubmit");
        q_inline_code.id = "iq-2".into();
        q_inline_code.kind = "code".into();
        q_inline_code.placement = Some("inline".into());
        q_inline_code.prompt_range = Some(find_range("`handleSubmit`"));

        let inline_only = assemble_message(
            inline_text_prompt,
            vec![q_inline_code.clone(), q_inline_msg.clone()],
            Some("cid-inline-1".into()),
        )
        .unwrap();
        assert_eq!(inline_only.assembled_prompt, inline_text_prompt);
        assert_eq!(inline_only.pure_prompt, inline_text_prompt);
        assert_eq!(inline_only.entry.quotes.len(), 2);
        assert_eq!(inline_only.entry.quotes[0].id, "iq-1");
        assert_eq!(
            inline_only.entry.quotes[0].placement.as_deref(),
            Some("inline")
        );
        assert_eq!(
            inline_only.entry.quotes[0].prompt_range,
            q_inline_msg.prompt_range
        );
        assert_eq!(inline_only.entry.quotes[1].id, "iq-2");
        assert_eq!(
            naming_prompt_source(&inline_only.pure_prompt, &inline_only.quotes),
            inline_text_prompt
        );

        store.register("thread-inline", inline_only.entry.clone());
        let mut projected = json!({
            "type": "userMessage",
            "id": "u-inline-1",
            "clientId": "cid-inline-1",
            "content": [{"type": "text", "text": inline_only.assembled_prompt}]
        });
        store.attach_item(Some("thread-inline"), &mut projected);
        assert_eq!(projected["quotePromptText"], inline_text_prompt);
        assert_eq!(projected["quotedReferences"].as_array().unwrap().len(), 2);
        assert_eq!(projected["quotedReferences"][0]["placement"], "inline");
        assert_eq!(
            projected["quotedReferences"][0]["promptRange"],
            json!(q_inline_msg.prompt_range.unwrap())
        );

        // 2) 长引用（顶部）+ 短引用（行内）混合：顶部放长上下文块，正文末尾保持自然语句。
        let top_long = sample_message_quote("第一行长上下文\n第二行长上下文");
        let mixed = assemble_message(
            inline_text_prompt,
            vec![top_long, q_inline_msg.clone()],
            Some("cid-mixed-1".into()),
        )
        .unwrap();
        assert_eq!(
            mixed.assembled_prompt,
            format!("> [AI] 第一行长上下文\n> 第二行长上下文\n\n{inline_text_prompt}")
        );
        assert_eq!(
            sanitize_top_quotes_for_draft(&mixed.quotes)
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // 3) 行内区间与正文不匹配时必须拒绝。
        let mut mismatched = q_inline_msg;
        mismatched.prompt_range = Some([0, 2]);
        assert!(assemble_message(inline_text_prompt, vec![mismatched], None).is_err());

        // 4) 超长或多行内容不允许声明为 inline。
        let mut too_long = sample_message_quote(&"字".repeat(MAX_INLINE_QUOTE_CHARS + 1));
        too_long.placement = Some("inline".into());
        too_long.prompt_range = Some([0, MAX_INLINE_QUOTE_CHARS + 3]);
        assert!(assemble_message(&format!("「{}」", too_long.text), vec![too_long], None).is_err());
    }

    #[test]
    fn normalize_mention_cmp_path_respects_extended_prefixes_wsl_unc_and_lowercase_posix() {
        let win_case = |win: &'static str, non_win: &'static str| {
            if cfg!(windows) { win } else { non_win }
        };
        for (raw, lowercase_posix, expected) in [
            (
                r"\\?\UNC\wsl.localhost\Ubuntu\Home\Repo\",
                true,
                win_case("//wsl/ubuntu/home/repo", "//wsl/ubuntu/Home/Repo"),
            ),
            (
                r"\\?\unc\WSL$\Ubuntu\Home\Repo",
                false,
                "//wsl/ubuntu/Home/Repo",
            ),
            (r"\\wsl.localhost\Ubuntu\", true, "//wsl/ubuntu"),
            ("//wsl$/Ubuntu///", false, "//wsl/ubuntu"),
            (
                r"  \\?\E:\Work\Repo\  ",
                true,
                win_case("e:/work/repo", "E:/Work/Repo"),
            ),
            (
                "//?/E:/Work/Repo/",
                false,
                win_case("e:/work/repo", "E:/Work/Repo"),
            ),
            (
                "/home/User/Repo/",
                true,
                win_case("/home/user/repo", "/home/User/Repo"),
            ),
            ("/home/User/Repo/", false, "/home/User/Repo"),
            ("   ", false, ""),
            (r"\\wsl.localhost\", true, "//wsl.localhost"),
        ] {
            assert_eq!(
                normalize_mention_cmp_path(raw, lowercase_posix),
                expected,
                "raw={raw:?}, lowercase_posix={lowercase_posix}"
            );
        }
    }

    #[test]
    fn pending_entry_matches_covers_thread_modes_and_hash_variants() {
        let make_pending =
            |thread_id: Option<&str>, hash: &str, collapsed: Option<&str>| PendingQuoteEntry {
                thread_id: thread_id.map(str::to_owned),
                entry: MessageQuoteEntry {
                    hash: hash.to_owned(),
                    collapsed_hash: collapsed.map(str::to_owned),
                    collapsed_separator: None,
                    client_user_message_id: None,
                    prompt_line_range: None,
                    quotes: Vec::new(),
                    updated_at_ms: 1,
                },
            };
        let cases = [
            // (pending_tid, hash, collapsed, target_digest, thread_match, use_collapsed, expected)
            (
                Some("t1"),
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::Exact("t1"),
                false,
                true,
            ),
            (
                Some("t1"),
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::Exact("t2"),
                false,
                false,
            ),
            (
                None,
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::Exact("t1"),
                false,
                false,
            ),
            (
                None,
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::Unassigned,
                false,
                true,
            ),
            (
                Some("t1"),
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::Unassigned,
                false,
                false,
            ),
            (
                None,
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::AnyOrExact("t1"),
                false,
                true,
            ),
            (
                Some("t1"),
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::AnyOrExact("t1"),
                false,
                true,
            ),
            (
                Some("t2"),
                "h1",
                Some("c1"),
                "h1",
                PendingThreadMatch::AnyOrExact("t1"),
                false,
                false,
            ),
            (
                Some("t1"),
                "h1",
                Some("c1"),
                "c1",
                PendingThreadMatch::Exact("t1"),
                true,
                true,
            ),
            (
                Some("t1"),
                "h1",
                None,
                "h1",
                PendingThreadMatch::Exact("t1"),
                true,
                false,
            ),
            (
                None,
                "h1",
                Some("c1"),
                "c1",
                PendingThreadMatch::Unassigned,
                true,
                true,
            ),
            (
                None,
                "h1",
                Some("c1"),
                "c1",
                PendingThreadMatch::AnyOrExact("t1"),
                true,
                true,
            ),
            (
                Some("t2"),
                "h1",
                Some("c1"),
                "c1",
                PendingThreadMatch::AnyOrExact("t1"),
                true,
                false,
            ),
        ];
        for (pending_tid, hash, collapsed, target, mode, use_collapsed, expected) in cases {
            let pending = make_pending(pending_tid, hash, collapsed);
            assert_eq!(
                pending_entry_matches(&pending, target, mode, use_collapsed),
                expected
            );
        }
    }

    #[test]
    fn find_matching_entry_covers_hash_and_collapsed_modes() {
        let make_entry =
            |hash: &str, collapsed: Option<&str>, cid: Option<&str>, ts: u64| MessageQuoteEntry {
                hash: hash.to_owned(),
                collapsed_hash: collapsed.map(str::to_owned),
                collapsed_separator: None,
                client_user_message_id: cid.map(str::to_owned),
                prompt_line_range: None,
                quotes: Vec::new(),
                updated_at_ms: ts,
            };
        let entries = vec![
            make_entry("h1", Some("c1"), Some("cid-1"), 1),
            make_entry("h1", Some("c1"), Some("cid-2"), 2),
            make_entry("h2", None, Some("cid-3"), 3),
        ];
        for (client_id, digest, use_collapsed, expected_ts) in [
            (Some("cid-1"), "h1", false, Some(1)),
            (Some("cid-miss"), "h1", false, Some(2)),
            (None, "h1", false, Some(2)),
            (Some("cid-1"), "c1", true, Some(1)),
            (Some("cid-miss"), "c1", true, Some(2)),
            (None, "c1", true, Some(2)),
            (None, "h2", true, None),
            (None, "missing", false, None),
        ] {
            let got = find_matching_entry(&entries, client_id, digest, use_collapsed)
                .map(|entry| entry.updated_at_ms);
            assert_eq!(got, expected_ts);
        }
    }

    #[test]
    fn lookup_entry_for_attach_covers_priority_and_hash_modes() {
        let make_entry =
            |hash: &str, collapsed: Option<&str>, cid: Option<&str>, ts: u64| MessageQuoteEntry {
                hash: hash.to_owned(),
                collapsed_hash: collapsed.map(str::to_owned),
                collapsed_separator: None,
                client_user_message_id: cid.map(str::to_owned),
                prompt_line_range: None,
                quotes: Vec::new(),
                updated_at_ms: ts,
            };
        let mut cache = CacheState::default();
        cache.insert(
            "t-known".into(),
            ThreadQuoteBucket {
                thread_id: "t-known".into(),
                entries: vec![make_entry("h-bucket", Some("c-bucket"), Some("cid-b"), 10)],
                updated_at_ms: 10,
            },
        );
        cache.stage_pending(
            "cid-p".into(),
            Some("t-known".into()),
            make_entry("h-cid", Some("c-cid"), Some("cid-p"), 20),
        );
        cache.stage_pending(
            "other-key".into(),
            Some("t-known".into()),
            make_entry("h-exact", Some("c-exact"), None, 30),
        );
        cache.stage_pending(
            "new-key".into(),
            None,
            make_entry("h-unassigned", Some("c-unassigned"), None, 40),
        );

        for (tid, cid, digest, use_collapsed, expected_ts) in [
            ("t-known", Some("cid-b"), "h-bucket", false, Some(10)),
            ("t-known", Some("cid-b"), "c-bucket", true, Some(10)),
            ("t-known", Some("cid-p"), "h-cid", false, Some(20)),
            ("t-known", Some("cid-p"), "c-cid", true, Some(20)),
            ("t-known", None, "h-exact", false, Some(30)),
            ("t-known", None, "c-exact", true, Some(30)),
            // 已知旧会话不得被未分配 pending 误绑
            ("t-known", None, "h-unassigned", false, None),
            ("t-known", None, "c-unassigned", true, None),
            // 尚未落桶的新建会话允许未分配 pending 兜底
            ("t-new", None, "h-unassigned", false, Some(40)),
            ("t-new", None, "c-unassigned", true, Some(40)),
        ] {
            let got = cache
                .lookup_entry_for_attach(tid, cid, digest, use_collapsed)
                .map(|entry| entry.updated_at_ms);
            assert_eq!(got, expected_ts);
        }
    }

    #[test]
    fn resolve_cached_quote_match_covers_direct_collapsed_and_expanded_paths() {
        let dir = tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        let store = QuoteStore::new(db);
        let make_entry =
            |hash: &str, collapsed: Option<&str>, sep: Option<&str>, ts: u64| MessageQuoteEntry {
                hash: hash.to_owned(),
                collapsed_hash: collapsed.map(str::to_owned),
                collapsed_separator: sep.map(str::to_owned),
                client_user_message_id: None,
                prompt_line_range: None,
                quotes: Vec::new(),
                updated_at_ms: ts,
            };
        let direct_entry = make_entry("d-direct", None, None, 1);
        let sep_entry = make_entry("d-orig", Some("d-sep"), Some("\n"), 2);
        let no_sep_entry = make_entry("d-orig2", Some("d-nosep"), None, 3);
        let expanded_entry = make_entry("d-exp", None, None, 4);

        let cases = [
            // (digest, direct_text, restore_input, collapsed_expanded, expanded_digest, expected)
            (
                "d-direct",
                "  /skill arg  ",
                "/skill arg",
                None,
                None,
                Some((1u64, "  /skill arg  ".to_owned(), None)),
            ),
            (
                "d-sep",
                "/skill arg",
                "/skill arg",
                Some("/skill\n\narg".to_owned()),
                Some("d-exp"),
                Some((2u64, "/skill\narg".to_owned(), Some("\n".to_owned()))),
            ),
            (
                "d-nosep",
                "/skill arg",
                "/skill arg",
                Some("/skill\n\narg".to_owned()),
                None,
                Some((3u64, "/skill\n\narg".to_owned(), None)),
            ),
            ("d-nosep", "/skill arg", "/skill arg", None, None, None),
            (
                "d-miss",
                "/skill arg",
                "/skill arg",
                Some("/skill\n\narg".to_owned()),
                Some("d-exp"),
                Some((4u64, "/skill\n\narg".to_owned(), None)),
            ),
            ("d-miss", "/skill arg", "/skill arg", None, None, None),
        ];

        for (digest, direct_text, restore_input, collapsed_expanded, expanded_digest, expected) in
            cases
        {
            let got = store
                .resolve_cached_quote_match(
                    digest,
                    direct_text,
                    restore_input,
                    collapsed_expanded,
                    expanded_digest,
                    |_, target, use_collapsed| match (target, use_collapsed) {
                        ("d-direct", false) => Some(direct_entry.clone()),
                        ("d-sep", true) => Some(sep_entry.clone()),
                        ("d-nosep", true) => Some(no_sep_entry.clone()),
                        ("d-exp", false) => Some(expanded_entry.clone()),
                        _ => None,
                    },
                )
                .map(|(entry, text, sep)| (entry.updated_at_ms, text, sep));
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn attach_resolved_workspace_paths_scoped_covers_project_scope_and_fallback() {
        let make_ws_quote = |id: &str, project_id: Option<&str>, path: &str| QuotedReferenceInput {
            id: id.into(),
            kind: "workspaceFile".into(),
            role: None,
            label: None,
            source_message_id: None,
            source_thread_id: None,
            source_project_id: project_id.map(str::to_owned),
            path: Some(path.into()),
            line_start: None,
            line_end: None,
            language: None,
            section: None,
            repository: None,
            location: None,
            file_kind: Some("file".into()),
            placement: None,
            prompt_range: None,
            text: String::new(),
        };
        let mut msg_quote = sample_message_quote("普通引用");
        msg_quote.path = Some("src/shared.rs".into());
        let mut assembled = assemble_message(
            "检查文件",
            vec![
                make_ws_quote("q-scoped", Some("proj-a"), "src/shared.rs"),
                make_ws_quote("q-fallback", Some("proj-b"), "src/shared.rs"),
                make_ws_quote("q-unscoped", None, "src/shared.rs"),
                make_ws_quote("q-only-scoped", None, "src/only_a.rs"),
                msg_quote,
            ],
            None,
        )
        .unwrap();

        // 空表不改写
        assembled.attach_resolved_workspace_paths_scoped(&HashMap::new());
        assert!(
            assembled
                .entry
                .quotes
                .iter()
                .all(|q| q.resolved_path.is_none())
        );

        let mut resolved = HashMap::new();
        resolved.insert(
            (Some("proj-a".into()), "src/shared.rs".into()),
            r"E:\proj-a\src\shared.rs".into(),
        );
        resolved.insert(
            (None, "src/shared.rs".into()),
            r"E:\default\src\shared.rs".into(),
        );
        resolved.insert(
            (Some("proj-a".into()), "src/only_a.rs".into()),
            r"E:\proj-a\src\only_a.rs".into(),
        );
        assembled.attach_resolved_workspace_paths_scoped(&resolved);

        let expected = [
            ("q-scoped", Some(r"E:\proj-a\src\shared.rs")),
            ("q-fallback", Some(r"E:\default\src\shared.rs")),
            ("q-unscoped", Some(r"E:\default\src\shared.rs")),
            ("q-only-scoped", None),
        ];
        for (id, want) in expected {
            let got = assembled
                .entry
                .quotes
                .iter()
                .find(|q| q.id == id)
                .and_then(|q| q.resolved_path.as_deref());
            assert_eq!(got, want, "quote id={id}");
        }
        assert!(
            assembled
                .entry
                .quotes
                .iter()
                .find(|q| q.kind == "message")
                .and_then(|q| q.resolved_path.as_deref())
                .is_none()
        );
    }
}
