//! 官方 ACP 表单问答：按 requestedSchema 保留字段身份及类型，不经普通 session/prompt 回答。
use std::collections::HashSet;

use serde_json::{Value, json};

use crate::ApiError;

// 限制一次需要展示的表单规模，不截断问题或选项；超限向原生明确报错。
const MAX_FIELDS: usize = 32;
const MAX_OPTIONS: usize = 128;
const MAX_TEXT: usize = 16 * 1024;
const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Clone)]
struct Field {
    id: String,
    schema: Value,
    required: bool,
    kind: String,
    options: Vec<(String, String)>,
}

#[derive(Clone)]
pub(super) struct Form {
    pub request: Value,
    fields: Vec<Field>,
}

fn invalid(message: &str) -> ApiError {
    ApiError::new(400, format!("Antigravity 问题表单：{message}"))
}

fn text(value: &Value) -> Result<&str, ApiError> {
    value
        .as_str()
        .filter(|value| value.len() <= MAX_TEXT)
        .ok_or_else(|| invalid("文字字段无效或过长"))
}

fn options(schema: &Value) -> Result<Vec<(String, String)>, ApiError> {
    let mut result = Vec::new();
    if ["enum", "oneOf", "anyOf"]
        .iter()
        .filter(|key| schema.get(**key).is_some())
        .count()
        > 1
        || schema.get("enumNames").is_some() && schema.get("enum").is_none()
    {
        return Err(invalid("选项约束不明确"));
    }
    if let Some(values) = schema.get("enum") {
        let values = values.as_array().ok_or_else(|| invalid("选项格式无效"))?;
        let labels = schema
            .get("enumNames")
            .map(|value| {
                value
                    .as_array()
                    .filter(|labels| labels.len() == values.len())
                    .ok_or_else(|| invalid("选项名称与值不一致"))
            })
            .transpose()?;
        for (index, value) in values.iter().enumerate() {
            let value = text(value)?.to_owned();
            let label = labels
                .map(|labels| text(&labels[index]))
                .transpose()?
                .unwrap_or(&value)
                .to_owned();
            result.push((value, label));
        }
    } else if let Some(values) = schema.get("oneOf").or_else(|| schema.get("anyOf")) {
        for value in values.as_array().ok_or_else(|| invalid("选项格式无效"))? {
            if !value.is_object()
                || value
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|key| !["const", "title", "description", "type"].contains(&key.as_str()))
                || value.get("type").is_some_and(|kind| kind != "string")
            {
                return Err(invalid("选项含暂不支持的约束"));
            }
            let key = text(&value["const"])?;
            let label = value.get("title").map(text).transpose()?.unwrap_or(key);
            result.push((key.into(), label.into()));
        }
    }
    if result.len() > MAX_OPTIONS
        || result
            .iter()
            .map(|(value, _)| value)
            .collect::<HashSet<_>>()
            .len()
            != result.len()
        || result.is_empty()
            && ["enum", "oneOf", "anyOf"]
                .iter()
                .any(|key| schema.get(key).is_some())
    {
        return Err(invalid("选项为空、重复或超过显示上限"));
    }
    Ok(result)
}

fn bounded(schema: &Value, key: &str, count: u64, minimum: bool) -> bool {
    schema.get(key).is_none_or(|value| {
        value.as_u64().is_some_and(|limit| {
            if minimum {
                count >= limit
            } else {
                count <= limit
            }
        })
    })
}

