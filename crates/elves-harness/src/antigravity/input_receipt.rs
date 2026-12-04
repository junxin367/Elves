//! 在官方 CLI 的本地会话转录中核对刚投递的用户输入。不把文件变大或管道写入当成送达。

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::send_timing::{self, Collector};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ExpectedInput {
    pub text: String,
    pub image_count: usize,
}

#[derive(Clone)]
pub(super) struct Source {
    root: PathBuf,
    native: String,
    relative: PathBuf,
    new_session: bool,
}

// 只读末尾的一条旧记录和本次增量；巨大的工具结果或图片不应让一次发送扫描全部会话。
const READ_LIMIT: usize = 256 * 1024;
const ANCHOR_BYTES: usize = 256;

pub(super) fn matchable_input(blocks: &[Value], turns: &[Value]) -> Option<ExpectedInput> {
    let unavailable = |reason| {
        send_timing::checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
        None
    };
    // 支持单段正文（可附带图片块）在原生转录中快速核对；纯图片、斜杠命令、多段正文及包装标记仍交由 ACP 事件/终态确认。
    let mut text = None;
    let mut image_count = 0usize;
    for block in blocks {
        match block["type"].as_str() {
            Some("text") => {
                if text.is_some() {
                    return unavailable("multiple_text_blocks");
                }
                text = block["text"].as_str();
            }
            Some("image") => {
                if !block["data"].as_str().is_some_and(|s| !s.is_empty())
                    || !block["mimeType"]
                        .as_str()
                        .is_some_and(|m| m.starts_with("image/") && m.len() > "image/".len())
                {
                    return unavailable("invalid_image");
                }
                image_count += 1;
            }
            _ => return unavailable("unsupported_block"),
        }
    }
    let Some(text) = text else { return unavailable("no_text") };
    if text.is_empty()
        || text.len() > READ_LIMIT
        || text.trim_start().starts_with('/')
        || text.contains("<USER_REQUEST>")
        || text.contains("</USER_REQUEST>")
    {
        return unavailable("unmatchable_text");
    }
    // 已完成轮次的旧输入早于基线偏移与 step_index 落盘，可安全复用快速核对；
    // 仍在执行、结果未结案或缺少终态的轮次若存在同文输入，仍由原 ACP 请求确认，不按文字猜归属。
    let ambiguous = turns.iter().any(|turn| {
        let settled_completed = turn["status"] == "completed"
            && turn.get("_pendingUserItem").is_none()
            && turn["_pendingPrompts"].as_u64().unwrap_or(0) == 0;
        if settled_completed {
            return false;
        }
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(turn.get("_pendingUserItem"))
            .any(|item| {
                item["type"] == "userMessage"
                    && item["content"]
                        .as_array()
                        .is_some_and(|parts| parts.iter().any(|p| p["text"].as_str() == Some(text)))
            })
    });
    if ambiguous {
        return unavailable("ambiguous_input");
    }
    Some(ExpectedInput {
        text: text.to_owned(),
        image_count,
    })
}

impl Source {
    pub fn new(root: PathBuf, product: &str, native: &str, new_session: bool) -> Option<Self> {
        if !root.is_absolute()
            || !super::local_store::valid_app_data_dir(product)
            || !super::local_store::valid_native_id(native)
        {
            return None;
        }
        Some(Self {
            root,
            native: native.to_owned(),
            relative: Path::new(product)
                .join("brain")
                .join(native)
                .join(".system_generated/logs/transcript_full.jsonl"),
            new_session,
        })
    }

