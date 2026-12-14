//! 排队编辑与普通发送共用的输入内容；恢复用元数据不参与原生执行。
use serde_json::{Value, json};

use super::ApiError;
use crate::item_ref::{PayloadMapMut, PayloadMapRef, PayloadRef};

/// 用户选择方案 A：草稿中行内 `@` 工作区文件/目录提及上限，与后端行内提取上限保持一致。
pub(crate) const MAX_FILE_MENTIONS: usize = 32;

/// 用户要求（2026-12-10）：排队消息取回为普通草稿时记录原队列位置锚点（后续消息 ID 列表），上限与单会话队列容量 100 对齐。
pub(crate) const MAX_QUEUE_INSERT_BEFORE_IDS: usize = 100;

/// 按 `payload["queueInsertBeforeIds"]` 计算重新入队的插入位置：
/// 依次匹配第一个仍在当前队列中且允许插在其前面的非在途消息，命中则插到其前方，否则回退队尾。
/// 仅影响排队顺序，不改变消息校验、执行或直发语义。
/// 构造空队列只读快照（Antigravity 与 Claude 子智能体 `queue()` 共用）。
pub(crate) fn empty_queue_snapshot(thread_id: &str, epoch: &str) -> Value {
    json!({
        "ok": true,
        "threadId": thread_id,
        "queueEpoch": epoch,
        "queueRevision": 0,
        "queuedMessages": [],
        "queuedEdits": [],
        "queuePaused": false,
    })
}

pub(crate) fn insert_index_for_anchors<T>(
    items: &[T],
    payload: &Value,
    is_eligible: impl Fn(&T) -> bool,
    item_id: impl Fn(&T) -> &str,
) -> usize {
    let Some(anchors) = payload
        .get("queueInsertBeforeIds")
        .and_then(Value::as_array)
    else {
        return items.len();
    };
    for anchor in anchors.iter().take(MAX_QUEUE_INSERT_BEFORE_IDS) {
        let Some(anchor_id) = anchor.as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(pos) = items
            .iter()
            .position(|item| is_eligible(item) && item_id(item) == anchor_id)
        {
            return pos;
        }
    }
    items.len()
}

/// 当直发引导保护项降级翻转为可见排队项时，若携带 `queueInsertBeforeIds`，将其从队尾移回对应锚点位置。
pub(crate) fn reposition_for_anchors<T>(
    items: &mut Vec<T>,
    target_id: &str,
    is_eligible: impl Fn(&T) -> bool,
    item_id: impl Fn(&T) -> &str,
    item_payload: impl Fn(&T) -> &Value,
) {
    let Some(current_pos) = items.iter().position(|item| item_id(item) == target_id) else {
        return;
    };
    let has_anchors = item_payload(&items[current_pos])
        .get("queueInsertBeforeIds")
        .and_then(Value::as_array)
        .is_some_and(|list| !list.is_empty());
    if !has_anchors {
        return;
    }
    let item = items.remove(current_pos);
    let insert_idx = insert_index_for_anchors(items, item_payload(&item), is_eligible, item_id);
    items.insert(insert_idx, item);
}

pub(crate) fn prompt(payload: &Value) -> &Value {
    payload.get("inputPrompt").unwrap_or(&payload["prompt"])
}

/// 供会话默认标题（侧边 15 字 / Claude 30 字 / AGY 36 字）使用的纯净源文本：
/// 含引用时优先取纯提问（空正文仅引用时取首条引用脱壳摘要），避免首行 `> [AI]` 污染标题。
pub(crate) fn title_prompt(payload: &Value) -> &Value {
    PayloadRef::new(payload)
        .quote_title_source_value()
        .unwrap_or_else(|| prompt(payload))
}

/// 供 AI 自动命名使用的源文本：纯提问置于最前避免被截断，末尾附极简引用出处摘要。
pub(crate) fn naming_prompt(payload: &Value) -> &Value {
    PayloadRef::new(payload)
        .quote_naming_source_value()
        .unwrap_or_else(|| title_prompt(payload))
}