impl Field {
    fn parse(id: &str, schema: &Value, required: bool) -> Result<Self, ApiError> {
        if id.is_empty() || id.len() > 256 || !schema.is_object() {
            return Err(invalid("字段身份无效"));
        }
        // ACP 表单仅接受扁平的标量和枚举；不接受未实现的约束后再假装已完成校验。
        let allowed = [
            "type",
            "title",
            "description",
            "default",
            "enum",
            "enumNames",
            "oneOf",
            "anyOf",
            "minLength",
            "maxLength",
            "format",
            "minimum",
            "maximum",
            "items",
            "minItems",
            "maxItems",
            "uniqueItems",
        ];
        if schema
            .as_object()
            .unwrap()
            .keys()
            .any(|key| !allowed.contains(&key.as_str()))
        {
            return Err(invalid("字段含暂不支持的约束"));
        }
        for key in ["title", "description"] {
            if let Some(value) = schema.get(key) {
                text(value)?;
            }
        }
        for key in ["minLength", "maxLength", "minItems", "maxItems"] {
            if schema
                .get(key)
                .is_some_and(|value| value.as_u64().is_none())
            {
                return Err(invalid("长度或数量约束无效"));
            }
        }
        for key in ["minimum", "maximum"] {
            if schema
                .get(key)
                .is_some_and(|value| value.as_f64().is_none_or(|value| !value.is_finite()))
            {
                return Err(invalid("数字范围无效"));
            }
        }
        for (minimum, maximum) in [
            ("minLength", "maxLength"),
            ("minItems", "maxItems"),
            ("minimum", "maximum"),
        ] {
            if let (Some(minimum), Some(maximum)) =
                (schema[minimum].as_f64(), schema[maximum].as_f64())
                && minimum > maximum
            {
                return Err(invalid("字段范围上下限矛盾"));
            }
        }
        if schema.get("format").is_some_and(|value| {
            !matches!(value.as_str(), Some("email" | "uri" | "date" | "date-time"))
        }) {
            return Err(invalid("暂不支持此文字格式"));
        }
        let (kind, choices) = match schema["type"].as_str() {
            Some("string") => {
                let choices = options(schema)?;
                (
                    if choices.is_empty() {
                        "string"
                    } else {
                        "singleSelect"
                    },
                    choices,
                )
            }
            Some("array") => {
                let items = &schema["items"];
                if !items.is_object()
                    || items.as_object().unwrap().keys().any(|key| {
                        !["type", "enum", "enumNames", "oneOf", "anyOf"].contains(&key.as_str())
                    })
                    || items.get("type").is_some_and(|value| value != "string")
                {
                    return Err(invalid("多选字段必须为字符串选项"));
                }
                let choices = options(items)?;
                if choices.is_empty() {
                    return Err(invalid("多选字段缺少选项"));
                }
                ("multiSelect", choices)
            }
            Some(kind @ ("boolean" | "integer" | "number")) => {
                if ["enum", "oneOf", "anyOf"]
                    .iter()
                    .any(|key| schema.get(key).is_some())
                {
                    return Err(invalid("仅支持字符串枚举"));
                }
                (
                    kind,
                    if kind == "boolean" {
                        vec![("true".into(), "是".into()), ("false".into(), "否".into())]
                    } else {
                        Vec::new()
                    },
                )
            }
            _ => return Err(invalid("暂不支持嵌套或此类型的字段")),
        };
        Ok(Self {
            id: id.into(),
            schema: schema.clone(),
            required,
            kind: kind.into(),
            options: choices,
        })
    }

    fn accepts(&self, value: &Value) -> bool {
        match self.kind.as_str() {
            "string" | "singleSelect" => {
                let Some(value) = value.as_str().filter(|value| value.len() <= MAX_TEXT) else {
                    return false;
                };
                if !self.options.is_empty()
                    && !self.options.iter().any(|(option, _)| option == value)
                {
                    return false;
                }
                if !bounded(
                    &self.schema,
                    "minLength",
                    value.chars().count() as u64,
                    true,
                ) || !bounded(
                    &self.schema,
                    "maxLength",
                    value.chars().count() as u64,
                    false,
                ) {
                    return false;
                }
                match self.schema["format"].as_str() {
                    Some("email") => value.split_once('@').is_some_and(|(name, domain)| {
                        !name.is_empty()
                            && !domain.is_empty()
                            && !domain.contains('@')
                            && !value.chars().any(char::is_whitespace)
                    }),
                    Some("uri") => reqwest::Url::parse(value).is_ok(),
                    Some("date") => chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok(),
                    Some("date-time") => chrono::DateTime::parse_from_rfc3339(value).is_ok(),
                    _ => true,
                }
            }
            "multiSelect" => {
                let Some(values) = value
                    .as_array()
                    .filter(|values| values.len() <= MAX_OPTIONS)
                else {
                    return false;
                };
                let strings: Option<Vec<_>> = values.iter().map(Value::as_str).collect();
                let Some(strings) = strings else { return false };
                strings.iter().collect::<HashSet<_>>().len() == strings.len()
                    && strings
                        .iter()
                        .all(|value| self.options.iter().any(|(option, _)| option == value))
                    && bounded(&self.schema, "minItems", strings.len() as u64, true)
                    && bounded(&self.schema, "maxItems", strings.len() as u64, false)
            }
            "boolean" => value.is_boolean(),
            "integer" | "number" => value.as_f64().is_some_and(|number| {
                number.is_finite()
                    && (self.kind != "integer"
                        || number.fract() == 0.0 && number.abs() <= SAFE_INTEGER)
                    && self.schema["minimum"]
                        .as_f64()
                        .is_none_or(|minimum| number >= minimum)
                    && self.schema["maximum"]
                        .as_f64()
                        .is_none_or(|maximum| number <= maximum)
            }),
            _ => false,
        }
    }