    fn open(&self) -> std::io::Result<File> {
        // 固定运行时实际使用的产品目录及 native ID；不跨实例寻找同名文件，不跟随目录链接读取其他文件。
        let path = self.root.join(&self.relative);
        let root = self.root.canonicalize()?;
        if path.canonicalize()? != root.join(&self.relative)
            || !fs::symlink_metadata(&self.root)?.is_dir()
        {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        if !fs::symlink_metadata(&path)?.is_file() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        File::open(path)
    }

    pub async fn baseline(self, first: bool, allow_rewind_step_reset: bool) -> Option<Cursor> {
        // WSL 路径不可用时及时降级，不能为了提速反而让普通派发等待慢磁盘。
        let started = Instant::now();
        let timing = send_timing::current();
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            tokio::task::spawn_blocking(move || {
                let unavailable = |reason| {
                    if let Some(timing) = &timing {
                        timing.checkpoint("agy_receipt_unavailable", json!({"reason":reason}));
                    }
                    None
                };
                let (offset, step, anchor) = match self.open() {
                    Ok(mut file) => {
                        let Ok(metadata) = file.metadata() else { return unavailable("baseline_metadata_failed") };
                        let end = metadata.len();
                        if end == 0 && first && self.new_session {
                            (0, None, vec![])
                        } else {
                            let start = end.saturating_sub(READ_LIMIT as u64);
                            if file.seek(SeekFrom::Start(start)).is_err() { return unavailable("baseline_read_failed") }
                            let mut bytes = vec![0; (end - start) as usize];
                            if file.read_exact(&mut bytes).is_err() { return unavailable("baseline_read_failed") }
                            let Some(rows) = bytes.strip_suffix(b"\n") else { return unavailable("baseline_incomplete") };
                            let last = rows.rsplit(|&b| b == b'\n').next()?;
                            if start > 0 && last.len() == rows.len() {
                                return unavailable("baseline_record_too_large");
                            }
                            let Some(step) = serde_json::from_slice::<Value>(last).ok()
                                .and_then(|row| row["step_index"].as_u64()) else {
                                return unavailable("baseline_missing_step");
                            };
                            let anchor = bytes[bytes.len().saturating_sub(ANCHOR_BYTES)..].to_vec();
                            (end, Some(step), anchor)
                        }
                    }
                    // 只有本运行时刚创建的空会话允许没有基线；恢复的旧会话缺历史时不能误认后来回放的记录。
                    Err(e)
                        if e.kind() == std::io::ErrorKind::NotFound
                            && first
                            && self.new_session =>
                    {
                        (0, None, vec![])
                    }
                    Err(_) => return unavailable("baseline_open_failed"),
                };
                Some(Cursor {
                    source: self,
                    offset,
                    step,
                    anchor,
                    allow_rewind_step_reset,
                })
            }),
        )
        .await;
        let reason = match &result {
            Ok(Ok(Some(_))) => "ready",
            Ok(Ok(None)) => "unavailable",
            Ok(Err(_)) => "worker_failed",
            Err(_) => "budget_exhausted",
        };
        send_timing::checkpoint("agy_receipt_baseline", json!({
            "reason":reason,"durationMs":started.elapsed().as_millis() as u64
        }));
        result.ok()?.ok()?
    }
}

pub(super) struct Cursor {
    source: Source,
    offset: u64,
    step: Option<u64>,
    anchor: Vec<u8>,
    allow_rewind_step_reset: bool,
}

impl Cursor {
    // Some(false) 表示证据有歧义，立即退出快速路径，不再跳过可疑记录继续寻找同名输入。
    #[cfg(test)]
    fn inspect(&self, expected: &ExpectedInput, since: u64) -> Option<bool> {
        self.inspect_input(expected, since, false)
    }

