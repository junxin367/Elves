//! Antigravity 本地转录同步、外部媒体还原、托管租约与外部占用探测。

use super::*;

/// 将 WSL 占用探测返回的命中类型归一化为静态原因标签（`"presence_lock"` 或 `"wsl_proc_fd"`）。
pub(super) fn normalize_wsl_occupancy_kind(kind: &str) -> &'static str {
    if kind == "presence_lock" {
        "presence_lock"
    } else {
        "wsl_proc_fd"
    }
}

impl Antigravity {
    pub(super) async fn probe_transcript_file_len(&self, c: &Conversation) -> Option<u64> {
        if c.native_id.is_empty() {
            return None;
        }
        let root = self.resolve_gemini_root(&c.config).await?;
        let native_id = c.native_id.clone();
        tokio::task::spawn_blocking(move || {
            local_store::find_metrics_transcript_file(&root, &native_id).map(|(_, _, len)| len)
        })
        .await
        .ok()
        .flatten()
    }

    pub(super) async fn rewind_last_message_via_tui(
        &self,
        c: &Conversation,
        expected_text: &str,
        pty_ready: tokio::sync::oneshot::Sender<()>,
    ) -> anyhow::Result<rewind_tui::RewindOutcome> {
        #[cfg(test)]
        if let Some(handler) = self.test_rewind_override.lock().unwrap().clone() {
            let _ = pty_ready.send(());
            return handler(c, expected_text);
        }
        let rewind_lease = self.acquire_owned_session_lease(
            &c.config.instance_id(),
            &c.native_id,
            Some(&c.id),
            "rewind_tui",
        );
        rewind_tui::rewind_last_message(
            &c.config,
            &c.id,
            &c.native_id,
            &c.cwd,
            &c.linux_cwd,
            expected_text,
            pty_ready,
            rewind_lease,
        )
        .await
    }

    /// 末条消息执行不可逆 `/rewind` 前强制核对并同步最新本地原生转录（Fail-Closed）：
    /// 转录缺失、超 32 MiB、损坏或不含可回退用户轮次时一律拒绝，避免把外部新增轮次或上一轮误回退。
    pub(super) async fn sync_local_transcript_strict_for_edit(
        &self,
        id: &str,
        c: &Conversation,
    ) -> anyhow::Result<()> {
        let start_settle_gen = self.current_passive_settle_gen(id);
        let gemini_root = self.resolve_gemini_root(&c.config).await.ok_or_else(|| {
            error(
                503,
                "无法定位该实例的 Antigravity 本地目录，已取消 /rewind 编辑",
            )
        })?;
        let native_id = c.native_id.clone();
        let probe_root = gemini_root.clone();
        let probe_id = native_id.clone();
        let found = tokio::task::spawn_blocking(move || {
            local_store::find_metrics_transcript_file(&probe_root, &probe_id)
        })
        .await
        .context("本地转录预检任务异常")?;
        if let Some((_, _, file_len)) = found
            && c.rewound_transcript_len
                .is_some_and(|rewound_len| file_len <= rewound_len)
        {
            // 文件尚未增长超过上次 `/rewind` 水位，无外部新追加内容，保留当前托管轮次视图继续校验。
            return Ok(());
        }
        let read_root = gemini_root.clone();
        let read_id = native_id.clone();
        let (read_result, tail_snap) = tokio::task::spawn_blocking(move || {
            let read_result = local_store::read_local_transcript_checked(&read_root, &read_id);
            let tail = local_store::read_local_transcript_tail_snapshot(&read_root, &read_id);
            (read_result, tail)
        })
        .await
        .context("本地转录读取任务异常")?;
        let parsed = match read_result {
            local_store::LocalTranscriptRead::Ok(parsed) => parsed,
            local_store::LocalTranscriptRead::NotFound => {
                return Err(error(
                    503,
                    "未找到该 Antigravity 会话的本地转录记录，无法确认末条消息已落盘，已取消 /rewind 编辑",
                ));
            }
            local_store::LocalTranscriptRead::TooLarge => {
                return Err(error(
                    413,
                    "该 Antigravity 会话的本地转录超过 32 MiB，无法确认末条消息同步状态，已取消 /rewind 编辑",
                ));
            }
            local_store::LocalTranscriptRead::Unreadable => {
                return Err(error(
                    422,
                    "该 Antigravity 会话的本地转录损坏或无法解析，已取消 /rewind 编辑",
                ));
            }
        };
        if parsed.turns.is_empty() {
            return Err(error(
                409,
                "Antigravity 原生转录中尚未记录可回退的用户消息，已取消 /rewind 编辑",
            ));
        }
        let (tail_changed, reverted) = {
            let mut saved = self.saved.lock().await;
            let conv = saved
                .conversations
                .get_mut(id)
                .filter(|conv| !conv.deleted)
                .ok_or_else(|| error(404, "Antigravity 会话不存在"))?;
            // 编辑前严格同步读盘期间若并发发生被动唤醒激活/收敛或新受管执行，
            // 严禁拿过期读盘覆写刚清零的转录水位并放行不可逆 /rewind，立即返回 409。
            if conv.active()
                || conv.compacting()
                || self.current_passive_settle_gen(id) != start_settle_gen
            {
                return Err(error(
                    409,
                    "Antigravity 会话在核对期间发生了新的原生执行，请取消后重新编辑",
                ));
            }
            if conv.native_id == c.native_id && conv.edit_history_head == c.edit_history_head {
                let outcome = conv.sync_local_turns_with_spawns(
                    parsed.turns,
                    &parsed.checkpoints,
                    &parsed.subagent_spawns,
                    &parsed.rewound_turns,
                );
                if let Some(last) = parsed.checkpoints.last() {
                    conv.observed_checkpoint_step = Some(
                        conv.observed_checkpoint_step
                            .unwrap_or_default()
                            .max(last.signature()),
                    );
                }
                let prev_canonical_watermark = conv.passive_wakeup.effective_canonical_watermark(
                    conv.local_transcript_mtime_ms,
                    conv.local_transcript_len,
                );
                conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
                conv.history_loaded = true;
                conv.local_transcript_mtime_ms = parsed.mtime_ms;
                conv.local_transcript_len = parsed.file_len;
                conv.passive_wakeup.record_observed_tail(
                    &tail_snap,
                    prev_canonical_watermark,
                    Some((parsed.mtime_ms, parsed.file_len)),
                );
                if conv.rewound_transcript_len.is_some_and(|rewound_len| {
                    found.map_or(parsed.file_len, |(_, _, len)| len) > rewound_len
                }) {
                    conv.rewound_transcript_len = None;
                }
                if outcome.tail_changed && outcome.latest_external_at_ms > conv.updated_at {
                    conv.updated_at = outcome.latest_external_at_ms;
                }
                let persisted = self.persist_locked(&mut saved, Some(id)).await.is_ok();
                (outcome.tail_changed, persisted && outcome.reverted)
            } else {
                (false, false)
            }
        };
        if reverted {
            // 外部 `/rewind` 让已展示的轮次被移除：先通知前端清掉该会话的缓存与待确认展示，再触发重读。
            self.publish(json!({
                "method": "remote/threadReverted",
                "params": { "threadId": id }
            }));
        }
        if tail_changed {
            self.publish(json!({
                "method": "remote/resync",
                "params": { "threadId": id, "reason": "antigravity_external_turns_synced" }
            }));
        }
        Ok(())
    }
}

/// 从外部本地转录同步而来的 `.user_uploaded/` 媒体还原结果：
/// - `images` 还原为 `dataUrl` 进入 `payload["images"]`（受 `image_adapter` 统一 30 MiB 共享预算适配）；
/// - `media_blocks` 还原为受信任内部结构化载荷，供 `/rewind` 重发时保留音频 / 视频 / PDF 原生多模态块。
#[derive(Default, Debug)]
pub(super) struct ResolvedExternalMedia {
    pub(super) images: Vec<Value>,
    pub(super) media_blocks: Vec<Value>,
}