    fn view(&self) -> Value {
        let mut field = json!({
            "id":self.id,"question":self.schema["title"].as_str().unwrap_or(&self.id),
            "description":self.schema["description"],"kind":self.kind,"required":self.required,
            "optionsOnly":!self.options.is_empty(),"multiSelect":self.kind == "multiSelect",
            "options":self.options.iter().map(|(value,label)| json!({"value":value,"label":label})).collect::<Vec<_>>(),
            "minimum":self.schema["minimum"],"maximum":self.schema["maximum"],
            "minLength":self.schema["minLength"],"maxLength":self.schema["maxLength"],
            "minItems":self.schema["minItems"],"maxItems":self.schema["maxItems"]
        });
        if let Some(default) = self
            .schema
            .get("default")
            .filter(|value| self.accepts(value))
        {
            field["default"] = default.clone();
        }
        field
    }
}

impl Form {
    pub fn parse(
        thread_id: &str,
        request_id: &str,
        native_id: &str,
        params: &Value,
    ) -> Result<Self, ApiError> {
        if params["mode"] != "form" || params["sessionId"] != native_id {
            return Err(invalid("仅支持所属原生会话的 form 请求"));
        }
        let message = text(&params["message"])?;
        let schema = &params["requestedSchema"];
        let properties = schema["properties"]
            .as_object()
            .filter(|properties| !properties.is_empty() && properties.len() <= MAX_FIELDS)
            .ok_or_else(|| invalid("缺少字段或超过显示上限"))?;
        if schema["type"] != "object" {
            return Err(invalid("表单必须为对象"));
        }
        if schema
            .get("additionalProperties")
            .is_some_and(|value| !value.is_boolean())
        {
            return Err(invalid("表单附加字段约束无效"));
        }
        if schema.as_object().unwrap().keys().any(|key| {
            ![
                "type",
                "properties",
                "required",
                "additionalProperties",
                "title",
                "description",
                "$schema",
            ]
            .contains(&key.as_str())
        }) {
            return Err(invalid("表单含暂不支持的约束"));
        }
        let required = match schema.get("required") {
            None => Vec::new(),
            Some(value) => value
                .as_array()
                .and_then(|values| values.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
                .ok_or_else(|| invalid("必填字段清单无效"))?,
        };
        if required.iter().any(|id| !properties.contains_key(*id))
            || required.iter().collect::<HashSet<_>>().len() != required.len()
        {
            return Err(invalid("必填字段身份无效"));
        }
        let fields = properties
            .iter()
            .map(|(id, schema)| Field::parse(id, schema, required.contains(&id.as_str())))
            .collect::<Result<Vec<_>, _>>()?;
        let request = json!({
            "id":request_id,"method":"item/tool/requestUserInput",
            "params":{"threadId":thread_id,"nativeForm":true,"message":message,
                "questions":fields.iter().map(Field::view).collect::<Vec<_>>()}
        });
        Ok(Self { request, fields })
    }

    pub fn reply(&self, payload: &Value) -> Result<Value, ApiError> {
        let response = &payload["response"];
        match response["action"].as_str() {
            Some("decline" | "cancel") => return Ok(json!({"action":response["action"]})),
            Some("accept") => {}
            _ => return Err(invalid("请刷新工作区后通过问题表单提交回答")),
        }
        let content = response["content"]
            .as_object()
            .ok_or_else(|| invalid("回答必须按原字段提交"))?;
        if content
            .keys()
            .any(|id| !self.fields.iter().any(|field| &field.id == id))
        {
            return Err(invalid("回答包含不属于此表单的字段"));
        }
        for field in &self.fields {
            match content.get(&field.id) {
                None if field.required => return Err(invalid("请填写所有必填问题")),
                Some(value) if !field.accepts(value) => {
                    return Err(invalid("回答的类型、选项或范围不符合原问题"));
                }
                _ => {}
            }
        }
        // 用户要求每题独立作答；保留选项原值、数组和布尔/数字类型，不把整句广播给所有问题。
        Ok(json!({"action":"accept","content":content}))
    }

    /// 将已确认提交的原生表单答复投影为结构化用户问答气泡摘要（仅 `accept` 且至少有一题有效回答时返回 `Some`）。
    /// 与选择题 `<id>` 对应的非必填 `<id>_other`（标题为 `Other`）按字段名合并回所属题目（不强依赖紧邻顺序），
    /// 展示人类可读选项标签与自由补充。
    pub fn answers_summary(&self, reply: &Value) -> Option<Vec<Value>> {
        if reply["action"].as_str() != Some("accept") {
            return None;
        }
        let content = reply["content"].as_object()?;
        let mut paired_other_indices: std::collections::HashMap<usize, usize> =
            std::collections::HashMap::new();
        let mut consumed_others: std::collections::HashSet<usize> =
            std::collections::HashSet::new();
        for (idx, field) in self.fields.iter().enumerate() {
            if !matches!(field.kind.as_str(), "singleSelect" | "multiSelect") {
                continue;
            }
            let expected_other_id = format!("{}_other", field.id);
            if let Some(other_idx) = self.fields.iter().position(|candidate| {
                candidate.kind == "string"
                    && !candidate.required
                    && candidate.id == expected_other_id
                    && candidate.schema["title"]
                        .as_str()
                        .unwrap_or(&candidate.id)
                        .trim()
                        .eq_ignore_ascii_case("other")
            }) {
                paired_other_indices.insert(idx, other_idx);
                consumed_others.insert(other_idx);
            }
        }
        let mut results = Vec::new();
        for (index, field) in self.fields.iter().enumerate() {
            if consumed_others.contains(&index) {
                continue;
            }
            let mut parts: Vec<String> = Vec::new();
            if let Some(value) = content.get(&field.id) {
                if let Some(formatted) = field.format_answer_value(value) {
                    parts.push(formatted);
                }
            }
            if let Some(&other_idx) = paired_other_indices.get(&index) {
                let other = &self.fields[other_idx];
                if let Some(text) = content
                    .get(&other.id)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    parts.push(text.to_owned());
                }
            }
            let question = field.schema["title"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&field.id);
            let answer = if parts.is_empty() {
                Value::Null
            } else {
                json!(parts.join(", "))
            };
            results.push(json!({ "question": question, "answer": answer }));
        }
        results
            .iter()
            .any(|entry| !entry["answer"].is_null())
            .then_some(results)
    }
}