    fn media_matches(&self, row: &Value, expected_images: usize) -> bool {
        let media = match row.get("media") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(items)) => items.as_slice(),
            Some(_) => return false,
        };
        if media.len() != expected_images {
            return false;
        }
        if expected_images == 0 {
            return true;
        }
        // 官方 agy CLI 保存大图时可能重编码格式（如 PNG 转为 JPEG），
        // 因此校验图片数量、image/* 类型及落盘路径归属本会话 .user_uploaded 目录，不按原始字节或源 MIME 误拒。
        let needle = format!("/brain/{}/.user_uploaded/", self.source.native);
        media.iter().all(|entry| {
            let mime_ok = entry["mime_type"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("image/") && mime.len() > "image/".len());
            let uri_ok = entry["uri"].as_str().is_some_and(|uri| {
                let normalized = uri.replace('\\', "/");
                !normalized.contains("/../")
                    && !normalized.ends_with("/..")
                    && normalized.contains(&needle)
                    && !normalized.ends_with(&needle)
            });
            mime_ok && uri_ok
        })
    }

    #[cfg(test)]
    fn inspect_input(&self, expected: &ExpectedInput, since: u64, steering: bool) -> Option<bool> {
        self.inspect_input_observed(expected, since, steering, None)
    }

    fn inspect_input_observed(
        &self, expected: &ExpectedInput, since: u64, steering: bool, timing: Option<&Collector>,
    ) -> Option<bool> {
        let reject = |reason| {
            if let Some(timing) = timing {
                timing.checkpoint("agy_transcript_rejected", json!({"reason":reason}));
            }
            Some(false)
        };
        // 常见的“还没落盘”只读一次元数据；文件增长才打开并校验路径与原末尾，避免反复读取 WSL 文件。
        match fs::symlink_metadata(self.source.root.join(&self.source.relative)) {
            Ok(meta) if !meta.is_file() => return reject("not_regular_file"),
            Ok(meta) if meta.len() == self.offset => return None,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => return reject("metadata_failed"),
            Ok(meta) => {
                // 首次增长在元数据返回时记录，不能等路径校验/读取完成后才打点，否则慢 WSL 读取会混入原生等待。
                if meta.len() > self.offset && let Some(timing) = timing {
                    timing.checkpoint("agy_transcript_changed", json!({
                        "deltaBytes":meta.len().checked_sub(self.offset),"baselineStep":self.step
                    }));
                }
            }
        }
        let mut file = match self.source.open() {
            Ok(file) => file,
            Err(e) if self.offset == 0 && e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => return reject("open_failed"),
        };
        let end = file.metadata().ok()?.len();
        let Some(delta) = end
            .checked_sub(self.offset)
            .filter(|&n| n <= READ_LIMIT as u64)
        else {
            return reject("delta_out_of_range");
        };
        if delta == 0 {
            return None;
        }
        file.seek(SeekFrom::Start(self.offset - self.anchor.len() as u64))
            .ok()?;
        let mut bytes = vec![0; self.anchor.len() + delta as usize];
        file.read_exact(&mut bytes).ok()?;
        let Some(appended) = bytes.strip_prefix(self.anchor.as_slice()) else {
            return reject("history_rewritten");
        };
        // 同次写入可能分段。不要消费半行；多条用户输入、步骤回退、历史重写均不能按正文猜归属。
        if !appended.ends_with(b"\n") {
            if let Some(timing) = timing {
                timing.checkpoint("agy_transcript_pending", json!({"reason":"partial_record"}));
            }
            return None;
        }
        let mut matched = false;
        let mut matched_step = None;
        let mut matched_created = None;
        let mut previous = self.step;
        let mut first_row = true;
        for line in appended[..appended.len() - 1].split(|&b| b == b'\n') {
            let Ok(row) = serde_json::from_slice::<Value>(line) else {
                return reject("invalid_record");
            };
            let Some(step) = row["step_index"].as_u64() else {
                return reject("missing_step");
            };
            // 多轮原位 `/rewind` 后首次重发会复用被回退轮次的较低 step_index（step > 0）；
            // 仅在显式标记 allow_rewind_step_reset 且为本次追加首条 USER_INPUT 时放行步骤号回落，
            // 仍须通过锚点、时间戳、媒体与完整正文核对，且后续行恢复严格递增校验。
            let rewind_reset_allowed = first_row
                && !steering
                && self.allow_rewind_step_reset
                && row["type"] == "USER_INPUT"
                && step > 0;
            if !rewind_reset_allowed
                && (previous.is_some_and(|s| step <= s) || previous.is_none() && step != 0)
            {
                return reject("non_increasing_step");
            }
            first_row = false;
            previous = Some(step);
            if !matched {
                // 用户要求运行中引导收到即确认：原任务仍可追加模型/工具记录，
                // 只跳过明确的 MODEL 记录；其他用户输入、缺失角色或不完整输入不能冒充本条引导。
                if steering && row["source"] == "MODEL"
                    && row["type"].as_str().is_some_and(|kind| !kind.is_empty() && kind != "USER_INPUT")
                {
                    continue;
                }
                let created = row["created_at"]
                    .as_str()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .and_then(|t| u64::try_from(t.timestamp()).ok());
                // 官方转录按整秒记时，身份依赖已核对的追加位置、用户角色、完整正文和媒体归属，不能只按时刻或子串匹配。
                if row["type"] != "USER_INPUT"
                    || row["source"] != "USER_EXPLICIT"
                    || row["status"] != "DONE"
                    || !created.is_some_and(|t| t >= since / 1000 && t <= super::now_ms() / 1000)
                    || !self.media_matches(&row, expected.image_count)
                    || !row["content"].as_str().is_some_and(|raw| {
                        raw.strip_prefix("<USER_REQUEST>\n")
                            .and_then(|s| s.split_once("\n</USER_REQUEST>"))
                            .is_some_and(|(body, rest)| {
                                body == expected.text
                                    && !rest.contains("</USER_REQUEST>")
                                    && !rest.contains("<USER_REQUEST>")
                                    && (rest.is_empty()
                                        || rest.starts_with("\n<ADDITIONAL_METADATA>"))
                            })
                    })
                {
                    return reject("input_mismatch");
                }
                matched = true;
                matched_step = Some(step);
                matched_created = created.map(|seconds| seconds * 1000);
            } else if row["type"] == "USER_INPUT" {
                return reject("another_user_input");
            }
        }
        if matched && let Some(timing) = timing {
            // 原生 created_at 只有整秒精度；独立记录，禁止用它伪造毫秒级落盘/CLI 接收时刻。
            timing.checkpoint("agy_transcript_matched", json!({
                "deltaBytes":delta,"nativeStep":matched_step,"nativeCreatedAtMs":matched_created,
                "nativeTimestampResolutionMs":1000
            }));
        }
        if steering && !matched { None } else { Some(matched) }
    }

    pub async fn observe(self, expected: ExpectedInput, since: u64) -> bool {
        self.observe_input(expected, since, false).await
    }

    pub async fn observe_steering(self, expected: ExpectedInput, since: u64) -> bool {
        self.observe_input(expected, since, true).await
    }

    async fn observe_input(self, expected: ExpectedInput, since: u64, steering: bool) -> bool {
        let mut state = (self, expected);
        let timing = send_timing::current();
        let mut polls = 0u64;
        loop {
            // 调用方限定本条消息的观察期；收到对应 RPC 终态后立即取消，不增加原生查询或重发。
            tokio::time::sleep(Duration::from_millis(200)).await;
            polls += 1;
            let probe_timing = timing.clone();
            let Ok((back, result)) = tokio::task::spawn_blocking(move || {
                let started = Instant::now();
                let result = state.0.inspect_input_observed(&state.1, since, steering, probe_timing.as_deref());
                if let Some(timing) = probe_timing {
                    timing.add_stage_duration("agyTranscriptReadMs", started.elapsed());
                }
                (state, result)
            })
            .await
            else {
                send_timing::checkpoint("agy_transcript_rejected", json!({"reason":"worker_failed"}));
                return false;
            };
            if let Some(confirmed) = result {
                send_timing::checkpoint("agy_transcript_probe_finished", json!({"ok":confirmed,"polls":polls}));
                return confirmed;
            }
            state = back;
        }
    }
}