impl Antigravity {
    /// 兼容入口：仅返回外部消息中的图片还原项；任一外部媒体缺失、越界或超限时 Fail-Closed 拒绝编辑。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) async fn resolve_external_media_images(
        &self,
        c: &Conversation,
        original: &Value,
    ) -> anyhow::Result<Vec<Value>> {
        self.resolve_external_media(c, original)
            .await
            .map(|resolved| resolved.images)
    }

    /// 为外部/本地转录同步而来的带媒体用户消息安全还原 `.user_uploaded/` 下的图片与音频/视频/PDF；
    /// 对齐 `agy 1.5.27` 单媒体 20 MiB 与总媒体 30 MiB 上限，逐级防符号链接/重解析点与越界，
    /// 任一外部媒体无法安全读取时 Fail-Closed 拒绝编辑，防止编辑后静默丢附件。
    pub(super) async fn resolve_external_media(
        &self,
        c: &Conversation,
        original: &Value,
    ) -> anyhow::Result<ResolvedExternalMedia> {
        let Some(media) = elves_protocol_types::ItemRef::new(original).agy_external_media() else {
            return Ok(ResolvedExternalMedia::default());
        };
        if media.is_empty() {
            return Ok(ResolvedExternalMedia::default());
        }
        let gemini_root = self.resolve_gemini_root(&c.config).await.ok_or_else(|| {
            error(
                409,
                "无法访问该外部消息的媒体附件，已取消编辑以避免丢失附件",
            )
        })?;
        let native_id = c.native_id.clone();
        // 仅允许从当前原生会话或其历史 `/rewind` 换绑遗留会话（superseded_native_ids）的 `.user_uploaded/` 还原，
        // 既支持单轮 `/rewind` 换绑后二次编辑继续找回原附件，又严防越界访问其他会话目录。
        let mut allowed_native_ids = HashSet::new();
        if local_store::valid_native_id(&native_id) {
            allowed_native_ids.insert(native_id.clone());
        }
        for prev in &c.superseded_native_ids {
            if local_store::valid_native_id(prev) {
                allowed_native_ids.insert(prev.clone());
            }
        }
        if allowed_native_ids.is_empty() {
            return Err(error(
                409,
                "该外部消息的原生会话标识无效，已取消编辑以避免丢失附件",
            ));
        }
        let entries: Vec<(String, String, String)> = media
            .iter()
            .map(|entry| {
                let source_native = entry["sourceNativeId"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&native_id)
                    .to_owned();
                (
                    entry["mimeType"].as_str().unwrap_or("").to_owned(),
                    entry["fileName"].as_str().unwrap_or("").to_owned(),
                    source_native,
                )
            })
            .collect();
        tokio::task::spawn_blocking(move || -> anyhow::Result<ResolvedExternalMedia> {
            use base64::Engine;
            use std::io::Read as _;
            let max_media_bytes = super::media::ANTIGRAVITY_MAX_MEDIA_BYTES as u64;
            let max_total_bytes = super::media::ANTIGRAVITY_MAX_TOTAL_MEDIA_BYTES;
            let mut resolved = ResolvedExternalMedia::default();
            let mut total_non_image_bytes = 0usize;
            for (mime, file_name, source_native_id) in entries {
                let is_image = mime.to_ascii_lowercase().starts_with("image/")
                    && mime.trim().len() > "image/".len();
                let is_non_image_media = super::media::transport_for_non_image_mime(&mime).is_some();
                if (!is_image && !is_non_image_media)
                    || !allowed_native_ids.contains(&source_native_id)
                    || file_name.is_empty()
                    || file_name.contains(['/', '\\', '\0'])
                    || matches!(file_name.as_str(), "." | "..")
                {
                    return Err(error(
                        409,
                        "该外部消息包含无法识别或越界的媒体附件，已取消编辑以避免丢失附件",
                    ));
                }
                let mut resolved_path = None;
                for dir in ["antigravity-cli", "antigravity", "antigravity-ide"] {
                    match local_store::safe_descendant_path_strict(
                        &gemini_root,
                        &[dir, "brain", &source_native_id, ".user_uploaded", &file_name],
                    ) {
                        Ok(Some((path, meta))) => {
                            if !meta.is_file() || meta.len() == 0 || meta.len() > max_media_bytes {
                                return Err(error(
                                    409,
                                    "该外部消息包含受限或过大的媒体附件，已取消编辑以避免丢失附件",
                                ));
                            }
                            resolved_path = Some(path);
                            break;
                        }
                        Ok(None) => continue,
                        Err(_) => {
                            return Err(error(
                                409,
                                "该外部消息包含受限或越界的媒体附件，已取消编辑以避免丢失附件",
                            ));
                        }
                    }
                }
                let Some(path) = resolved_path else {
                    return Err(error(
                        409,
                        "该外部消息附带的本地媒体已缺失，已取消编辑以避免丢失附件",
                    ));
                };
                // 打开句柄后通过同一句柄二次核验普通文件属性与有界读取，消除 stat-to-read TOCTOU。
                let file = std::fs::File::open(&path).map_err(|_| {
                    error(409, "无法读取该外部消息附带的本地媒体，已取消编辑以避免丢失附件")
                })?;
                let handle_meta = file.metadata().map_err(|_| {
                    error(409, "无法核对该外部消息附带的本地媒体，已取消编辑以避免丢失附件")
                })?;
                if !handle_meta.is_file()
                    || handle_meta.len() == 0
                    || handle_meta.len() > max_media_bytes
                {
                    return Err(error(
                        409,
                        "该外部消息包含受限或过大的媒体附件，已取消编辑以避免丢失附件",
                    ));
                }
                let mut bytes = Vec::with_capacity(handle_meta.len() as usize);
                file.take(max_media_bytes + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| {
                        error(409, "无法读取该外部消息附带的本地媒体，已取消编辑以避免丢失附件")
                    })?;
                if bytes.is_empty() || bytes.len() as u64 > max_media_bytes {
                    return Err(error(
                        409,
                        "该外部消息包含过大的媒体附件，已取消编辑以避免丢失附件",
                    ));
                }
                let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
                if is_image {
                    resolved
                        .images
                        .push(json!({ "dataUrl": format!("data:{mime};base64,{encoded}") }));
                } else {
                    if !super::media::validate_binary_media(&mime, &bytes) {
                        return Err(error(
                            409,
                            "该外部消息附带的媒体内容已损坏，已取消编辑以避免丢失附件",
                        ));
                    }
                    total_non_image_bytes = total_non_image_bytes.saturating_add(bytes.len());
                    if total_non_image_bytes > max_total_bytes {
                        return Err(error(
                            409,
                            "该外部消息附带的多模态媒体总大小超过 30 MiB 上限，已取消编辑以避免丢失附件",
                        ));
                    }
                    resolved.media_blocks.push(json!({
                        "mimeType": mime,
                        "fileName": file_name,
                        "sourceNativeId": source_native_id,
                        "uri": super::media::file_path_to_uri(&path.to_string_lossy()),
                        "data": encoded,
                        "byteLen": bytes.len() as u64,
                    }));
                }
            }
            Ok(resolved)
        })
        .await
        .context("外部媒体读取任务异常")?
    }
}

