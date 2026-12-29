//! 大输出自动 gzip 压缩、`deferOutput` 摘要存根构造与按需解压编解码器。
//!
//! 拆离策略：
//! - 单轮落盘时扫描 `items` 中的大文本输出字段（`output`、`stdout`、`stderr`、`diff`、
//!   `aggregatedOutput`、`content` 及 `fileChange.changes[*].{diff,patch,content}`），
//!   超过阈值（默认 4096 字节）即 gzip 压缩存入 `session_item_outputs`，
//!   并在 `session_turns.payload_json` 原位替换为轻存根：
//!   `{ "deferred": true, "blobId": "...", "byteLen": N, "preview": "..." }`。
//! - 不拆离 `userMessage` 的 `content` 字段，保证用户消息原文与轻目录提取不受影响。
//! - 若字段已是合法 `deferOutput` 存根，则幂等保留其 `blobId` 并记入活跃引用集合，
//!   避免仅更新轮次状态时误删仍在引用的历史大输出 Blob。

use anyhow::{Context, bail};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::{Read, Write};

/// 默认大输出自动拆离阈值（字节）。
pub const DEFAULT_DEFER_OUTPUT_BYTES: usize = 4096;

/// 默认 `deferOutput` 存根中 `preview` 的最大字符数。
pub const DEFAULT_DEFER_PREVIEW_CHARS: usize = 240;

/// 当前默认压缩编解码器标识。
pub const CODEC_GZIP: &str = "gzip";

/// 单条大输出按需解压的安全字节上限（64 MiB），防止恶意/损坏压缩炸弹引发 OOM。
pub const MAX_HYDRATED_BLOB_BYTES: usize = 64 * 1024 * 1024;

/// 扫描 item 顶层的大输出字段名集合。
const TOP_LEVEL_OUTPUT_FIELDS: &[&str] = &[
    "output",
    "stdout",
    "stderr",
    "diff",
    "aggregatedOutput",
    "content",
];

/// 扫描 `changes[*]` 嵌套变更项的大输出字段名集合。
const CHANGE_ITEM_OUTPUT_FIELDS: &[&str] = &["diff", "patch", "content"];

/// 原位写入 `session_turns.payload_json` 的轻量 `deferOutput` 摘要存根。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeferredOutputStub {
    pub deferred: bool,
    pub blob_id: String,
    pub byte_len: usize,
    pub preview: String,
}

/// 待写入 `session_item_outputs` 的压缩大输出记录。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeferredBlobRecord {
    pub blob_id: String,
    pub turn_seq: i64,
    pub item_id: String,
    pub field_name: String,
    pub codec: String,
    pub raw_bytes: usize,
    pub compressed_blob: Vec<u8>,
}

/// 对单轮载荷执行大输出拆离后的结果摘要。
#[derive(Clone, Debug)]
pub struct DeferExtractionResult {
    /// 拆离后的轻量轮次 JSON（可直接序列化落入 `session_turns.payload_json`）。
    pub payload: Value,
    /// 本次新生成需要入库的压缩 Blob 记录（已存在相同 `blob_id` 时不再压缩也不再加入）。
    pub new_blobs: Vec<DeferredBlobRecord>,
    /// 本轮当前仍引用的全部 `blob_id`（含本次新拆离、已存在复用与原本保留的存根），用于精确清理孤儿 Blob。
    pub referenced_blob_ids: HashSet<String>,
    /// 本轮是否包含至少一个 `deferOutput` 存根。
    pub has_deferred_output: bool,
    /// 本次实际调用 gzip 压缩的次数（命中既有 `blob_id` 时跳过压缩，不计入）。
    pub compression_calls: usize,
    /// 本次因 `blob_id` 已存在而跳过压缩与写入的 Blob 数量。
    pub skipped_existing_blobs: usize,
}

/// 使用 gzip 压缩 UTF-8 文本。
pub fn compress_utf8(raw: &str) -> anyhow::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(raw.as_bytes())
        .context("gzip 写入大输出原始字节失败")?;
    encoder.finish().context("gzip 结束压缩流失败")
}

/// 按给定编解码器标识解压为 UTF-8 文本（内置 [`MAX_HYDRATED_BLOB_BYTES`] 安全解压上限）。
pub fn decompress_utf8(codec: &str, compressed: &[u8]) -> anyhow::Result<String> {
    decompress_utf8_with_limit(codec, compressed, MAX_HYDRATED_BLOB_BYTES)
}