pub(crate) fn file_source(file: &Value) -> String {
    elves_core::sha256_hex(&serde_json::to_string(file).unwrap_or_default())
}

pub(crate) fn image_source(image: &Value) -> String {
    if let Some(path) = image["localPath"].as_str() {
        return path.to_owned();
    }
    inline_image_source(image)
}

pub(crate) fn inline_image_source(image: &Value) -> String {
    use sha2::{Digest, Sha256};
    image["dataUrl"]
        .as_str()
        .and_then(|s| super::decode_data_image(s, super::MAX_INPUT_IMAGE_BYTES).ok())
        .map(|i| format!("inline:{:x}", Sha256::digest(&i.bytes)))
        .unwrap_or_default()
}

pub(crate) fn files(payload: &Value) -> Vec<Value> {
    payload["files"].as_array().into_iter().flatten().map(|file| {
        json!({"kind":file["kind"],"name":file["name"],"size":file["size"],"path":file["path"],"staged":file["staged"],
            "source":file_source(file)})
    }).collect()
}

pub(crate) fn fingerprint(action: &str, payload: &Value) -> String {
    // 在附件落盘/路径映射前计算，浏览器只读核对使用相同原始输入；未知回执不能重发。
    let images: Vec<_> = payload["images"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| json!([i["name"], i["mime"], i["dataUrl"], i["size"]]))
        .collect();
    let mut parts = vec![
        json!(action),
        if action == "editQueued" {
            json!(payload["prompt"].as_str().map(str::trim))
        } else {
            Value::Null
        },
        payload["retainedImageSources"].clone(),
        json!(images),
    ];
    let has_staged_or_local_images = payload["images"].as_array().is_some_and(|list| {
        list.iter()
            .any(|image| image.get("staged").is_some() || image.get("localPath").is_some())
    });
    if has_staged_or_local_images
        || [
            "skills",
            "files",
            "retainedFileSources",
            "composerDraft",
            "quotes",
        ]
        .iter()
        .any(|key| payload.get(key).is_some())
    {
        parts.push(json!({
            "skills": payload["skills"],
            "files": payload["files"],
            "retainedFileSources": payload["retainedFileSources"],
            "composerDraft": payload["composerDraft"],
            "quotes": payload["quotes"],
            "stagedImages": payload["images"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|image| {
                    if image.get("staged").is_some() {
                        image["staged"].clone()
                    } else {
                        image["localPath"].clone()
                    }
                })
                .collect::<Vec<_>>()
        }));
    }
    elves_core::sha256_hex(&serde_json::to_string(&parts).unwrap_or_default())
}

pub(crate) fn operation_fingerprint(action: &str, payload: &Value) -> String {
    PayloadRef::new(payload)
        .queue_edit_fingerprint()
        .map(str::to_owned)
        .unwrap_or_else(|| fingerprint(action, payload))
}

const MAX_DRAFT_ORDER: u64 = 100_000;

fn has_valid_optional_order(obj: &serde_json::Map<String, Value>) -> bool {
    PayloadMapRef::new(obj)
        .order_value()
        .is_none_or(|value| value.as_u64().is_some_and(|n| n <= MAX_DRAFT_ORDER))
}