impl Antigravity {
    /// 优先直接读取本地 Antigravity JSONL 转录文件（毫秒级完成），避免打开历史会话时阻塞在 `agy acp session/load` 冷启动上。
    /// 同一会话并发进入（如切会话同时请求 detail + history）经 singleflight 合并，避免双读 32 MiB 转录与双落盘。
    /// 返回 `true` 表示本次同步实际新增或更新了外部轮次正文。
    pub(super) async fn sync_local_transcript_if_available(&self, id: &str) -> bool {
        for _ in 0..2 {
            let rx = {
                let mut inflight = self
                    .transcript_sync_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = inflight.get(id) {
                    Some(existing.clone())
                } else if let Some(service) = self.weak.upgrade() {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    inflight.insert(id.to_owned(), rx.clone());
                    let thread_id = id.to_owned();
                    // 将整个 singleflight 领跑者（含清理守卫与结果广播）下沉到不可取消任务：
                    // 即使只读领跑者收到 rpcCancel，后台仍会完整跑完落盘、广播与旧 ACP 释放后再唤醒写路径 follower。
                    tokio::spawn(async move {
                        let guard = TranscriptSyncInflightGuard {
                            service: service.clone(),
                            key: Some(thread_id.clone()),
                        };
                        let result = service
                            .run_sync_local_transcript_if_available(&thread_id)
                            .await;
                        // 先摘除 inflight 条目再广播结果，确保新进入者不会复用已完成旧结果。
                        drop(guard);
                        let _ = tx.send(Some(result));
                    });
                    Some(rx)
                } else {
                    None
                }
            };
            let Some(mut rx) = rx else {
                return self.run_sync_local_transcript_if_available(id).await;
            };
            loop {
                if let Some(done) = *rx.borrow() {
                    return done;
                }
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
        self.run_sync_local_transcript_if_available(id).await
    }

    pub(super) async fn run_sync_local_transcript_if_available(&self, id: &str) -> bool {
        let Ok(c) = self.conversation(id).await else {
            return false;
        };
        if !c.can_accept_runtime_write()
            || c.active()
            || !local_store::valid_native_id(&c.native_id)
        {
            return false;
        }
        let Some(gemini_root) = self.resolve_gemini_root(&c.config).await else {
            return false;
        };
        self.sync_local_transcript_from_root(id, c, gemini_root)
            .await
    }

    /// 空闲会话发起新轮次或手动压缩前先同步本地转录，防止外部命令行续聊产生的新轮次被夹在中间漏同步；
    /// 若确有外部新轮次补入，立即通知前端刷新正文与侧栏时间。
    pub(super) async fn sync_local_transcript_before_write(&self, id: &str) {
        if self.sync_local_transcript_if_available(id).await {
            self.publish(json!({
                "method": "remote/resync",
                "params": { "threadId": id, "reason": "antigravity_external_turns_synced" }
            }));
        }
    }

    pub(super) async fn sync_local_transcript_from_root(
        &self,
        id: &str,
        c: Conversation,
        gemini_root: PathBuf,
    ) -> bool {
        let start_settle_gen = self.current_passive_settle_gen(id);
        let native_id = c.native_id.clone();
        let probe_root = gemini_root.clone();
        let probe_id = native_id.clone();
        let found = tokio::task::spawn_blocking(move || {
            let local = local_store::find_local_transcript_file(&probe_root, &probe_id);
            let metrics_len = local_store::find_metrics_transcript_file(&probe_root, &probe_id)
                .map(|(_, _, len)| len);
            let confirmed_absent = local.is_none()
                && metrics_len.is_none()
                && local_store::confirm_transcript_absent(&probe_root, &probe_id);
            (local, metrics_len, confirmed_absent)
        })
        .await
        .ok();
        let Some((local, metrics_len, confirmed_absent)) = found else {
            return false;
        };
        let Some((_path, mtime_ms, file_len)) = local else {
            if let Some(large_len) = metrics_len {
                // 转录超过 32 MiB 跳过全量重读，但仍走 O(1) 有界尾读统一驱动 `record_observed_tail`
                // 并在越过 `/rewind` 水位后清除 `rewound_transcript_len`，杜绝大文件永久卡脏或失效。
                if c.rewound_transcript_len
                    .is_some_and(|rewound_len| large_len <= rewound_len)
                {
                    return false;
                }
                self.refresh_tail_and_clear_rewind_without_full_read(
                    id,
                    &c,
                    gemini_root,
                    native_id,
                    large_len,
                    start_settle_gen,
                    false,
                    |conv, tail_snap| {
                        if let Some(snap) = tail_snap
                            && conv.passive_wakeup.last_known_tail.is_none()
                        {
                            let prev_canonical = conv.passive_wakeup.effective_canonical_watermark(
                                conv.local_transcript_mtime_ms,
                                conv.local_transcript_len,
                            );
                            conv.passive_wakeup
                                .record_observed_tail(&snap, prev_canonical, None);
                        }
                    },
                )
                .await;
            } else if confirmed_absent {
                // 仅在严格核实 `gemini_root` 可达、非符号链接且确无转录文件时置位，
                // 杜绝 WSL 停机/9P 瞬时不可达将已有历史会话误判为无转录并放行旧 DONE。
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(id).filter(|conv| {
                    self.matches_passive_transcript_guard(id, conv, &c, start_settle_gen)
                        && conv.local_transcript_mtime_ms == 0
                        && conv.local_transcript_len == 0
                        && conv.passive_wakeup.last_known_tail.is_none()
                        && conv.passive_wakeup.pre_dirty_baseline.is_none()
                        && conv.passive_wakeup.last_canonical_watermark.is_none()
                }) {
                    conv.passive_wakeup.confirmed_no_transcript_on_disk = true;
                }
            }
            return false;
        };
        let canonical_len = metrics_len.unwrap_or(file_len);
        if c.rewound_transcript_len
            .is_some_and(|rewound_len| canonical_len <= rewound_len)
        {
            return false;
        }
        let needs_read = c.local_projection_version != TRANSCRIPT_PROJECTION_VERSION
            || !c.history_loaded
            || c.turns.is_empty()
            || mtime_ms != c.local_transcript_mtime_ms
            || file_len != c.local_transcript_len;
        if !needs_read {
            // 内存缺少 `last_known_tail`（服务重启后，或脏态等待清脏自愈，例如 `editMessage` 预同步推进水位后 409、
            // 或 `transcript_full.jsonl` 先落盘而 `transcript.jsonl` 随后补全）时执行 O(1) 有界尾读，
            // 同时若 `canonical_len` 已严格越过 `/rewind` 水位则一并清零 `rewound_transcript_len`，
            // 并校验 `passive_settle_gen` 防并发被动唤醒 TOCTOU。
            self.refresh_tail_and_clear_rewind_without_full_read(
                id,
                &c,
                gemini_root,
                native_id,
                canonical_len,
                start_settle_gen,
                true,
                |conv, tail_snap| {
                    conv.passive_wakeup.confirmed_no_transcript_on_disk = false;
                    if let Some(tail_snap) = tail_snap
                        && conv.passive_wakeup.last_known_tail.is_none()
                    {
                        if conv.passive_wakeup.dirty_since_sync {
                            conv.passive_wakeup
                                .record_observed_tail(&tail_snap, None, None);
                        } else if conv.passive_wakeup.can_capture_idle_tail(&tail_snap) {
                            conv.passive_wakeup.last_known_tail = Some(tail_snap.cursor());
                            conv.passive_wakeup.dirty_since_sync = false;
                            conv.passive_wakeup.pre_dirty_baseline = None;
                            conv.passive_wakeup.allow_unbaselined_idle_capture = false;
                            conv.passive_wakeup.dirty_authorization_consumed = false;
                            conv.passive_wakeup.last_canonical_watermark = None;
                        }
                    }
                },
            )
            .await;
            return false;
        }
        // 读盘前捕获当前空闲旧 ACP runtime 指针：只有磁盘确有外部新增且 persist_locked 成功时，
        // 才在同一 saved 锁内按 Arc::ptr_eq 精准摘除该旧连接，绝不误杀写路径刚通过 ensure_runtime 建好的新连接。
        let captured_stale_runtime = self.runtimes.lock().await.get(id).cloned();
        let (parsed, tail_snap) = tokio::task::spawn_blocking(move || {
            let parsed = local_store::read_local_transcript(&gemini_root, &native_id);
            let tail = local_store::read_local_transcript_tail_snapshot(&gemini_root, &native_id);
            (parsed, tail)
        })
        .await
        .ok()
        .unwrap_or((None, local_store::TranscriptTailSnapshot::unknown()));
        let Some(parsed) = parsed else {
            return false;
        };
        // 只读切会话路径可能被 Read-Over-WS 的 rpcCancel 随时中止：
        // 将“持 saved 写锁更新 + persist_locked 落盘 + published 发布/回滚 + 用量广播 + 过期 ACP runtime 释放”
        // 放入同一独立不可取消任务，避免落盘推进水位后被取消导致旧 ACP 永久残留或广播丢失。
        let Some(service) = self.weak.upgrade() else {
            return false;
        };
        let thread_id_owned = id.to_owned();
        tokio::spawn(async move {
            let (tail_changed, stale_runtime, usage_broadcast) = {
                let mut saved = service.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&thread_id_owned)
                    && conv.can_accept_runtime_write()
                    && !conv.active()
                    && conv.native_id == c.native_id
                    && conv.edit_history_head == c.edit_history_head
                    && conv.local_projection_version == c.local_projection_version
                    && conv.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                    && conv.local_transcript_len == c.local_transcript_len
                    && service.current_passive_settle_gen(&thread_id_owned) == start_settle_gen
                {
                    let outcome = conv.sync_local_turns_with_spawns(
                        parsed.turns,
                        &parsed.checkpoints,
                        &parsed.subagent_spawns,
                        &parsed.rewound_turns,
                    );
                    if let Some(last) = parsed.checkpoints.last() {
                        conv.observed_checkpoint_step = Some(
                            conv.observed_checkpoint_step
                                .unwrap_or_default()
                                .max(last.signature()),
                        );
                    }
                    let prev_canonical_watermark = conv.passive_wakeup.effective_canonical_watermark(
                        conv.local_transcript_mtime_ms,
                        conv.local_transcript_len,
                    );
                    conv.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
                    conv.history_loaded = true;
                    conv.local_transcript_mtime_ms = parsed.mtime_ms;
                    conv.local_transcript_len = parsed.file_len;
                    conv.passive_wakeup.record_observed_tail(
                        &tail_snap,
                        prev_canonical_watermark,
                        Some((parsed.mtime_ms, parsed.file_len)),
                    );
                    if conv.rewound_transcript_len.is_some_and(|rewound_len| {
                        metrics_len.unwrap_or(parsed.file_len) > rewound_len
                    }) {
                        conv.rewound_transcript_len = None;
                    }
                    if outcome.tail_changed && outcome.latest_external_at_ms > conv.updated_at {
                        conv.updated_at = outcome.latest_external_at_ms;
                    }
                    if conv.model.is_empty() && !parsed.model.is_empty() {
                        conv.model = parsed.model;
                    }
                    if conv.effort.is_empty() && !parsed.effort.is_empty() {
                        conv.effort = parsed.effort;
                    }
                    let mut usage_ev = None;
                    if !parsed.token_usage.is_null() {
                        let before = conv.token_usage.clone();
                        let merged = projection::merge_token_usage(
                            &before,
                            &parsed.token_usage,
                            &conv.model,
                        );
                        if merged != before {
                            conv.token_usage = merged.clone();
                            usage_ev = Some((before, merged, conv.model.clone(), conv.config.instance_id()));
                        }
                    }
                    let release_idle = outcome.tail_changed && !conv.active() && !conv.compacting()
                        && !conv.has_pending_native_wait();
                    let inst_id = conv.config.instance_id();
                    if service
                        .persist_locked(&mut saved, Some(&thread_id_owned))
                        .await
                        .is_ok()
                    {
                        // 落盘成功后仍在同一 saved 锁内按 ptr_eq 摘除同步前捕获的旧空闲连接（锁序严格为 saved -> runtimes），
                        // 消除锁外 TOCTOU；若 persist_locked 失败回滚，则绝不广播已回滚用量也不摘除连接。
                        let stale = if release_idle
                            && let Some(old_rt) = captured_stale_runtime
                        {
                            let mut runtimes = service.runtimes.lock().await;
                            service.remove_runtime_with_closing_lease(
                                &mut runtimes,
                                &thread_id_owned,
                                &inst_id,
                                Some(&old_rt),
                                "transcript_sync_evict",
                            )
                        } else {
                            None
                        };
                        // 已核实的工具状态/唤醒行落盘后刷新该会话；这不是外部新增轮次，不能据此分离运行时。
                        if outcome.task_view_changed && !outcome.reverted {
                            service.publish(json!({"method":"remote/resync","params":{
                                "threadId":thread_id_owned,"reason":"antigravity_background_receipt"}}));
                        }
                        if outcome.reverted {
                            // 外部 `/rewind` 让已展示的轮次被移除：落盘成功后先通知前端清缓存，再由调用方广播重读。
                            service.publish(json!({
                                "method": "remote/threadReverted",
                                "params": { "threadId": thread_id_owned }
                            }));
                        }
                        (outcome.tail_changed, stale, usage_ev)
                    } else {
                        (false, None, None)
                    }
                } else {
                    (false, None, None)
                }
            };
            if let Some((before, after, model, inst_id)) = usage_broadcast {
                service.publish_token_usage_if_display_changed(
                    &thread_id_owned,
                    &before,
                    &after,
                    &model,
                    &inst_id,
                );
            }
            if let Some((rt, closing_lease)) = stale_runtime {
                let inst_id = rt
                    .host
                    .as_ref()
                    .map(|h| h.key.instance_id.clone());
                let nid = rt.native_session_id.clone();
                // 外部 CLI 已推进磁盘轨迹或执行外部 `/rewind` 时：
                // 1) 必须先于异步 `session/close` 立即将所有曾加载过该 `native_id` 的旧宿主标为 `Draining`，
                //    杜绝并发 `deliver_queued` / `ensure_runtime` 趁关闭窗口重入同一脏宿主并引发 ABA 误杀；
                // 2) 再分离当前旧连接，已空 `Draining` 宿主随解绑自动优雅退场。
                if let Some(inst_id) = inst_id {
                    service.acp_pool.drain_hosts_holding_native(
                        &inst_id,
                        &nid,
                        "external_transcript_changed",
                    );
                }
                let _ = spawn_close_runtime_with_lease(
                    service.acp_pool.clone(),
                    rt,
                    closing_lease,
                    CloseRuntimeMode::SessionCloseThenClose,
                )
                .await;
            } else if tail_changed {
                // 即便当前会话未挂载在 runtimes，仍可能有存活的共享宿主在 `loaded_history` 里缓存了它的旧状态，
                // 检测到外部转录推进时统一将该宿主标为 Draining。
                if let Some(conv) = service.saved.read_snapshot().conversations.get(&thread_id_owned)
                    && !conv.native_id.is_empty()
                {
                    service.acp_pool.drain_hosts_holding_native(
                        &conv.config.instance_id(),
                        &conv.native_id,
                        "external_transcript_changed",
                    );
                }
            }
            tail_changed
        })
        .await
        .unwrap_or(false)
    }

    /// 本地无可用转录时，在后台异步触发一次 ACP `session/load` 补齐历史与元数据，绝不阻塞 `detail`/`history` 响应。
    pub(super) async fn spawn_background_acp_sync(self: &Arc<Self>, id: &str) {
        {
            let mut syncing = self.syncing_discovered.lock().await;
            if !syncing.insert(id.to_owned()) {
                return;
            }
        }
        let service = self.clone();
        let tid = id.to_owned();
        tokio::spawn(async move {
            let changed = service
                .sync_discovered_if_needed(&tid)
                .await
                .unwrap_or(false);
            service.syncing_discovered.lock().await.remove(&tid);
            if changed {
                service.publish(json!({
                    "method": "remote/resync",
                    "params": { "threadId": tid, "reason": "antigravity_discovered_synced" }
                }));
            }
        });
    }

    /// 登记当前 Elves 进程对 `(instance_id, native_id)` 的过渡期托管租约，
    /// 返回 RAII 守卫：在子进程启动入表或彻底退出释放 OS 句柄后自动释放，并同步清除 WSL 只读占用缓存。
    pub(super) fn acquire_owned_session_lease(
        &self,
        instance_id: &str,
        native_id: &str,
        owner_thread_id: Option<&str>,
        kind: &'static str,
    ) -> Option<OwnedSessionLease> {
        self.owned_sessions.acquire(
            instance_id,
            native_id,
            owner_thread_id,
            kind,
            Some(Arc::clone(&self.read_occupancy_cache)),
            Some(Arc::clone(&self.read_occupancy_cache_epoch)),
        )
    }

    pub(super) fn invalidate_read_occupancy_cache(&self, instance_id: &str, native_id: &str) {
        if !local_store::valid_native_id(native_id) || instance_id.is_empty() {
            return;
        }
        self.read_occupancy_cache_epoch
            .fetch_add(1, Ordering::AcqRel);
        self.read_occupancy_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(instance_id.to_owned(), native_id.to_owned()));
        self.sidebar_wsl_occupancy_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(instance_id);
    }