impl Field {
    fn label_for(&self, raw: &str) -> String {
        self.options
            .iter()
            .find(|(value, _)| value == raw)
            .map(|(_, label)| label.clone())
            .unwrap_or_else(|| raw.to_owned())
    }

    fn format_answer_value(&self, value: &Value) -> Option<String> {
        match self.kind.as_str() {
            "singleSelect" => value
                .as_str()
                .map(|raw| self.label_for(raw))
                .filter(|text| !text.trim().is_empty()),
            "multiSelect" => {
                let labels: Vec<String> = value
                    .as_array()?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|raw| self.label_for(raw))
                    .filter(|text| !text.trim().is_empty())
                    .collect();
                (!labels.is_empty()).then(|| labels.join(", "))
            }
            "boolean" => value.as_bool().map(|flag| {
                if flag {
                    "是".to_owned()
                } else {
                    "否".to_owned()
                }
            }),
            "integer" | "number" => value.as_f64().map(|number| {
                if self.kind == "integer" && number.fract() == 0.0 {
                    format!("{}", number as i64)
                } else {
                    number.to_string()
                }
            }),
            "string" => value
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned),
            _ => None,
        }
    }
}

/// 将已确认选择的 Antigravity `optionsOnly` 交互式提问投影为用户问答气泡摘要；取消或未命中选项返回 `None`。
pub(super) fn permission_question_answers(
    mapped: &super::projection::MappedPermission,
    reply: &Value,
) -> Option<Vec<Value>> {
    if !mapped.is_user_input || reply["outcome"]["outcome"].as_str() != Some("selected") {
        return None;
    }
    let option_id = reply["outcome"]["optionId"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())?;
    let (_, _, raw_name) = mapped.options.iter().find(|(id, _, _)| id == option_id)?;
    let label = {
        let trimmed = raw_name.trim();
        if trimmed.is_empty() {
            option_id
        } else {
            trimmed
        }
    };
    let question = mapped.elves_request["params"]["questions"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|q| q["question"].as_str())
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .unwrap_or("Antigravity 提问");
    Some(vec![json!({ "question": question, "answer": label })])
}