pub(crate) fn validate_draft(payload: &Value) -> Result<(), ApiError> {
    if let Some(skills) = payload.get("skills") {
        let Some(skills) = skills.as_array().filter(|skills| skills.len() <= 16) else {
            return Err(ApiError::new(400, "Skill 选择无效，最多选择 16 项"));
        };
        for skill in skills {
            if skill["name"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.len() > 256)
                || skill["path"]
                    .as_str()
                    .is_none_or(|s| s.is_empty() || s.len() > 4096)
            {
                return Err(ApiError::new(400, "Skill 选择无效"));
            }
        }
    }
    if let Some(quotes) = payload.get("quotes") {
        crate::quote_refs::validate_draft_quotes(quotes)?;
    }
    if let Some(draft) = payload.get("composerDraft") {
        if draft.as_object().is_none_or(|o| {
            o.keys().any(|k| {
                !["text", "skills", "quotes", "fileMentions", "inlineQuotes"].contains(&k.as_str())
            })
        }) || draft["text"].as_str().is_none_or(|s| s.len() > 128 * 1024)
            || draft["skills"].as_array().is_none_or(|skills| {
                skills.len() > 16
                    || skills.iter().any(|s| {
                        s.as_object()
                            .is_none_or(|obj| !has_valid_optional_order(obj))
                            || PayloadRef::new(s).offset().is_none_or(|n| n > 128 * 1024)
                            || s["name"]
                                .as_str()
                                .is_none_or(|s| s.is_empty() || s.len() > 256)
                            || s["path"]
                                .as_str()
                                .is_none_or(|s| s.is_empty() || s.len() > 4096)
                    })
            })
        {
            return Err(ApiError::new(400, "输入草稿格式无效"));
        }
        // 用户选择方案 A + 对齐 Codex App 跨项目单草稿：草稿允许携带可选 fileMentions（行内 @ 工作区文件/目录提及元数据），
        // 严格白名单校验 4 个必需字段及可选 `projectId` / `_order` 与工作区相对路径安全边界，不合法统一返回 400。
        if let Some(file_mentions) = draft.get("fileMentions") {
            let Some(mentions) = file_mentions
                .as_array()
                .filter(|items| items.len() <= MAX_FILE_MENTIONS)
            else {
                return Err(ApiError::new(400, "输入草稿格式无效"));
            };
            for item in mentions {
                let Some(obj) = item.as_object() else {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                };
                if !PayloadMapRef::new(obj).has_only_allowed_draft_file_mention_keys() {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                }
                let path_ok = obj
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .is_some_and(|p| {
                        crate::quote_refs::validate_workspace_relative_path(p).is_ok()
                    });
                let name_ok = obj.get("name").and_then(Value::as_str).is_some_and(|n| {
                    !n.is_empty()
                        && n.chars().count() <= 256
                        && !n
                            .chars()
                            .any(|c| c.is_control() || c == '\u{7f}' || c == '\u{200b}')
                });
                let is_dir_ok = obj.get("isDir").is_some_and(Value::is_boolean);
                let project_id_ok = match obj.get("projectId") {
                    None => true,
                    Some(v) => v.as_str().is_some_and(|pid| {
                        !pid.is_empty()
                            && pid.len() <= 160
                            && !pid.chars().any(|c| c.is_control() || c == '\u{7f}')
                    }),
                };
                let offset_ok = PayloadMapRef::new(obj)
                    .offset()
                    .is_some_and(|n| n <= 128 * 1024);
                let order_ok = has_valid_optional_order(obj);
                // 携带 projectId 的跨项目提及必须附带前端序列化产出的精确 promptRange，杜绝无定位信息静默落为当前工作区相对路径。
                let range_ok = match obj.get("promptRange") {
                    None => obj.get("projectId").is_none(),
                    Some(v) => v.as_array().is_some_and(|pair| {
                        pair.len() == 2
                            && match (pair[0].as_u64(), pair[1].as_u64()) {
                                (Some(s), Some(e)) => s < e && e <= 128 * 1024,
                                _ => false,
                            }
                    }),
                };
                if !(path_ok
                    && name_ok
                    && is_dir_ok
                    && project_id_ok
                    && offset_ok
                    && order_ok
                    && range_ok)
                {
                    return Err(ApiError::new(400, "输入草稿格式无效"));
                }
            }
        }
        if let Some(quotes) = draft.get("quotes") {
            crate::quote_refs::validate_draft_quotes(quotes)?;
            if quotes.as_array().is_some_and(|l| !l.is_empty())
                && !crate::quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(
                    400,
                    "携带引用的请求必须同时提供顶层 quotes 字段",
                ));
            }
        }
        // 用户要求（2026-12-09）：短内容引用可内联在编辑信息中，草稿同步保存带偏移与顺序的 inlineQuotes 供排队/定时无损恢复。
        if let Some(inline_quotes) = draft.get("inlineQuotes") {
            crate::quote_refs::validate_draft_inline_quotes(inline_quotes)?;
            if inline_quotes.as_array().is_some_and(|l| !l.is_empty())
                && !crate::quote_refs::has_quotes(payload)
            {
                return Err(ApiError::new(
                    400,
                    "携带引用的请求必须同时提供顶层 quotes 字段",
                ));
            }
        }
    }
    if let Some(sources) = payload.get("retainedFileSources") {
        if sources.as_array().is_none_or(|values| {
            values.len() > 16
                || values.iter().any(|s| {
                    s.as_str()
                        .is_none_or(|s| !elves_core::is_hex_len(s, 64, false))
                })
                || values
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    != values.len()
        }) {
            return Err(ApiError::new(400, "保留文件的来源无效"));
        }
    }
    Ok(())
}