/// 按给定编解码器与字节上限安全解压 UTF-8 文本。
///
/// 使用 `Read::take(max_bytes + 1)` 流式截停读取：一旦解压输出超过 `max_bytes` 立即返回 `Err`，
/// 防止恶意构造或损坏的高压缩比 gzip 炸弹耗尽内存。
pub(crate) fn decompress_utf8_with_limit(
    codec: &str,
    compressed: &[u8],
    max_bytes: usize,
) -> anyhow::Result<String> {
    if codec != CODEC_GZIP {
        bail!("不支持的大输出压缩编解码器：{codec}");
    }
    let read_limit = u64::try_from(max_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let decoder = GzDecoder::new(compressed);
    let mut limited = decoder.take(read_limit);
    let mut raw_buf = Vec::new();
    limited
        .read_to_end(&mut raw_buf)
        .context("gzip 解压大输出内容失败")?;
    if raw_buf.len() > max_bytes {
        bail!("大输出解压字节数超过安全上限（>{max_bytes} 字节），已拒绝解压");
    }
    String::from_utf8(raw_buf).context("gzip 解压大输出内容不是合法 UTF-8 文本")
}

/// 生成确定性 `blob_id`：绑定 `(turn_seq, item_id, field_name, raw)` 的 SHA-256。
///
/// 将轮次序号与字段路径一并纳入摘要，既能保证同轮同内容幂等稳定，
/// 又可确保不同轮次即使输出相同文本也不会共享同一 `blob_id`，避免覆盖清理单轮孤儿时误伤他轮。
pub fn compute_blob_id(turn_seq: i64, item_id: &str, field_name: &str, raw: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(turn_seq.to_le_bytes());
    hasher.update(b"\0");
    hasher.update(item_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(field_name.as_bytes());
    hasher.update(b"\0");
    hasher.update(raw.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(2 + 32);
    hex.push_str("b-");
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// 安全按字符数截断 UTF-8 预览文本（绝不在多字节字符边界 panic）。
pub fn build_text_preview(raw: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut iter = raw.chars();
    let mut preview = String::new();
    for _ in 0..max_chars {
        let Some(ch) = iter.next() else {
            return preview;
        };
        preview.push(ch);
    }
    if iter.next().is_some() {
        preview.push('…');
    }
    preview
}

/// 若给定 JSON 值已是合法 `deferOutput` 存根，则返回其 `blobId`。
pub fn deferred_stub_blob_id(value: &Value) -> Option<&str> {
    let obj = value.as_object()?;
    if obj.get("deferred").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    obj.get("blobId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
}

/// 扫描单轮 JSON 的 `items`，将超过 `threshold_bytes` 的大输出字段压缩拆离为 `deferOutput` 存根。
pub fn extract_and_defer_turn_outputs(
    turn_payload: &Value,
    turn_seq: i64,
    threshold_bytes: usize,
) -> anyhow::Result<DeferExtractionResult> {
    let empty = HashSet::new();
    extract_and_defer_turn_outputs_with_existing(turn_payload, turn_seq, threshold_bytes, &empty)
}

/// 扫描单轮 JSON 的 `items` 拆离大输出：若计算出的确定性 `blob_id` 已存在于 `existing_blob_ids`，
/// 直接生成轻存根并保留活跃引用，跳过 gzip 压缩与写库，避免重复压缩与写放大。
pub fn extract_and_defer_turn_outputs_with_existing(
    turn_payload: &Value,
    turn_seq: i64,
    threshold_bytes: usize,
    existing_blob_ids: &HashSet<String>,
) -> anyhow::Result<DeferExtractionResult> {
    extract_and_defer_turn_outputs_inner(
        turn_payload,
        turn_seq,
        threshold_bytes,
        DeferMode::CompressMissing(existing_blob_ids),
    )
}

/// 仅将单轮 JSON 中超过阈值的大输出替换为 `deferOutput` 轻存根，不执行任何 gzip 压缩。
/// 供只读端点与 `/api/read/history` 在镜像落后时从内存主数据直接构建与 SQLite 路径同口径的轻视图。
pub fn defer_turn_outputs_for_view(
    turn_payload: &Value,
    turn_seq: i64,
    threshold_bytes: usize,
) -> anyhow::Result<(Value, bool)> {
    let result = extract_and_defer_turn_outputs_inner(
        turn_payload,
        turn_seq,
        threshold_bytes,
        DeferMode::StubOnly,
    )?;
    Ok((result.payload, result.has_deferred_output))
}

/// 零克隆判定单轮原始 JSON 是否包含需要拆离的大输出或已有 `deferOutput` 存根（供内存直读 `turnIndex` 使用）。
pub(crate) fn turn_has_deferred_output(turn_payload: &Value, threshold_bytes: usize) -> bool {
    let Some(items) = turn_payload.get("items").and_then(Value::as_array) else {
        return false;
    };
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let item_type = obj.get("type").and_then(Value::as_str).unwrap_or_default();
        for &field in TOP_LEVEL_OUTPUT_FIELDS {
            if item_type == "userMessage" && field == "content" {
                continue;
            }
            if let Some(slot) = obj.get(field)
                && value_is_deferred_or_large(slot, threshold_bytes)
            {
                return true;
            }
        }
        if let Some(changes) = obj.get("changes").and_then(Value::as_array) {
            for change in changes {
                let Some(change_obj) = change.as_object() else {
                    continue;
                };
                for &field in CHANGE_ITEM_OUTPUT_FIELDS {
                    if let Some(slot) = change_obj.get(field)
                        && value_is_deferred_or_large(slot, threshold_bytes)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// 在内存原始轮次切片中按确定性 `blob_id` 定位大输出原文（零压缩、自动跳过 `_metricsRetired` 哨兵项），
/// 供只读端点 `hydrateOutput` 在镜像落后且会话已加载在内存时直接补水。
pub fn find_deferred_output_in_turns<T: std::borrow::Borrow<Value>>(
    raw_turns: &[T],
    blob_id: &str,
    threshold_bytes: usize,
) -> Option<String> {
    if blob_id.trim().is_empty() {
        return None;
    }
    let mut turn_seq = 0i64;
    for raw_turn_item in raw_turns {
        let raw_turn = raw_turn_item.borrow();
        if crate::incremental_sync::is_metrics_retired_turn(raw_turn) {
            continue;
        }
        let current_seq = turn_seq;
        turn_seq += 1;
        let Some(items) = raw_turn.get("items").and_then(Value::as_array) else {
            continue;
        };
        for (item_idx, item) in items.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let item_type = obj.get("type").and_then(Value::as_str).unwrap_or_default();
            let item_id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("item-{item_idx}"));

            for &field in TOP_LEVEL_OUTPUT_FIELDS {
                if item_type == "userMessage" && field == "content" {
                    continue;
                }
                if let Some(raw) = obj.get(field).and_then(Value::as_str)
                    && raw.len() > threshold_bytes
                    && compute_blob_id(current_seq, &item_id, field, raw) == blob_id
                {
                    return Some(raw.to_owned());
                }
            }

            if let Some(changes) = obj.get("changes").and_then(Value::as_array) {
                for (change_idx, change) in changes.iter().enumerate() {
                    let Some(change_obj) = change.as_object() else {
                        continue;
                    };
                    for &field in CHANGE_ITEM_OUTPUT_FIELDS {
                        if let Some(raw) = change_obj.get(field).and_then(Value::as_str)
                            && raw.len() > threshold_bytes
                        {
                            let nested_field = format!("changes[{change_idx}].{field}");
                            if compute_blob_id(current_seq, &item_id, &nested_field, raw) == blob_id
                            {
                                return Some(raw.to_owned());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn value_is_deferred_or_large(slot: &Value, threshold_bytes: usize) -> bool {
    deferred_stub_blob_id(slot).is_some()
        || slot.as_str().is_some_and(|raw| raw.len() > threshold_bytes)
}

#[derive(Clone, Copy)]
enum DeferMode<'a> {
    CompressMissing(&'a HashSet<String>),
    StubOnly,
}

fn extract_and_defer_turn_outputs_inner(
    turn_payload: &Value,
    turn_seq: i64,
    threshold_bytes: usize,
    mode: DeferMode<'_>,
) -> anyhow::Result<DeferExtractionResult> {
    let mut light = turn_payload.clone();
    let mut new_blobs = Vec::new();
    let mut referenced_blob_ids = HashSet::new();
    let mut compression_calls = 0usize;
    let mut skipped_existing_blobs = 0usize;

    if let Some(items) = light.get_mut("items").and_then(Value::as_array_mut) {
        for (item_idx, item) in items.iter_mut().enumerate() {
            let Some(obj) = item.as_object_mut() else {
                continue;
            };
            let item_type = obj
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let item_id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("item-{item_idx}"));

            // 扫描 item 顶层输出字段（排除 userMessage.content，保留用户原始消息文本）。
            for &field in TOP_LEVEL_OUTPUT_FIELDS {
                if item_type == "userMessage" && field == "content" {
                    continue;
                }
                if let Some(slot) = obj.get_mut(field) {
                    maybe_defer_field(
                        slot,
                        turn_seq,
                        &item_id,
                        field,
                        threshold_bytes,
                        mode,
                        &mut new_blobs,
                        &mut referenced_blob_ids,
                        &mut compression_calls,
                        &mut skipped_existing_blobs,
                    )?;
                }
            }

            // 扫描 fileChange 等条目的 `changes[*]` 嵌套大 diff/patch/content 字段。
            if let Some(changes) = obj.get_mut("changes").and_then(Value::as_array_mut) {
                for (change_idx, change) in changes.iter_mut().enumerate() {
                    let Some(change_obj) = change.as_object_mut() else {
                        continue;
                    };
                    for &field in CHANGE_ITEM_OUTPUT_FIELDS {
                        if let Some(slot) = change_obj.get_mut(field) {
                            let nested_field = format!("changes[{change_idx}].{field}");
                            maybe_defer_field(
                                slot,
                                turn_seq,
                                &item_id,
                                &nested_field,
                                threshold_bytes,
                                mode,
                                &mut new_blobs,
                                &mut referenced_blob_ids,
                                &mut compression_calls,
                                &mut skipped_existing_blobs,
                            )?;
                        }
                    }
                }
            }
        }
    }

    let has_deferred_output = !referenced_blob_ids.is_empty();
    Ok(DeferExtractionResult {
        payload: light,
        new_blobs,
        referenced_blob_ids,
        has_deferred_output,
        compression_calls,
        skipped_existing_blobs,
    })
}

/// 将单轮载荷中的全部 `deferOutput` 存根原位还原为原始字符串（与 `maybe_defer_field` 位置严格对称），
/// 供写路径或 LRU 驱逐后的会话从 SQLite 主存储重建完整内存轮次时使用。
pub fn rehydrate_deferred_turn_outputs<F>(
    turn: &mut Value,
    resolve: &mut F,
) -> anyhow::Result<usize>
where
    F: FnMut(&str) -> anyhow::Result<Option<String>>,
{
    let mut restored = 0usize;
    let Some(items) = turn.get_mut("items").and_then(Value::as_array_mut) else {
        return Ok(0);
    };
    for item in items.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let item_type = obj
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        for &field in TOP_LEVEL_OUTPUT_FIELDS {
            if item_type == "userMessage" && field == "content" {
                continue;
            }
            if let Some(slot) = obj.get_mut(field)
                && let Some(blob_id) = deferred_stub_blob_id(slot).map(str::to_owned)
                && let Some(raw) = resolve(&blob_id)?
            {
                *slot = Value::String(raw);
                restored += 1;
            }
        }
        if let Some(changes) = obj.get_mut("changes").and_then(Value::as_array_mut) {
            for change in changes.iter_mut() {
                let Some(change_obj) = change.as_object_mut() else {
                    continue;
                };
                for &field in CHANGE_ITEM_OUTPUT_FIELDS {
                    if let Some(slot) = change_obj.get_mut(field)
                        && let Some(blob_id) = deferred_stub_blob_id(slot).map(str::to_owned)
                        && let Some(raw) = resolve(&blob_id)?
                    {
                        *slot = Value::String(raw);
                        restored += 1;
                    }
                }
            }
        }
    }
    Ok(restored)
}

#[allow(clippy::too_many_arguments)]
fn maybe_defer_field(
    slot: &mut Value,
    turn_seq: i64,
    item_id: &str,
    field_name: &str,
    threshold_bytes: usize,
    mode: DeferMode<'_>,
    new_blobs: &mut Vec<DeferredBlobRecord>,
    referenced_blob_ids: &mut HashSet<String>,
    compression_calls: &mut usize,
    skipped_existing_blobs: &mut usize,
) -> anyhow::Result<()> {
    if let Some(existing_blob_id) = deferred_stub_blob_id(slot) {
        referenced_blob_ids.insert(existing_blob_id.to_owned());
        return Ok(());
    }
    let Some(raw) = slot.as_str() else {
        return Ok(());
    };
    if raw.len() <= threshold_bytes {
        return Ok(());
    }

    let raw_bytes = raw.len();
    let blob_id = compute_blob_id(turn_seq, item_id, field_name, raw);
    let stub = DeferredOutputStub {
        deferred: true,
        blob_id: blob_id.clone(),
        byte_len: raw_bytes,
        preview: build_text_preview(raw, DEFAULT_DEFER_PREVIEW_CHARS),
    };
    let stub_value = serde_json::to_value(&stub).context("序列化 deferOutput 存根失败")?;
    referenced_blob_ids.insert(blob_id.clone());

    match mode {
        DeferMode::StubOnly => {
            *slot = stub_value;
        }
        DeferMode::CompressMissing(existing_blob_ids) => {
            // ARCH-R01：已存在相同 blob_id 的大输出不再压缩也不再写库，仅替换为轻存根并保留引用。
            if existing_blob_ids.contains(&blob_id) {
                *skipped_existing_blobs += 1;
                *slot = stub_value;
                return Ok(());
            }
            let compressed_blob = compress_utf8(raw)?;
            *compression_calls += 1;
            *slot = stub_value;
            new_blobs.push(DeferredBlobRecord {
                blob_id,
                turn_seq,
                item_id: item_id.to_owned(),
                field_name: field_name.to_owned(),
                codec: CODEC_GZIP.to_owned(),
                raw_bytes,
                compressed_blob,
            });
        }
    }
    Ok(())
}
