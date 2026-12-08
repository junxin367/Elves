//! 排队编辑与普通发送共用的输入内容；恢复用元数据不参与原生执行。
use serde_json::{Value, json};

use super::ApiError;

pub(crate) fn prompt(payload: &Value) -> &Value {
    payload.get("inputPrompt").unwrap_or(&payload["prompt"])
}

/// 供会话默认标题（侧边 15 字 / Claude 30 字 / AGY 36 字）使用的纯净源文本：
/// 含引用时优先取纯提问（空正文仅引用时取首条引用脱壳摘要），避免首行 `> [AI]` 污染标题。
pub(crate) fn title_prompt(payload: &Value) -> &Value {
    payload
        .get("_quoteTitleSource")
        .unwrap_or_else(|| prompt(payload))
}

/// 供 AI 自动命名使用的源文本：纯提问置于最前避免被截断，末尾附极简引用出处摘要。
pub(crate) fn naming_prompt(payload: &Value) -> &Value {
    payload
        .get("_quoteNamingSource")
        .unwrap_or_else(|| title_prompt(payload))
}

pub(crate) fn file_source(file: &Value) -> String {
    super::hash(&serde_json::to_string(file).unwrap_or_default())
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
        || ["skills", "files", "retainedFileSources", "composerDraft", "quotes"]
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
    super::hash(&serde_json::to_string(&parts).unwrap_or_default())
}

pub(crate) fn operation_fingerprint(action: &str, payload: &Value) -> String {
    payload["_queueEditFingerprint"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| fingerprint(action, payload))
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
        if draft
            .as_object()
            .is_none_or(|o| {
                o.keys()
                    .any(|k| !["text", "skills", "quotes"].contains(&k.as_str()))
            })
            || draft["text"].as_str().is_none_or(|s| s.len() > 128 * 1024)
            || draft["skills"].as_array().is_none_or(|skills| {
                skills.len() > 16
                    || skills.iter().any(|s| {
                        s["_offset"].as_u64().is_none_or(|n| n > 128 * 1024)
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
    }
    if let Some(sources) = payload.get("retainedFileSources") {
        if sources.as_array().is_none_or(|values| {
            values.len() > 16
                || values.iter().any(|s| {
                    s.as_str()
                        .is_none_or(|s| s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit()))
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
    updated["prompt"] = prompt(edit).clone();
    updated.as_object_mut().unwrap().remove("inputPrompt");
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
            updated.as_object_mut().unwrap().remove("quotes");
        }
    } else {
        // 严禁省略顶层 quotes 仅通过 composerDraft.quotes 写入引用（避免绕过顶层组装、/goal 目标模式拒绝与 128 KiB 校验）。
        if crate::quote_refs::has_composer_draft_quotes(edit) {
            return Err(ApiError::new(
                400,
                "编辑含引用的排队消息时必须同时提供顶层 quotes 字段",
            )
            .into());
        }
        // 无论是否携带旧版 composerDraft（如 OPT-011 前支持 queuedDraftEditing 但不知 quotes 的旧客户端），
        // 省略顶层 quotes 时绝不允许静默清空或撕裂原排队消息的引用与原生 mention，一律返回 409。
        if crate::quote_refs::has_quotes(original) {
            return Err(ApiError::new(
                409,
                "该排队消息包含引用内容，请更新客户端或撤回后重新编辑",
            )
            .into());
        }
        if edit.get("composerDraft").is_some() {
            updated.as_object_mut().unwrap().remove("quotes");
        }
    }
    let updated_obj = updated.as_object_mut().unwrap();
    for internal_key in ["_workspaceMentions", "_quoteTitleSource", "_quoteNamingSource"] {
        updated_obj.remove(internal_key);
        if let Some(value) = edit.get(internal_key) {
            updated_obj.insert(internal_key.into(), value.clone());
        }
    }
    updated.as_object_mut().unwrap().remove("composerDraft");
    if let Some(draft) = edit.get("composerDraft") {
        updated["composerDraft"] = draft.clone();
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