pub(crate) fn edit_content(
    original: &Value,
    edit: &Value,
    native_paths: bool,
) -> anyhow::Result<Value> {
    validate_draft(edit)?;
    let mut updated = original.clone();
    if !updated.is_object() {
        return Err(ApiError::new(400, "排队消息载荷必须是对象").into());
    }
    updated["prompt"] = prompt(edit).clone();
    if let Some(obj) = updated.as_object_mut() {
        obj.remove("inputPrompt");
    }
    // 用户要求明确增删 Skill/文件/引用；新协议的空数组表示清空，旧客户端省略字段仍保留原内容。
    if let Some(skills) = edit.get("skills") {
        updated["skills"] = skills.clone();
    }
    if let Some(quotes) = edit.get("quotes") {
        if quotes.as_array().is_some_and(|list| !list.is_empty()) {
            updated["quotes"] = quotes.clone();
        } else {
            if crate::quote_refs::has_composer_draft_quotes(edit) {
                return Err(ApiError::new(
                    400,
                    "编辑排队消息时顶层 quotes 与 composerDraft.quotes 不一致",
                )
                .into());
            }
            if let Some(obj) = updated.as_object_mut() {
                obj.remove("quotes");
            }
        }
    } else {
        // 严禁省略顶层 quotes 仅通过 composerDraft.quotes 写入引用（避免绕过顶层组装、/goal 目标模式拒绝与 128 KiB 校验）。
        if crate::quote_refs::has_composer_draft_quotes(edit) {
            return Err(
                ApiError::new(400, "编辑含引用的排队消息时必须同时提供顶层 quotes 字段").into(),
            );
        }
        // 无论是否携带旧版 composerDraft（如 OPT-011 前支持 queuedDraftEditing 但不知 quotes 的旧客户端），
        // 省略顶层 quotes 时绝不允许静默清空或撕裂原排队消息的引用与原生 mention，一律返回 409。
        if crate::quote_refs::has_quotes(original) {
            return Err(
                ApiError::new(409, "该排队消息包含引用内容，请更新客户端或撤回后重新编辑").into(),
            );
        }
        if edit.get("composerDraft").is_some()
            && let Some(obj) = updated.as_object_mut()
        {
            obj.remove("quotes");
        }
    }
    let updated_obj = updated
        .as_object_mut()
        .ok_or_else(|| ApiError::new(400, "排队消息载荷必须是对象"))?;
    let mut updated_payload = PayloadMapMut::new(updated_obj);
    updated_payload.clear_agy_external_media_blocks();
    updated_payload.sync_quote_source_metadata_from(PayloadRef::new(edit));
    updated_obj.remove("composerDraft");
    if let Some(draft) = edit.get("composerDraft") {
        updated_obj.insert("composerDraft".into(), draft.clone());
    }
    let originals: Vec<_> = original["files"].as_array().into_iter().flatten().collect();
    let retained = edit["retainedFileSources"].as_array();
    if let Some(sources) = retained {
        if sources
            .iter()
            .any(|source| !originals.iter().any(|f| *source == json!(file_source(f))))
        {
            return Err(ApiError::new(409, "保留文件的来源已变化，请重新核对队列").into());
        }
    }
    let mut files: Vec<_> = originals
        .into_iter()
        .filter(|file| retained.is_none_or(|sources| sources.contains(&json!(file_source(file)))))
        .cloned()
        .collect();
    files.extend(edit["files"].as_array().into_iter().flatten().cloned());
    if files.len() > 16 {
        return Err(ApiError::new(400, "每条消息最多包含 16 个文件或文件夹附件").into());
    }
    // 取回的附件与新增附件合并后仍受普通输入上限约束；本机流式附件不计入内联字节上限。
    if files
        .iter()
        .map(|f| f["entries"].as_u64().unwrap_or(1))
        .sum::<u64>()
        > 512
        || files
            .iter()
            .filter(|f| f["staged"].is_null())
            .map(|f| f["size"].as_u64().unwrap_or(0))
            .fold(0_u64, u64::saturating_add)
            > 12 * 1024 * 1024
    {
        return Err(ApiError::new(400, "保留和新增附件合计超过单条消息的附件上限").into());
    }
    if original.get("files").is_some() || edit.get("files").is_some() || retained.is_some() {
        updated["files"] = json!(files);
        if native_paths {
            let paths = files
                .iter()
                .filter_map(|file| file["path"].as_str().map(str::to_owned))
                .collect();
            super::input_files::append_paths(&mut updated, paths);
        }
    }
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_draft_accepts_and_rejects_file_mentions_boundaries() {
        // 缺省 fileMentions 与空数组均放行
        assert!(
            validate_draft(&json!({
                "composerDraft": { "text": "hello", "skills": [] }
            }))
            .is_ok()
        );
        assert!(
            validate_draft(&json!({
                "composerDraft": { "text": "hello", "skills": [], "fileMentions": [] }
            }))
            .is_ok()
        );

        // 合法 fileMentions（文件与目录，含边界 _offset = 128*1024 与 32 项上限）
        let max_items: Vec<Value> = (0..MAX_FILE_MENTIONS)
            .map(|i| {
                json!({
                    "path": format!("src/f{i}.rs"),
                    "name": format!("f{i}.rs"),
                    "isDir": i % 2 == 0,
                    "_offset": if i == 0 { 128 * 1024 } else { i as u64 }
                })
            })
            .collect();
        assert!(
            validate_draft(&json!({
                "composerDraft": {
                    "text": "@src/f0.rs",
                    "skills": [],
                    "fileMentions": max_items
                }
            }))
            .is_ok()
        );

        // 可选 `_order` 放行合法非负整数（0..=100_000）且向后兼容无 `_order` 旧草稿
        assert!(validate_draft(&json!({
            "composerDraft": {
                "text": "@src/f0.rs $my-skill",
                "skills": [{"name": "my-skill", "path": "skills/my-skill/SKILL.md", "_offset": 11, "_order": 1}],
                "fileMentions": [
                    {"path": "src/f0.rs", "name": "f0.rs", "isDir": false, "_offset": 0, "_order": 0},
                    {"path": "src", "name": "src", "isDir": true, "_offset": 0, "_order": MAX_DRAFT_ORDER}
                ]
            }
        }))
        .is_ok());

        // 各类非法边界统一返回 400 "输入草稿格式无效"
        let over_limit: Vec<Value> = (0..=MAX_FILE_MENTIONS)
            .map(|i| json!({"path": format!("src/f{i}.rs"), "name": format!("f{i}.rs"), "isDir": false, "_offset": 0}))
            .collect();
        let long_name = "a".repeat(257);
        let invalid_cases = [
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": "not-array"}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": over_limit}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "../secret", "name": "secret", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": ".git/config", "name": "config", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "/etc/passwd", "name": "passwd", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "", "name": "a", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": long_name, "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a\nb.rs", "isDir": false, "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": "false", "_offset": 0}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 128 * 1024 + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": MAX_DRAFT_ORDER + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": "0"}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": 1.5}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "_order": null}]}}),
            json!({"composerDraft": {"text": "x", "skills": [{"name": "s", "path": "skills/s/SKILL.md", "_offset": 0, "_order": -1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [{"name": "s", "path": "skills/s/SKILL.md", "_offset": 0, "_order": MAX_DRAFT_ORDER + 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "isDir": false, "_offset": 0, "extra": 1}]}}),
            json!({"composerDraft": {"text": "x", "skills": [], "fileMentions": [{"path": "src/a.rs", "name": "a.rs", "_offset": 0}]}}),
        ];
        for bad in invalid_cases {
            let err = validate_draft(&bad).expect_err(&format!("应拒绝非法草稿: {bad}"));
            assert_eq!(err.status_code(), 400);
            assert_eq!(err.message, "输入草稿格式无效");
        }
    }
}