    /// 在已持有 `self.runtimes` 锁的同一临界区内原子登记关闭租约并摘除旧连接：
    /// 保证“从 runtimes 移除”到“子进程彻底退出释放 .lock/.db 句柄”之间零空窗，
    /// 彻底消除空闲回收与各类关闭路径被并发读请求误判为外部占用的竞态。
    pub(super) fn remove_runtime_with_closing_lease(
        &self,
        runtimes: &mut HashMap<String, Arc<ActiveRuntime>>,
        thread_id: &str,
        instance_id: &str,
        expected: Option<&Arc<ActiveRuntime>>,
        kind: &'static str,
    ) -> Option<(Arc<ActiveRuntime>, Option<OwnedSessionLease>)> {
        let matched = match expected {
            Some(target) => runtimes
                .get(thread_id)
                .is_some_and(|cur| Arc::ptr_eq(cur, target)),
            None => runtimes.contains_key(thread_id),
        };
        if !matched {
            return None;
        }
        let runtime = runtimes.remove(thread_id)?;
        let lease = self.acquire_owned_session_lease(
            instance_id,
            &runtime.native_session_id,
            Some(thread_id),
            kind,
        );
        Some((runtime, lease))
    }

    /// 空闲运行时单一摘除门禁（`prepare_manual_upgrade` / `on_context_settings_changed` /
    /// `ensure_runtime_inner` / `setPermissions` / `runtime_reclaim::reclaim_one` 共用）。
    ///
    /// 调用方须已持有目标会话 `conv_lock`。本门禁在内部严格按全局锁序 `saved -> requests -> runtimes`
    /// 原子核对会话空闲不变量（未删、非运行中、非压缩中、按需保护未落定后台命令、无待审批请求、
    /// 无待答询问、无在途 RPC），并在通过自定义会话/运行时谓词后于同一 `runtimes` 临界区登记关闭租约并摘除绑定。
    pub(super) async fn try_detach_idle_runtime<FC, FR>(
        &self,
        thread_id: &str,
        spec: IdleDetachSpec<'_>,
        conv_predicate: FC,
        runtime_predicate: FR,
    ) -> IdleDetachOutcome
    where
        FC: FnOnce(&Conversation) -> bool,
        FR: FnOnce(&Arc<ActiveRuntime>) -> bool,
    {
        let saved = self.saved.lock().await;
        let Some(conv) = saved.conversations.get(thread_id) else {
            return IdleDetachOutcome::NotMatched;
        };
        if conv.deleted {
            return IdleDetachOutcome::NotMatched;
        }
        let has_unsettled = spec.protect_unsettled_command && conv.has_pending_native_wait();
        if conv.active() || conv.compacting() || has_unsettled {
            return IdleDetachOutcome::Busy;
        }
        if !conv_predicate(conv) {
            return IdleDetachOutcome::Busy;
        }
        let inst_id = conv.config.instance_id();
        let persistent_side = conv.side_ephemeral() == Some(false);
        let has_requests = self
            .requests
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|map| !map.is_empty());
        if has_requests {
            return IdleDetachOutcome::Busy;
        }
        let Some(rt) = self.runtimes.lock().await.get(thread_id).cloned() else {
            return IdleDetachOutcome::NotMatched;
        };
        if let Some(expected) = spec.expected_runtime
            && !Arc::ptr_eq(&rt, expected)
        {
            return IdleDetachOutcome::NotMatched;
        }
        if !runtime_predicate(&rt) {
            return IdleDetachOutcome::NotMatched;
        }
        if rt.has_pending_elicitation() || rt.has_in_flight_requests().await {
            return IdleDetachOutcome::Busy;
        }
        let mut runtimes = self.runtimes.lock().await;
        match self.remove_runtime_with_closing_lease(
            &mut runtimes,
            thread_id,
            &inst_id,
            Some(&rt),
            spec.lease_reason,
        ) {
            Some((runtime, closing_lease)) => IdleDetachOutcome::Detached {
                runtime,
                closing_lease,
                persistent_side,
            },
            None => IdleDetachOutcome::NotMatched,
        }
    }

    /// 按 `(instance_id, native_id, source)` 以 30 秒节流记录外部占用命中诊断日志，便于追溯真实外部持有或排查异常误报。
    pub(super) fn record_external_occupancy_hit(
        &self,
        source: &'static str,
        thread_id: Option<&str>,
        instance_id: &str,
        native_id: &str,
        hit_kind: &str,
        os_error: Option<i32>,
    ) {
        const LOG_THROTTLE: Duration = Duration::from_secs(30);
        let key = (instance_id.to_owned(), native_id.to_owned(), source);
        {
            let mut throttle = self
                .occupancy_log_throttle
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(last) = throttle.get(&key)
                && last.elapsed() < LOG_THROTTLE
            {
                return;
            }
            if throttle.len() >= 256 && !throttle.contains_key(&key) {
                throttle.retain(|_, at| at.elapsed() < LOG_THROTTLE);
                if throttle.len() >= 256 {
                    throttle.clear();
                }
            }
            throttle.insert(key, Instant::now());
        }
        let _ = self.diagnostic_logger.append(
            "harness.antigravity_external_occupancy",
            json!({
                "source": source,
                "threadId": thread_id,
                "instanceId": instance_id,
                "nativeId": native_id,
                "hitKind": hit_kind,
                "osError": os_error,
            }),
        );
    }

    /// 仅用于侧栏展示（`merge_sidebar_instances`）的 WSL 外部占用查询：
    /// - 5s 内命中新鲜缓存且代次未变直接返回，避免每次刷新冷启 `wsl.exe python3`；
    /// - 5~15s 命中陈旧缓存时立即返回旧快照并去重后台刷新，若外部占用状态有变则广播 `remote/sidebarChanged`；
    /// - 未命中时按实例 singleflight 串行合并并发冷查询；写路径继续直调实时 `wsl_occupancy_detailed`。
    pub(super) async fn sidebar_wsl_occupancy_for_instance(
        &self,
        instance: &str,
        config: &EnvConfig,
        ids: &[String],
        probe_epoch_before: u64,
    ) -> HashMap<String, Option<&'static str>> {
        if ids.is_empty() {
            return HashMap::new();
        }
        enum CacheLookup {
            Fresh(HashMap<String, Option<&'static str>>),
            Stale(HashMap<String, Option<&'static str>>),
            Miss,
        }
        let lookup_cache = |expected_epoch: u64| -> CacheLookup {
            let guard = self
                .sidebar_wsl_occupancy_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get(instance) else {
                return CacheLookup::Miss;
            };
            if entry.epoch != expected_epoch {
                return CacheLookup::Miss;
            }
            if !ids.iter().all(|id| entry.states.contains_key(id)) {
                return CacheLookup::Miss;
            }
            let age = entry.checked_at.elapsed();
            if age < SIDEBAR_WSL_OCCUPANCY_FRESH_TTL {
                CacheLookup::Fresh(
                    ids.iter()
                        .filter_map(|id| entry.states.get(id).map(|v| (id.clone(), *v)))
                        .collect(),
                )
            } else if age < SIDEBAR_WSL_OCCUPANCY_STALE_TTL {
                CacheLookup::Stale(
                    ids.iter()
                        .filter_map(|id| entry.states.get(id).map(|v| (id.clone(), *v)))
                        .collect(),
                )
            } else {
                CacheLookup::Miss
            }
        };

        match lookup_cache(probe_epoch_before) {
            CacheLookup::Fresh(states) => return states,
            CacheLookup::Stale(states) => {
                if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                    let should_spawn = self
                        .sidebar_wsl_occupancy_refreshing
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(instance.to_owned());
                    if should_spawn {
                        let service = controller.engines.antigravity().clone();
                        let inst_owned = instance.to_owned();
                        let cfg_owned = config.clone();
                        let ids_owned = ids.to_vec();
                        let prev_states = states.clone();
                        let expected_epoch = probe_epoch_before;
                        tokio::spawn(async move {
                            struct RefreshGuard {
                                set: Arc<std::sync::Mutex<HashSet<String>>>,
                                key: String,
                            }
                            impl Drop for RefreshGuard {
                                fn drop(&mut self) {
                                    self.set
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .remove(&self.key);
                                }
                            }
                            let _guard = RefreshGuard {
                                set: Arc::clone(&service.sidebar_wsl_occupancy_refreshing),
                                key: inst_owned.clone(),
                            };
                            let gate = service
                                .lock(&format!("sidebar-wsl-occupancy:{inst_owned}"))
                                .await;
                            let _singleflight = gate.lock().await;
                            // 若等待锁期间租约代次已变化或缓存已被其他请求刷新至新鲜，跳过旧快照探测，避免自身进程污染缓存或旧子集覆盖新超集。
                            let current_epoch =
                                service.read_occupancy_cache_epoch.load(Ordering::Acquire);
                            if current_epoch != expected_epoch {
                                return;
                            }
                            let already_fresh = {
                                let guard = service
                                    .sidebar_wsl_occupancy_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                guard.get(&inst_owned).is_some_and(|entry| {
                                    entry.epoch == current_epoch
                                        && entry.checked_at.elapsed()
                                            < SIDEBAR_WSL_OCCUPANCY_FRESH_TTL
                                        && ids_owned.iter().all(|id| entry.states.contains_key(id))
                                })
                            };
                            if already_fresh {
                                return;
                            }
                            // 目标 WSL 已停止时不可能存在外部进程占锁，直接清空旧缓存并按全未占用收敛，绝不冷启 WSL。
                            let fresh = if !service.is_wsl_running(&cfg_owned.distribution).await {
                                service
                                    .sidebar_wsl_occupancy_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&inst_owned);
                                ids_owned
                                    .iter()
                                    .map(|id| (id.clone(), None))
                                    .collect::<HashMap<String, Option<&'static str>>>()
                            } else {
                                service
                                    .probe_and_cache_sidebar_wsl_occupancy(
                                        &inst_owned,
                                        &cfg_owned,
                                        &ids_owned,
                                    )
                                    .await
                                    .0
                            };
                            // 仅对比本次实际探测成功的键；探测失败缺失的键不得被误判为“已释放”引发重复广播风暴。
                            let changed = ids_owned.iter().any(|id| {
                                let Some(after_opt) = fresh.get(id) else {
                                    return false;
                                };
                                let before = prev_states.get(id).and_then(|v| *v).is_some();
                                let after = after_opt.is_some();
                                before != after
                            });
                            if changed {
                                service.publish(json!({ "method": "remote/sidebarChanged" }));
                            }
                        });
                    }
                    return states;
                }
            }
            CacheLookup::Miss => {}
        }

        let gate = self
            .lock(&format!("sidebar-wsl-occupancy:{instance}"))
            .await;
        let _singleflight = gate.lock().await;
        let current_epoch = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
        if let CacheLookup::Fresh(states) = lookup_cache(current_epoch) {
            return states;
        }
        // 已停止的 WSL 发行版不可能存在外部进程占锁：直接短路返回全部未占用并清理过期缓存，绝不拉起 wsl.exe python3。
        if !self.is_wsl_running(&config.distribution).await {
            self.sidebar_wsl_occupancy_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(instance);
            return ids.iter().map(|id| (id.clone(), None)).collect();
        }
        self.probe_and_cache_sidebar_wsl_occupancy(instance, config, ids)
            .await
            .0
    }

    pub(super) async fn probe_and_cache_sidebar_wsl_occupancy(
        &self,
        instance: &str,
        config: &EnvConfig,
        ids: &[String],
    ) -> (HashMap<String, Option<&'static str>>, bool) {
        let epoch_start = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
        let mut collected: HashMap<String, Option<&'static str>> = HashMap::new();
        let mut all_chunks_ok = true;
        for chunk in ids.chunks(128) {
            if let Some(states) = self
                .wsl_occupancy_detailed(config, chunk, None, false)
                .await
            {
                collected.extend(states.into_iter().map(|(id, hit)| {
                    let mapped = hit.as_deref().map(normalize_wsl_occupancy_kind);
                    (id, mapped)
                }));
            } else {
                all_chunks_ok = false;
            }
        }
        if all_chunks_ok && self.read_occupancy_cache_epoch.load(Ordering::Acquire) == epoch_start {
            // 落盘外部占用缓存前过滤掉同实例 Elves 自身活跃连接与过渡租约持有的 native_id，
            // 防止前台/后台探测把自家进程误记为外部占用污染缓存。
            let self_managed_natives: HashSet<String> = {
                let saved = self.saved.read_snapshot();
                let runtimes = self.runtimes.lock().await;
                let mut set: HashSet<String> = runtimes
                    .iter()
                    .filter(|(tid, rt)| {
                        rt.client.is_live()
                            && saved
                                .conversations
                                .get(*tid)
                                .is_some_and(|conv| conv.config.instance_id() == instance)
                    })
                    .map(|(_, rt)| rt.native_session_id.clone())
                    .collect();
                for id in collected.keys() {
                    if self.owned_sessions.check(None, instance, id) != OwnedSessionCheck::Unowned {
                        set.insert(id.clone());
                    }
                }
                set
            };
            let cacheable: HashMap<String, Option<&'static str>> = collected
                .iter()
                .filter(|(id, _)| !self_managed_natives.contains(id.as_str()))
                .map(|(id, hit)| (id.clone(), *hit))
                .collect();
            let mut cache = self
                .sidebar_wsl_occupancy_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if self.read_occupancy_cache_epoch.load(Ordering::Acquire) == epoch_start {
                let mut merged = cache
                    .get(instance)
                    .filter(|prev| {
                        prev.epoch == epoch_start
                            && prev.checked_at.elapsed() < SIDEBAR_WSL_OCCUPANCY_FRESH_TTL
                    })
                    .map(|prev| prev.states.clone())
                    .unwrap_or_default();
                for nid in &self_managed_natives {
                    merged.remove(nid);
                }
                merged.extend(cacheable);
                if merged.len() > 2048 {
                    merged = collected
                        .iter()
                        .filter(|(id, _)| !self_managed_natives.contains(id.as_str()))
                        .map(|(id, hit)| (id.clone(), *hit))
                        .collect();
                }
                cache.insert(
                    instance.to_owned(),
                    SidebarWslOccupancyCacheEntry {
                        checked_at: Instant::now(),
                        epoch: epoch_start,
                        states: merged,
                    },
                );
            }
        }
        (collected, all_chunks_ok)
    }

    /// 按 WSL 实例串行化批量/单会话占用探测，防止 PC 与 Android 多端同时拉起多组 `wsl.exe python3` 争抢同一发行版。
    /// - `explicit_exempt == None`：在持有实例级探测串行锁后再采样豁免宿主集合，避免等待锁期间陈旧豁免表遗漏新退出/新切换宿主；
    /// - `explicit_exempt == Some(...)`：使用调用方显式传入的豁免宿主集合（如路线 2 延迟删除已知握有 `.db` 句柄的自家共享宿主），
    ///   绝不盲目豁免非列表内的任何其他进程；
    /// - `require_exempt_hit == true`：仅当确实由豁免集合内自家宿主握有 `.db` 句柄且无任何外部进程占用时返回 `Some(None)`，
    ///   与 Windows `probe_windows_session_db_holders` 语义严格 1:1 对齐。
    pub(super) async fn wsl_occupancy_detailed(
        &self,
        config: &EnvConfig,
        native_ids: &[String],
        explicit_exempt: Option<&HashMap<String, Vec<String>>>,
        require_exempt_hit: bool,
    ) -> Option<BTreeMap<String, Option<String>>> {
        let inst_id = config.instance_id();
        let gate = self.lock(&format!("wsl-occupancy:{inst_id}")).await;
        let _guard = gate.lock().await;
        let sampled_exempt;
        let exempt_host_ids = match explicit_exempt {
            Some(explicit) => explicit,
            None => {
                sampled_exempt = self
                    .acp_pool
                    .wsl_host_ids_holding_idle_natives(&inst_id, native_ids);
                &sampled_exempt
            }
        };
        local_store::wsl_session_occupancy_detailed_with_exempt_mode(
            &config.distribution,
            &config.user,
            native_ids,
            exempt_host_ids,
            Some(config.executable.as_str()),
            require_exempt_hit,
        )
        .await
    }

    pub(super) async fn check_self_managed_occupancy(
        &self,
        exempt_thread_id: Option<&str>,
        instance_id: &str,
        native_id: &str,
    ) -> Option<(ExternalOccupancy, Option<&'static str>)> {
        let saved = self.saved.read_snapshot();
        let runtimes = self.runtimes.lock().await;
        if let Some(tid) = exempt_thread_id
            && runtimes
                .get(tid)
                .is_some_and(|rt| rt.client.is_live() && rt.native_session_id == native_id)
        {
            return Some((ExternalOccupancy::Free, None));
        }
        let held_by_other_runtime = runtimes.iter().any(|(tid, rt)| {
            Some(tid.as_str()) != exempt_thread_id
                && rt.client.is_live()
                && rt.native_session_id == native_id
                && saved
                    .conversations
                    .get(tid)
                    .is_some_and(|conv| conv.config.instance_id() == instance_id)
        });
        if held_by_other_runtime {
            return Some((ExternalOccupancy::Occupied, Some("other_runtime")));
        }
        match self
            .owned_sessions
            .check(exempt_thread_id, instance_id, native_id)
        {
            OwnedSessionCheck::OwnedByExempt => Some((ExternalOccupancy::Free, None)),
            OwnedSessionCheck::OwnedByOther => {
                Some((ExternalOccupancy::Occupied, Some("other_owned_lease")))
            }
            OwnedSessionCheck::Unowned => None,
        }
    }

    /// 三态核对指定 `(config, native_id)` 是否正被外部进程或其他本地会话连接占用。
    /// - 当 `exempt_thread_id` 当前持有活跃 ACP 连接或过渡期托管租约（启动/关闭/后台同步/rewind）且 `native_id` 精确匹配时豁免为 `Free`；
    /// - 若同实例下其他会话持有活跃连接或托管租约，直接判定 `Occupied`；
    /// - 本地目录不可解析或 WSL 占用探测超时/失败时返回 `Unknown`（维护写路径按 Fail-Closed 拒绝）。
    pub(super) async fn probe_external_occupancy(
        &self,
        exempt_thread_id: Option<&str>,
        config: &EnvConfig,
        native_id: &str,
        confirm_transient_db: bool,
        source: &'static str,
    ) -> ExternalOccupancy {
        if !local_store::valid_native_id(native_id) {
            return ExternalOccupancy::Free;
        }
        let inst_id = config.instance_id();
        for attempt in 0..2 {
            if let Some((state, hit_kind)) = self
                .check_self_managed_occupancy(exempt_thread_id, &inst_id, native_id)
                .await
            {
                if state == ExternalOccupancy::Occupied
                    && let Some(kind) = hit_kind
                {
                    self.record_external_occupancy_hit(
                        source,
                        exempt_thread_id,
                        &inst_id,
                        native_id,
                        kind,
                        None,
                    );
                }
                return state;
            }
            let epoch_before = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
            let (state, hit_detail) = if config.is_local() {
                let Some(gemini_root) = self.resolve_gemini_root(config).await else {
                    return ExternalOccupancy::Unknown;
                };
                let target = native_id.to_owned();
                let exempt_pids = self
                    .acp_pool
                    .local_pids_holding_idle_native(&inst_id, native_id);
                match tokio::task::spawn_blocking(move || {
                    local_store::probe_local_session_occupancy_with_exempt_pids(
                        &gemini_root,
                        &target,
                        confirm_transient_db,
                        &exempt_pids,
                    )
                })
                .await
                {
                    Ok(Some(hit)) => (
                        ExternalOccupancy::Occupied,
                        Some((hit.kind.as_str(), hit.os_error)),
                    ),
                    Ok(None) => (ExternalOccupancy::Free, None),
                    Err(_) => (ExternalOccupancy::Unknown, None),
                }
            } else {
                match self
                    .wsl_occupancy_detailed(config, &[native_id.to_owned()], None, false)
                    .await
                {
                    Some(states) => match states.get(native_id) {
                        Some(Some(kind)) => (
                            ExternalOccupancy::Occupied,
                            Some((normalize_wsl_occupancy_kind(kind), None)),
                        ),
                        Some(None) => (ExternalOccupancy::Free, None),
                        None => (ExternalOccupancy::Unknown, None),
                    },
                    None => (ExternalOccupancy::Unknown, None),
                }
            };
            if state == ExternalOccupancy::Occupied {
                // 探测窗口内若恰好由本会话启动/回收/同步接管，二次核对托管态后按自身持有豁免，消除 TOCTOU；
                // 若期间发生过短暂自托管租约 ABA（代次递增但现已释放），重测一次后再决定是否上报 Occupied。
                if let Some((rechecked, _)) = self
                    .check_self_managed_occupancy(exempt_thread_id, &inst_id, native_id)
                    .await
                    && rechecked == ExternalOccupancy::Free
                {
                    return ExternalOccupancy::Free;
                }
                if attempt == 0
                    && self.read_occupancy_cache_epoch.load(Ordering::Acquire) != epoch_before
                {
                    continue;
                }
                if let Some((hit_kind, os_error)) = hit_detail {
                    self.record_external_occupancy_hit(
                        source,
                        exempt_thread_id,
                        &inst_id,
                        native_id,
                        hit_kind,
                        os_error,
                    );
                }
            }
            return state;
        }
        ExternalOccupancy::Unknown
    }

    pub(super) async fn external_occupancy_for(
        &self,
        exempt_thread_id: Option<&str>,
        config: &EnvConfig,
        native_id: &str,
    ) -> ExternalOccupancy {
        self.probe_external_occupancy(exempt_thread_id, config, native_id, false, "write_guard")
            .await
    }

    /// 只读检查指定 Antigravity 会话是否正被其他应用（Antigravity App / IDE / 终端 `agy` CLI / 其他 ACP 进程）占用。
    /// 本服务自己持有的同 `native_id` 活跃 ACP 连接及过渡期托管租约不算外部占用。
    pub(super) async fn is_externally_occupied(&self, c: &Conversation) -> bool {
        self.is_externally_occupied_with_source(c, "write_guard")
            .await
    }

    pub(super) async fn is_externally_occupied_with_source(
        &self,
        c: &Conversation,
        source: &'static str,
    ) -> bool {
        matches!(
            self.probe_external_occupancy(Some(&c.id), &c.config, &c.native_id, false, source)
                .await,
            ExternalOccupancy::Occupied
        )
    }

    /// 供只读展示路径（detail/history）使用的占用检测：
    /// - 读缓存前始终先核对实时托管态（`runtimes` 与 `owned_sessions`），杜绝旧缓存覆盖自身活跃连接或跨会话串味；
    /// - 本机 Windows 与 WSL 统一走并发 singleflight 合并，避免切会话并行 `/api/read/thread` 与 `/api/read/history` 重复探测；
    /// - Windows 本机仅合并在途并发，不引入 2 秒缓存（并开启 60ms `.db` 瞬时冲突复核）；
    /// - WSL 下仅在探测前后 `read_occupancy_cache_epoch` 未变化且 `runtimes` 与 `owned_sessions` 均无任何线程持有该 `native_id` 时，
    ///   才将外部探测的确定 Free/Occupied 结果写入 2 秒短 TTL 缓存；
    /// - 写路径（`ensure_not_externally_occupied`）继续实时核对，不走缓存。
    pub(super) async fn is_externally_occupied_for_read(
        &self,
        c: &Conversation,
        source: &'static str,
    ) -> bool {
        if !local_store::valid_native_id(&c.native_id) {
            return false;
        }
        let inst_id = c.config.instance_id();
        // 实时托管态（本会话或同实例其他会话的活跃 runtime / 过渡租约）永远优先于只读缓存。
        if let Some((state, hit_kind)) = self
            .check_self_managed_occupancy(Some(&c.id), &inst_id, &c.native_id)
            .await
        {
            if state == ExternalOccupancy::Occupied
                && let Some(kind) = hit_kind
            {
                self.record_external_occupancy_hit(
                    source,
                    Some(&c.id),
                    &inst_id,
                    &c.native_id,
                    kind,
                    None,
                );
            }
            return matches!(state, ExternalOccupancy::Occupied);
        }
        let cache_key = (inst_id.clone(), c.native_id.clone());
        let inflight_key = (inst_id.clone(), c.native_id.clone(), c.id.clone());
        let is_wsl = !c.config.is_local();
        for _ in 0..2 {
            if is_wsl
                && let Some((at, occupied)) = self
                    .read_occupancy_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&cache_key)
                    .copied()
                && at.elapsed() < READ_OCCUPANCY_CACHE_TTL
            {
                return occupied;
            }
            let mut follower: Option<tokio::sync::watch::Receiver<Option<bool>>> = None;
            let tx = {
                let mut inflight = self
                    .read_occupancy_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(existing) = inflight.get(&inflight_key) {
                    follower = Some(existing.clone());
                    None
                } else {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    inflight.insert(inflight_key.clone(), rx);
                    Some(tx)
                }
            };
            if let Some(mut rx) = follower {
                loop {
                    if let Some(occupied) = *rx.borrow() {
                        return occupied;
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
                continue;
            }
            let _guard = InflightMapGuard {
                map: &self.read_occupancy_inflight,
                key: Some(inflight_key.clone()),
            };
            let epoch_before = self.read_occupancy_cache_epoch.load(Ordering::Acquire);
            let state = self
                .probe_external_occupancy(Some(&c.id), &c.config, &c.native_id, true, source)
                .await;
            let occupied = matches!(state, ExternalOccupancy::Occupied);
            if is_wsl
                && matches!(state, ExternalOccupancy::Free | ExternalOccupancy::Occupied)
                && self.read_occupancy_cache_epoch.load(Ordering::Acquire) == epoch_before
                && self
                    .check_self_managed_occupancy(None, &inst_id, &c.native_id)
                    .await
                    .is_none()
            {
                let mut cache = self
                    .read_occupancy_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                // 二次复核代次后再落盘缓存，彻底关闭 check 与锁 cache 之间的 ABA 窗口。
                if self.read_occupancy_cache_epoch.load(Ordering::Acquire) == epoch_before {
                    if cache.len() >= 128 && !cache.contains_key(&cache_key) {
                        cache.retain(|_, (at, _)| at.elapsed() < READ_OCCUPANCY_CACHE_TTL);
                        if cache.len() >= 128 {
                            cache.clear();
                        }
                    }
                    cache.insert(cache_key, (Instant::now(), occupied));
                }
            }
            if let Some(tx) = tx {
                let _ = tx.send(Some(occupied));
            }
            return occupied;
        }
        matches!(
            self.probe_external_occupancy(Some(&c.id), &c.config, &c.native_id, true, source)
                .await,
            ExternalOccupancy::Occupied
        )
    }

    /// 写操作或启动 ACP 前的强制占用保护：只要检测到外部 Antigravity App / CLI 占用，立即拒绝写入。
    pub(super) async fn ensure_not_externally_occupied(
        &self,
        c: &Conversation,
    ) -> anyhow::Result<()> {
        if self.is_externally_occupied(c).await {
            return Err(error(
                409,
                "此 Antigravity 会话已在另一个应用（Antigravity App 或 agy CLI）中打开，请先在那边关闭会话后再继续。",
            ));
        }
        Ok(())
    }

    /// 检测已有原生会话实际归属的 Antigravity 数据目录（`antigravity` / `antigravity-cli` / `antigravity-ide`），
    /// 供 `agy acp --app-data-dir` 定位轨迹库，避免桌面 App 会话续聊时触发 `trajectory not found`。
    pub(super) async fn resolve_session_app_data_dir(
        root: Option<PathBuf>,
        native_id: &str,
    ) -> Option<&'static str> {
        if !local_store::valid_native_id(native_id) {
            return None;
        }
        let gemini_root = root?;
        let native_id = native_id.to_owned();
        tokio::task::spawn_blocking(move || {
            local_store::detect_session_app_data_dir(&gemini_root, &native_id)
        })
        .await
        .ok()
        .flatten()
    }

    /// 校验被动转录同步持 `saved` 锁后的 7 项基础防漂移守卫：
    /// 会话可接受运行时写入、未处于活跃轮次且未压缩中、原生会话/编辑历史/回退水位均未漂移，
    /// 且被动结算代次与读盘前捕获的 `start_settle_gen` 一致。
    pub(super) fn matches_passive_transcript_guard(
        &self,
        id: &str,
        conv: &Conversation,
        snapshot: &Conversation,
        start_settle_gen: u64,
    ) -> bool {
        conv.can_accept_runtime_write()
            && !conv.active()
            && !conv.compacting()
            && conv.native_id == snapshot.native_id
            && conv.edit_history_head == snapshot.edit_history_head
            && conv.rewound_transcript_len == snapshot.rewound_transcript_len
            && self.current_passive_settle_gen(id) == start_settle_gen
    }

    /// 在跳过全量重读的同步路径（超大转录文件或本地水位未变）上，按需执行 O(1) 有界尾读并清理已越过的 `/rewind` 水位。
    ///
    /// - `require_transcript_watermark_unchanged`：是否要求持锁后 `local_transcript_mtime_ms` / `local_transcript_len` 仍与快照一致；
    /// - `apply_tail_snapshot`：持 `saved` 锁并通过全部 TOCTOU 校验后执行的尾快照处理闭包。
    #[allow(clippy::too_many_arguments)]
    async fn refresh_tail_and_clear_rewind_without_full_read<F>(
        &self,
        id: &str,
        c: &Conversation,
        gemini_root: PathBuf,
        native_id: String,
        observed_len: u64,
        start_settle_gen: u64,
        require_transcript_watermark_unchanged: bool,
        apply_tail_snapshot: F,
    ) where
        F: FnOnce(&mut Conversation, Option<local_store::TranscriptTailSnapshot>),
    {
        let need_tail =
            c.passive_wakeup.last_known_tail.is_none() && !c.active() && !c.compacting();
        let need_clear_rewind = c
            .rewound_transcript_len
            .is_some_and(|rewound_len| observed_len > rewound_len)
            && !c.active()
            && !c.compacting();
        if !(need_tail || need_clear_rewind) {
            return;
        }
        let tail_snap = if need_tail {
            Some(
                tokio::task::spawn_blocking(move || {
                    local_store::read_local_transcript_tail_snapshot(&gemini_root, &native_id)
                })
                .await
                .unwrap_or_else(|_| local_store::TranscriptTailSnapshot::unknown()),
            )
        } else {
            None
        };
        let mut saved = self.saved.lock().await;
        if let Some(conv) = saved.conversations.get_mut(id).filter(|conv| {
            self.matches_passive_transcript_guard(id, conv, c, start_settle_gen)
                && (!require_transcript_watermark_unchanged
                    || (conv.local_transcript_mtime_ms == c.local_transcript_mtime_ms
                        && conv.local_transcript_len == c.local_transcript_len))
        }) {
            apply_tail_snapshot(conv, tail_snap);
            if conv
                .rewound_transcript_len
                .is_some_and(|rewound_len| observed_len > rewound_len)
            {
                conv.rewound_transcript_len = None;
                // 仅清除元数据水位，未改动正文，不重写侧文件。
                let _ = self.persist_locked(&mut saved, None).await;
            }
        }
    }

    /// 按实例配置的上下文窗口投影前后用量，并在展示口径变化时广播 `thread/tokenUsage/updated`。
    pub(super) fn publish_token_usage_if_display_changed(
        &self,
        thread_id: &str,
        before: &Value,
        after: &Value,
        model: &str,
        instance_id: &str,
    ) {
        let configured_window = self.configured_context_window(instance_id);
        let effective_before =
            projection::apply_configured_context_window(before, model, configured_window);
        let effective_after =
            projection::apply_configured_context_window(after, model, configured_window);
        if projection::context_usage_display_changed(&effective_before, &effective_after) {
            self.publish(json!({
                "method": "thread/tokenUsage/updated",
                "params": { "threadId": thread_id, "tokenUsage": effective_after },
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refresh_tail_and_clear_rewind_without_full_read_handles_watermark_and_callback_modes()
    {
        struct Case {
            name: &'static str,
            require_watermark_unchanged: bool,
            mutate_watermark_before_call: bool,
            rewound_len: Option<u64>,
            observed_len: u64,
            expect_callback: bool,
            expect_rewound_after: Option<u64>,
        }

        let cases = [
            Case {
                name: "large_file_allows_watermark_drift_and_clears_rewind",
                require_watermark_unchanged: false,
                mutate_watermark_before_call: true,
                rewound_len: Some(100),
                observed_len: 200,
                expect_callback: true,
                expect_rewound_after: None,
            },
            Case {
                name: "not_needs_read_matching_watermark_runs_callback_and_clears_rewind",
                require_watermark_unchanged: true,
                mutate_watermark_before_call: false,
                rewound_len: Some(100),
                observed_len: 200,
                expect_callback: true,
                expect_rewound_after: None,
            },
            Case {
                name: "not_needs_read_drifted_watermark_skips_callback_and_keeps_rewind",
                require_watermark_unchanged: true,
                mutate_watermark_before_call: true,
                rewound_len: Some(100),
                observed_len: 200,
                expect_callback: false,
                expect_rewound_after: Some(100),
            },
            Case {
                name: "skip_when_tail_known_and_rewind_not_exceeded",
                require_watermark_unchanged: false,
                mutate_watermark_before_call: false,
                rewound_len: Some(300),
                observed_len: 200,
                expect_callback: false,
                expect_rewound_after: Some(300),
            },
        ];

        for case in cases {
            let (dir, ag, _auth, _rt) = super::super::tests::audit_fixture("", false, true).await;
            let tid = ag
                .saved
                .lock()
                .await
                .conversations
                .keys()
                .next()
                .unwrap()
                .clone();
            let snapshot = {
                let mut saved = ag.saved.lock().await;
                let conv = saved.conversations.get_mut(&tid).unwrap();
                conv.local_transcript_mtime_ms = 1000;
                conv.local_transcript_len = 150;
                conv.rewound_transcript_len = case.rewound_len;
                if case.name == "skip_when_tail_known_and_rewind_not_exceeded" {
                    conv.passive_wakeup.last_known_tail =
                        Some(local_store::TranscriptTailSnapshot::unknown().cursor());
                } else {
                    conv.passive_wakeup.last_known_tail = None;
                }
                conv.clone()
            };
            if case.mutate_watermark_before_call {
                let mut saved = ag.saved.lock().await;
                let conv = saved.conversations.get_mut(&tid).unwrap();
                conv.local_transcript_len = 999;
            }
            let start_gen = ag.current_passive_settle_gen(&tid);
            let mut called = false;
            ag.refresh_tail_and_clear_rewind_without_full_read(
                &tid,
                &snapshot,
                dir.path().to_path_buf(),
                snapshot.native_id.clone(),
                case.observed_len,
                start_gen,
                case.require_watermark_unchanged,
                |conv, _tail_snap| {
                    called = true;
                    conv.passive_wakeup.confirmed_no_transcript_on_disk = false;
                },
            )
            .await;
            assert_eq!(called, case.expect_callback, "{}", case.name);
            let after = ag.conversation(&tid).await.unwrap();
            assert_eq!(
                after.rewound_transcript_len, case.expect_rewound_after,
                "{}",
                case.name
            );
        }
    }

    #[tokio::test]
    async fn wsl_occupancy_detailed_handles_explicit_exempt_and_require_exempt_hit_modes() {
        struct Case {
            name: &'static str,
            use_explicit_exempt: bool,
            require_exempt_hit: bool,
        }

        let cases = [
            Case {
                name: "sampled_exempt_relaxed_mode",
                use_explicit_exempt: false,
                require_exempt_hit: false,
            },
            Case {
                name: "explicit_exempt_relaxed_mode",
                use_explicit_exempt: true,
                require_exempt_hit: false,
            },
            Case {
                name: "explicit_exempt_require_hit_mode",
                use_explicit_exempt: true,
                require_exempt_hit: true,
            },
        ];

        let (_dir, ag, _auth, _rt) = super::super::tests::audit_fixture("", false, true).await;
        let config = EnvConfig {
            distribution: "Ubuntu".into(),
            user: "fixture-user".into(),
            executable: "/fixture/bin/agy".into(),
        };
        let explicit = HashMap::from([("native-1".to_owned(), vec!["host-1".to_owned()])]);

        for case in cases {
            let gate = ag
                .lock(&format!("wsl-occupancy:{}", config.instance_id()))
                .await;
            let held = gate.lock().await;
            let ag_clone = ag.clone();
            let config_clone = config.clone();
            let explicit_clone = explicit.clone();
            let handle = tokio::spawn(async move {
                let exempt = case.use_explicit_exempt.then_some(&explicit_clone);
                ag_clone
                    .wsl_occupancy_detailed(&config_clone, &[], exempt, case.require_exempt_hit)
                    .await
            });
            tokio::task::yield_now().await;
            assert!(
                !handle.is_finished(),
                "{}: 持实例探测锁期间不应越过锁门控",
                case.name
            );
            drop(held);
            let result = handle.await.unwrap();
            assert_eq!(
                result, None,
                "{}: 空 native_ids 应在持锁后由底层校验安全返回 None",
                case.name
            );
        }
    }
}