/// 发送与引导共用观察预算，日志仅说明证据路径，不把超时或写入管道视为送达。
pub(super) async fn verify(
    proof: Option<(Cursor, ExpectedInput)>,
    written: tokio::sync::oneshot::Receiver<()>,
    since: u64,
    steering: bool,
) -> bool {
    let Some((cursor, expected)) = proof else {
        send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":"no_baseline"}));
        return false;
    };
    let _stage = send_timing::stage("agyTranscriptWaitMs");
    let result = tokio::time::timeout(Duration::from_secs(15), async {
        if written.await.is_err() {
            send_timing::checkpoint("agy_transcript_rejected", json!({"reason":"write_not_observed"}));
            return false;
        }
        if steering { cursor.observe_steering(expected, since).await }
        else { cursor.observe(expected, since).await }
    }).await;
    let reason = match &result {
        Ok(true) => "matched",
        Ok(false) => "unverified",
        Err(_) => "budget_exhausted",
    };
    send_timing::checkpoint("agy_transcript_wait_ended", json!({"reason":reason}));
    result.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text_input(text: &str) -> ExpectedInput {
        ExpectedInput {
            text: text.into(),
            image_count: 0,
        }
    }

    #[tokio::test]
    async fn agy_steering_receipt_allows_model_interleaving_but_not_another_input() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.baseline(false, false).await.unwrap();
        let now = super::super::now_ms();
        let model = json!({"step_index":6,"source":"MODEL","type":"GENERIC","status":"DONE"});
        let input = json!({"step_index":7,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
            "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n引导内容\n</USER_REQUEST>"});
        let expected = text_input("引导内容");
        fs::write(&path, format!("{base}{model}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), None);
        fs::write(&path, format!("{base}{model}\n{input}\n")).unwrap();
        assert_eq!(cursor.inspect_input(&expected, now, true), Some(true));
        assert_eq!(cursor.inspect(&expected, now), Some(false), "普通发送仍不跳过额外记录");
        for other in [
            json!({"step_index":6,"type":"GENERIC"}),
            json!({"step_index":6,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE",
                "created_at":chrono::Utc::now().to_rfc3339(),"content":"<USER_REQUEST>\n另一条\n</USER_REQUEST>"}),
        ] {
            fs::write(&path, format!("{base}{other}\n{input}\n")).unwrap();
            assert_eq!(cursor.inspect_input(&expected, now, true), Some(false));
        }
    }

    #[test]
    fn agy_input_receipt_matches_images_and_completed_repeats_but_blocks_ambiguous_inputs() {
        let text = json!({"type":"text","text":"继续"});
        let img = json!({"type":"image","data":"fixture","mimeType":"image/png"});
        let item = json!({"type":"userMessage","content":[text.clone()]});
        assert_eq!(
            matchable_input(std::slice::from_ref(&text), &[]),
            Some(ExpectedInput { text: "继续".into(), image_count: 0 })
        );
        // 带图片消息允许结合媒体数量与落盘路径核对，纯图片、非法图片块和斜杠命令仍不走快速路径。
        assert_eq!(
            matchable_input(&[text.clone(), img.clone(), img.clone()], &[]),
            Some(ExpectedInput { text: "继续".into(), image_count: 2 })
        );
        assert!(matchable_input(std::slice::from_ref(&img), &[]).is_none());
        assert!(matchable_input(&[text.clone(), json!({"type":"image","data":"fixture"})], &[]).is_none());
        assert!(matchable_input(&[json!({"type":"text","text":"/compact"})], &[]).is_none());
        // 已彻底完成的旧轮次早于基线偏移，再次发送相同指令可安全核对；未完成/未结案轮次仍拒绝猜测。
        let completed = json!({"status":"completed","_pendingPrompts":0,"items":[item.clone()]});
        assert_eq!(
            matchable_input(std::slice::from_ref(&text), &[completed]),
            Some(ExpectedInput { text: "继续".into(), image_count: 0 })
        );
        for unsettled in [
            json!({"items":[item.clone()]}),
            json!({"status":"inProgress","_pendingPrompts":1,"items":[item.clone()]}),
            json!({"status":"completed","items":[],"_pendingUserItem":item.clone()}),
            json!({"status":"interrupted","items":[item]}),
        ] {
            assert!(matchable_input(std::slice::from_ref(&text), &[unsettled]).is_none());
        }
    }

    #[tokio::test]
    async fn agy_input_receipt_verifies_media_count_type_and_session_ownership() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", false).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = "{\"step_index\":5,\"type\":\"PLANNER_RESPONSE\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.baseline(false, false).await.unwrap();
        let now = super::super::now_ms();
        let row = json!({
            "source": "USER_EXPLICIT",
            "type": "USER_INPUT",
            "status": "DONE",
            "step_index": 6,
            "created_at": chrono::Utc::now().to_rfc3339(),
            "content": "<USER_REQUEST>\n优化菜单\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 2 image(s):\n</ADDITIONAL_METADATA>",
            "media": [
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_0_1.png"},
                {"mime_type": "image/jpeg", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/uploaded_media_1_1.jpg"}
            ]
        });
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        let two_images = ExpectedInput { text: "优化菜单".into(), image_count: 2 };
        assert_eq!(cursor.inspect(&two_images, now), Some(true));
        assert_eq!(cursor.inspect(&text_input("优化菜单"), now), Some(false), "带图记录不能冒充纯文本发送");
        assert_eq!(
            cursor.inspect(&ExpectedInput { text: "优化菜单".into(), image_count: 1 }, now),
            Some(false),
            "图片数量不一致不能确认"
        );
        for bad_media in [
            json!([]),
            json!([
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/other/.user_uploaded/a.png"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
            json!([
                {"mime_type": "application/octet-stream", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/a.bin"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
            json!([
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/../evil.png"},
                {"mime_type": "image/png", "uri": "C:/Users/demo/.gemini/antigravity-cli/brain/audit/.user_uploaded/b.png"}
            ]),
        ] {
            let mut changed = row.clone();
            changed["media"] = bad_media;
            fs::write(&path, format!("{base}{changed}\n")).unwrap();
            assert_eq!(cursor.inspect(&two_images, now), Some(false));
        }
    }

    #[tokio::test]
    async fn agy_input_receipt_requires_unambiguous_new_complete_native_record() {
        let dir = tempfile::tempdir().unwrap();
        let source = Source::new(dir.path().into(), "antigravity-cli", "audit", true).unwrap();
        let path = dir.path().join(&source.relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        assert!(
            source.clone().baseline(false, false).await.is_none(),
            "旧会话缺文件不允许从零核对"
        );
        let fresh = source.clone().baseline(true, false).await.unwrap();
        let base = "{\"step_index\":5,\"type\":\"GENERIC\"}\n";
        fs::write(&path, base).unwrap();
        let cursor = source.clone().baseline(false, false).await.unwrap();
        let rewind_cursor = source.baseline(false, true).await.unwrap();
        let now = super::super::now_ms();
        let rewound_row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":2,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n编辑重发\n</USER_REQUEST>"});
        fs::write(&path, format!("{base}{rewound_row}\n")).unwrap();
        assert_eq!(cursor.inspect(&text_input("编辑重发"), now), Some(false), "普通发送仍拒绝步骤号回退");
        assert_eq!(rewind_cursor.inspect(&text_input("编辑重发"), now), Some(true), "原位 /rewind 后首次重发允许步骤号回退到 step > 0");
        fs::write(&path, base).unwrap();
        let row = json!({"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","step_index":6,
            "created_at":chrono::Utc::now().to_rfc3339(), "content":"<USER_REQUEST>\n完整内容\n</USER_REQUEST>"});
        let expected = text_input("完整内容");
        assert_eq!(
            cursor.inspect(&expected, now),
            None,
            "基线本身不是接收证据"
        );
        fs::write(&path, format!("{base}{row}")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), None, "不能读半行");
        fs::write(&path, format!("{base}{row}\n")).unwrap();
        assert_eq!(cursor.inspect(&expected, now), Some(true));
        assert_eq!(cursor.inspect(&text_input("内容"), now), Some(false));
        assert_eq!(
            fresh.inspect(&expected, now),
            Some(false),
            "新会话不认旧步骤"
        );
        for (key, value) in [
            ("source", json!("MODEL")),
            ("step_index", json!(5)),
            ("type", json!("SYSTEM_MESSAGE")),
            ("status", json!("ERROR")),
            ("created_at", json!("2001-01-01T00:00:00Z")),
            (
                "content",
                json!("<USER_REQUEST>\n完整内容\n</USER_REQUEST>\n篡改"),
            ),
        ] {
            let mut changed = row.clone();
            changed[key] = value;
            fs::write(&path, format!("{base}{changed}\n")).unwrap();
            assert_eq!(cursor.inspect(&expected, now), Some(false), "{key}");
        }
        let mut second = row.clone();
        second["step_index"] = json!(7);
        fs::write(&path, format!("{base}{row}\n{second}\n")).unwrap();
        assert_eq!(
            cursor.inspect(&expected, now),
            Some(false),
            "多条新输入不猜归属"
        );
        fs::write(&path, format!("{}{row}\n", base.replace('5', "4"))).unwrap();
        assert_eq!(
            cursor.inspect(&expected, now),
            Some(false),
            "即使长度相同也不能跨历史改写"
        );
        let mut first = row;
        first["step_index"] = json!(0);
        fs::write(&path, format!("{first}\n")).unwrap();
        assert_eq!(fresh.inspect(&expected, now), Some(true));
    }
}