#[cfg(test)]
pub(crate) async fn assert_remove_queued_return_draft_preflight<F, Fut>(
    thread_id: &str,
    compact_id: &str,
    mut run_remove: F,
) where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Value>>,
{
    // 1) 空 messageId 返 400
    let empty_id_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "",
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    assert_eq!(
        empty_id_err
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        400
    );

    // 2) 不存在与 direct 隐藏项统一返 409 "队列消息已变化"
    for target in ["no-such", "rd-direct"] {
        let missing_err = run_remove(json!({
            "threadId": thread_id,
            "messageId": target,
            "returnDraft": true,
        }))
        .await
        .unwrap_err();
        let api_err = missing_err.downcast_ref::<ApiError>().unwrap();
        assert_eq!(api_err.status_code(), 409);
        assert_eq!(api_err.message, "队列消息已变化");
    }

    // 3) sending 状态返 409 "消息正在编辑、发送或等待核对"
    let busy_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-sending",
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    let busy_api = busy_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(busy_api.status_code(), 409);
    assert_eq!(busy_api.message, "消息正在编辑、发送或等待核对");

    // 4) 压缩项返 400 "排队压缩不能编辑，只能删除或调整顺序"
    let compact_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": compact_id,
        "returnDraft": true,
    }))
    .await
    .unwrap_err();
    let compact_api = compact_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(compact_api.status_code(), 400);
    assert_eq!(compact_api.message, "排队压缩不能编辑，只能删除或调整顺序");

    // 5) expectedCreatedAt / expectedClientUserMessageId 冲突返 409
    let conflict_err = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-empty",
        "returnDraft": true,
        "expectedCreatedAt": 999,
    }))
    .await
    .unwrap_err();
    let conflict_api = conflict_err.downcast_ref::<ApiError>().unwrap();
    assert_eq!(conflict_api.status_code(), 409);
    assert_eq!(conflict_api.message, "队列消息的内容或身份已变化");

    // 6) 旧空串状态 state=="" 放行并原子返回 draft 与后续可见锚点 queueInsertBeforeIds
    let returned = run_remove(json!({
        "threadId": thread_id,
        "messageId": "rd-empty",
        "returnDraft": true,
        "expectedClientUserMessageId": "rd-empty",
        "expectedCreatedAt": 100,
    }))
    .await
    .unwrap();
    assert_eq!(returned["messageId"], "rd-empty");
    assert_eq!(returned["draft"]["prompt"], "旧空状态草稿");
    let before_ids = returned["queueInsertBeforeIds"].as_array().unwrap();
    assert!(before_ids.iter().any(|id| id == "rd-tail"));
}