/// 解析 Antigravity `ask_question` 工具参数与 `A1: ...` / `A2: ...` 输出为结构化用户问答气泡数据。
/// 同时支持实时 ACP `tool_call_update` 与本地转录 `PLANNER_RESPONSE` + `GENERIC` 历史恢复：
/// - `arguments.questions` 兼容 JSON 字符串或数组；被截断无法解析时返回 `None` 不伪造问题；
/// - 仅在题号处于 `1..=questions.len()` 且严格递增未重复时切分新题，避免多行自由回答中的 `A1:`/`A2:` 误截断或覆盖；
/// - 纯 1-based 选项序号（如 `1` 或 `1, 2`）按原始下标映射回选项展示文案，跳过/拒绝/取消归为未回答（`null`）；
/// - 全部跳过或无有效回答时返回 `None`，保留原工具卡片显示。
pub(super) fn parse_ask_question_answers(args: &Value, output_text: &str) -> Option<Vec<Value>> {
    let raw_questions = args.get("questions")?;
    let parsed_questions: Vec<Value> = if let Some(arr) = raw_questions.as_array() {
        arr.clone()
    } else if let Some(raw_str) = raw_questions.as_str() {
        serde_json::from_str::<Vec<Value>>(raw_str).ok()?
    } else {
        return None;
    };
    if parsed_questions.is_empty() {
        return None;
    }

    let question_count = parsed_questions.len();
    let mut answers_by_index: std::collections::BTreeMap<usize, String> =
        std::collections::BTreeMap::new();
    let mut current_index: Option<usize> = None;
    let mut current_lines: Vec<&str> = Vec::new();
    let flush = |idx: &mut Option<usize>,
                 lines: &mut Vec<&str>,
                 out: &mut std::collections::BTreeMap<usize, String>| {
        if let Some(i) = idx.take() {
            out.insert(i, lines.join("\n").trim().to_owned());
            lines.clear();
        }
    };
    for line in output_text.lines() {
        if is_ask_question_metadata_line(line) {
            // 原生工具输出首尾附带的 Created At / Completed At 元数据行不得混入答案正文。
            continue;
        }
        if let Some((num, rest)) = parse_answer_prefix(line)
            && num <= question_count
            && !answers_by_index.contains_key(&num)
            && current_index.is_none_or(|cur| num > cur)
        {
            flush(
                &mut current_index,
                &mut current_lines,
                &mut answers_by_index,
            );
            current_index = Some(num);
            current_lines.push(rest);
        } else if current_index.is_some() {
            current_lines.push(line);
        }
    }
    flush(
        &mut current_index,
        &mut current_lines,
        &mut answers_by_index,
    );
    if answers_by_index.is_empty() {
        return None;
    }

    let mut results = Vec::new();
    for (idx, q) in parsed_questions.iter().enumerate() {
        let Some(question_text) = q["question"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        // 保留原始选项下标，兼容字符串及 { label / title / text } 对象，防止 filter_map 引起后续序号错位。
        let options: Vec<Option<&str>> = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|opt| {
                opt.as_str()
                    .or_else(|| opt["label"].as_str())
                    .or_else(|| opt["title"].as_str())
                    .or_else(|| opt["text"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .collect();
        let raw_answer = answers_by_index
            .get(&(idx + 1))
            .map(String::as_str)
            .map(str::trim)
            .unwrap_or("");
        let resolved = if raw_answer.is_empty() || is_unanswered_marker(raw_answer) {
            Value::Null
        } else {
            let mapped = resolve_option_indices(raw_answer, &options);
            if mapped.trim().is_empty() {
                Value::Null
            } else {
                json!(mapped)
            }
        };
        results.push(json!({ "question": question_text, "answer": resolved }));
    }
    results
        .iter()
        .any(|entry| !entry["answer"].is_null())
        .then_some(results)
}

fn is_ask_question_metadata_line(line: &str) -> bool {
    let trimmed = line.trim();
    if let Some(rest) = trimmed
        .strip_prefix("Created At:")
        .or_else(|| trimmed.strip_prefix("Completed At:"))
    {
        let ts = rest.trim();
        // 仅跳过形如 RFC3339/日期时间前缀的标准时间戳元数据行，避免误伤用户在正文中书写的普通句子。
        return ts.len() >= 10
            && ts.as_bytes()[4] == b'-'
            && ts.as_bytes()[7] == b'-'
            && ts.as_bytes()[..4].iter().all(u8::is_ascii_digit);
    }
    false
}

fn is_unanswered_marker(raw: &str) -> bool {
    raw.eq_ignore_ascii_case("user skipped")
        || raw.eq_ignore_ascii_case("skipped")
        || raw.eq_ignore_ascii_case("user declined")
        || raw.eq_ignore_ascii_case("user cancelled")
        || raw.eq_ignore_ascii_case("user canceled")
}

fn parse_answer_prefix(line: &str) -> Option<(usize, &str)> {
    let rest = line.strip_prefix('A')?;
    let colon = rest.find(':')?;
    let digits = &rest[..colon];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let num = digits.parse::<usize>().ok()?;
    if num == 0 {
        return None;
    }
    Some((num, rest[colon + 1..].trim_start()))
}

fn resolve_option_indices(raw: &str, options: &[Option<&str>]) -> String {
    if options.is_empty() {
        return raw.to_owned();
    }
    let parts: Vec<&str> = raw
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if !parts.is_empty() && parts.iter().all(|p| p.bytes().all(|b| b.is_ascii_digit())) {
        let mut mapped = Vec::with_capacity(parts.len());
        let mut all_valid = true;
        for part in &parts {
            if let Ok(num) = part.parse::<usize>()
                && num >= 1
                && num <= options.len()
                && let Some(label) = options[num - 1]
            {
                mapped.push(label);
            } else {
                all_valid = false;
                break;
            }
        }
        if all_valid && !mapped.is_empty() {
            return mapped.join(", ");
        }
    }
    raw.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn native_params() -> Value {
        // AGY 1.5.20 实际 elicitation/create 的单选、多选及 Other 结构。
        json!({"sessionId":"native","mode":"form","message":"The agent has 2 questions.",
            "requestedSchema":{"type":"object","properties":{
                "q1":{"type":"string","title":"颜色","oneOf":[{"const":"1","title":"red"},{"const":"2","title":"blue"}]},
                "q1_other":{"type":"string","title":"Other"},
                "q2":{"type":"array","title":"形状","items":{"anyOf":[{"const":"1","title":"circle"},{"const":"2","title":"square"}]}},
                "q2_other":{"type":"string","title":"Other"}}}})
    }

    #[test]
    fn agy_elicitation_native_form_preserves_distinct_answers_and_option_values() {
        let form = Form::parse("thread", "request", "native", &native_params()).unwrap();
        assert_eq!(form.request["params"]["nativeForm"], true);
        let response = json!({"action":"accept","content":{"q1":"2","q2":["1","2"]}});
        assert_eq!(form.reply(&json!({"response":response})).unwrap(), response);
        for content in [
            json!({"q1":"blue"}),
            json!({"q2":"1, 2"}),
            json!({"q2":["1","1"]}),
            json!({"q2":["missing"]}),
            json!({"unknown":"answer"}),
        ] {
            assert!(
                form.reply(&json!({"response":{"action":"accept","content":content}}))
                    .is_err()
            );
        }
        for action in ["cancel", "decline"] {
            assert_eq!(
                form.reply(&json!({"response":{"action":action,"content":{"q1":"invalid"}}}))
                    .unwrap(),
                json!({"action":action})
            );
        }
        assert!(
            form.reply(&json!({"response":{"answers":{"q1":{"answers":["blue"]}}}}))
                .is_err()
        );
    }

    #[test]
    fn agy_elicitation_validates_required_scalar_fields_and_defaults() {
        let params = json!({"sessionId":"native","mode":"form","message":"填写",
            "requestedSchema":{"type":"object","required":["enabled","count"],"properties":{
                "enabled":{"type":"boolean","default":false},
                "count":{"type":"integer","minimum":0,"maximum":3,"default":2},
                "text":{"type":"string","minLength":1,"maxLength":4}}}});
        let form = Form::parse("thread", "request", "native", &params).unwrap();
        assert!(form.reply(&json!({"response":{"action":"accept","content":{"enabled":false,"count":0,"text":"中文"}}})).is_ok());
        for content in [
            json!({"count":0}),
            json!({"enabled":"false","count":1}),
            json!({"enabled":true,"count":1.5}),
            json!({"enabled":true,"count":4}),
            json!({"enabled":true,"count":2,"text":""}),
        ] {
            assert!(
                form.reply(&json!({"response":{"action":"accept","content":content}}))
                    .is_err()
            );
        }
        let mut wrong = params;
        wrong["sessionId"] = json!("foreign");
        assert!(Form::parse("thread", "request", "native", &wrong).is_err());
        wrong["sessionId"] = json!("native");
        wrong["mode"] = json!("url");
        assert!(Form::parse("thread", "request", "native", &wrong).is_err());
        wrong["mode"] = json!("form");
        wrong["requestedSchema"]["properties"]["nested"] = json!({"type":"object"});
        assert!(Form::parse("thread", "request", "native", &wrong).is_err());
    }

    #[test]
    fn agy_elicitation_rejects_ambiguous_constraints_and_unbounded_forms() {
        for field in [
            json!({"type":"string","enum":["a","a"]}),
            json!({"type":"string","enum":[]}),
            json!({"type":"string","enumNames":["a"]}),
            json!({"type":"string","enum":["a"],"oneOf":[{"const":"a"}]}),
            json!({"type":"string","oneOf":[{"const":"a","pattern":"b"}]}),
            json!({"type":"string","minLength":4,"maxLength":1}),
            json!({"type":"integer","minimum":4,"maximum":1}),
            json!({"type":"array","items":{"type":"object"}}),
            json!({"type":"string","pattern":"unsupported"}),
        ] {
            let params = json!({"sessionId":"native","mode":"form","message":"填写",
                "requestedSchema":{"type":"object","properties":{"q":field}}});
            assert!(
                Form::parse("thread", "req", "native", &params).is_err(),
                "{params}"
            );
        }
        let mut params = native_params();
        params["requestedSchema"]["required"] = json!(["missing"]);
        assert!(Form::parse("thread", "req", "native", &params).is_err());
        params["requestedSchema"]["required"] = json!([]);
        params["requestedSchema"]["properties"] = json!(
            (0..=MAX_FIELDS)
                .map(|i| (format!("q{i}"), json!({"type":"boolean"})))
                .collect::<serde_json::Map<_, _>>()
        );
        assert!(Form::parse("thread", "req", "native", &params).is_err());
    }

    #[test]
    fn agy_elicitation_answers_summary_merges_other_and_skips_declined() {
        let form = Form::parse("thread", "req", "native", &native_params()).unwrap();
        let accepted =
            json!({"action":"accept","content":{"q1":"2","q2":["1","2"],"q2_other":"圆角"}});
        let summary = form.answers_summary(&accepted).unwrap();
        assert_eq!(
            summary,
            vec![
                json!({"question":"颜色","answer":"blue"}),
                json!({"question":"形状","answer":"circle, square, 圆角"}),
            ]
        );
        let only_other = json!({"action":"accept","content":{"q1_other":"自定义色"}});
        assert_eq!(
            form.answers_summary(&only_other).unwrap(),
            vec![
                json!({"question":"颜色","answer":"自定义色"}),
                json!({"question":"形状","answer":null}),
            ]
        );
        assert!(form.answers_summary(&json!({"action":"decline"})).is_none());
        assert!(form.answers_summary(&json!({"action":"cancel"})).is_none());
        assert!(
            form.answers_summary(&json!({"action":"accept","content":{}}))
                .is_none()
        );
    }

    #[test]
    fn agy_parse_ask_question_answers_maps_option_indices_and_skips() {
        let questions_json = serde_json::to_string(&json!([
            {"question":"构建产物范围？","options":["(Recommended) 仅编译客户端 EXE","完整安装包"]},
            {"question":"附加校验？","is_multi_select":true,"options":["前端检查","Rust 单测"]},
            {"question":"其他备注？","options":[]}
        ]))
        .unwrap();
        let output = "Created At: 2026-12-01T01:18:20+08:00\nCompleted At: 2026-12-01T01:18:59+08:00\nA1: 1\nA2: 1, 2\nA3: User Skipped";
        let answers =
            parse_ask_question_answers(&json!({"questions":questions_json}), output).unwrap();
        assert_eq!(
            answers,
            vec![
                json!({"question":"构建产物范围？","answer":"(Recommended) 仅编译客户端 EXE"}),
                json!({"question":"附加校验？","answer":"前端检查, Rust 单测"}),
                json!({"question":"其他备注？","answer":null}),
            ]
        );
        let multiline = "Created At: 2026-12-01T01:00:00+08:00\nA1: 第一行\n第二行";
        assert_eq!(
            parse_ask_question_answers(
                &json!({"questions":[{"question":"说明？","options":[]}]}),
                multiline
            )
            .unwrap(),
            vec![json!({"question":"说明？","answer":"第一行\n第二行"})]
        );
        let all_skipped = "Created At: 2026-12-01T01:00:00+08:00\nA1: User Skipped";
        assert!(
            parse_ask_question_answers(
                &json!({"questions":[{"question":"说明？","options":[]}]}),
                all_skipped
            )
            .is_none()
        );
    }

    #[test]
    fn agy_permission_question_answers_matches_option_and_rejects_unknown_or_cancelled() {
        let mapped = super::super::projection::MappedPermission {
            is_user_input: true,
            tool_call_id: "tc-perm-1".into(),
            options: vec![
                ("opt_a".into(), "allow_once".into(), "方案 A".into()),
                ("opt_empty".into(), "allow_once".into(), "   ".into()),
            ],
            elves_request: json!({
                "params": { "questions": [{ "question": "选择执行方案？" }] }
            }),
            raw_params: Value::Null,
            auto_review_desc: None,
            first_file_path: None,
        };
        assert_eq!(
            permission_question_answers(
                &mapped,
                &json!({"outcome":{"outcome":"selected","optionId":"opt_a"}})
            ),
            Some(vec![json!({"question":"选择执行方案？","answer":"方案 A"})])
        );
        assert_eq!(
            permission_question_answers(
                &mapped,
                &json!({"outcome":{"outcome":"selected","optionId":"opt_empty"}})
            ),
            Some(vec![
                json!({"question":"选择执行方案？","answer":"opt_empty"})
            ])
        );
        assert!(
            permission_question_answers(
                &mapped,
                &json!({"outcome":{"outcome":"selected","optionId":"unknown"}})
            )
            .is_none()
        );
        assert!(
            permission_question_answers(
                &mapped,
                &json!({"outcome":{"outcome":"selected","optionId":""}})
            )
            .is_none()
        );
        assert!(
            permission_question_answers(&mapped, &json!({"outcome":{"outcome":"cancelled"}}))
                .is_none()
        );
        let non_input = super::super::projection::MappedPermission {
            is_user_input: false,
            ..mapped
        };
        assert!(
            permission_question_answers(
                &non_input,
                &json!({"outcome":{"outcome":"selected","optionId":"opt_a"}})
            )
            .is_none()
        );
    }

    #[test]
    fn agy_parse_ask_question_answers_handles_crlf_object_options_metadata_and_multiline_a_prefixes()
     {
        let mut ten_options: Vec<Value> = (1..=9).map(|i| json!(format!("选项{i}"))).collect();
        ten_options.push(json!({"label": "第十项"}));
        let args = json!({
            "questions": [
                {"question": "十选一？", "options": ten_options},
                {"question": "对象混合？", "options": [{"title": "标题一"}, {"invalid": true}, {"text": "文本三"}]},
                {"question": "多行自由输入？", "options": []},
                {"question": "被拒绝题？", "options": []}
            ]
        });
        let output = "Created At: 2026-12-02T01:00:00+08:00\r\nA1: 10\r\nA2: 3\r\nA3: 正文第一行\r\nA1: 引用前文不能覆盖第一题\r\nA99: 超范围题号作为正文保留\r\nA4: User Declined\r\nCompleted At: 2026-12-02T01:05:00+08:00\r\n";
        let answers = parse_ask_question_answers(&args, output).unwrap();
        assert_eq!(
            answers,
            vec![
                json!({"question": "十选一？", "answer": "第十项"}),
                json!({"question": "对象混合？", "answer": "文本三"}),
                json!({"question": "多行自由输入？", "answer": "正文第一行\nA1: 引用前文不能覆盖第一题\nA99: 超范围题号作为正文保留"}),
                json!({"question": "被拒绝题？", "answer": null}),
            ]
        );
    }

    #[test]
    fn agy_elicitation_answers_summary_pairs_non_adjacent_other_and_scalars() {
        let params = json!({
            "sessionId": "native",
            "mode": "form",
            "message": "填写",
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "q1": {"type": "string", "title": "渠道", "enum": ["a", "b"], "enumNames": ["主渠道", "备用渠道"]},
                    "flag": {"type": "boolean", "title": "开启开关"},
                    "count": {"type": "integer", "title": "重试次数"},
                    "q1_other": {"type": "string", "title": "Other"}
                }
            }
        });
        let form = Form::parse("thread", "req", "native", &params).unwrap();
        let summary = form
            .answers_summary(&json!({
                "action": "accept",
                "content": {"q1": "b", "flag": false, "count": 0, "q1_other": "按需回退"}
            }))
            .unwrap();
        assert_eq!(
            summary,
            vec![
                json!({"question": "渠道", "answer": "备用渠道, 按需回退"}),
                json!({"question": "开启开关", "answer": "否"}),
                json!({"question": "重试次数", "answer": "0"}),
            ]
        );
    }
}
