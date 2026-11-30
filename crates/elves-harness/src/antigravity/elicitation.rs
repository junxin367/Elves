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
    value.as_str().filter(|value| value.len() <= MAX_TEXT)
        .ok_or_else(|| invalid("文字字段无效或过长"))
}

fn options(schema: &Value) -> Result<Vec<(String, String)>, ApiError> {
    let mut result = Vec::new();
    if ["enum", "oneOf", "anyOf"].iter().filter(|key| schema.get(**key).is_some()).count() > 1
        || schema.get("enumNames").is_some() && schema.get("enum").is_none()
    {
        return Err(invalid("选项约束不明确"));
    }
    if let Some(values) = schema.get("enum") {
        let values = values.as_array().ok_or_else(|| invalid("选项格式无效"))?;
        let labels = schema.get("enumNames").map(|value| value.as_array()
            .filter(|labels| labels.len() == values.len())
            .ok_or_else(|| invalid("选项名称与值不一致"))).transpose()?;
        for (index, value) in values.iter().enumerate() {
            let value = text(value)?.to_owned();
            let label = labels.map(|labels| text(&labels[index])).transpose()?.unwrap_or(&value).to_owned();
            result.push((value, label));
        }
    } else if let Some(values) = schema.get("oneOf").or_else(|| schema.get("anyOf")) {
        for value in values.as_array().ok_or_else(|| invalid("选项格式无效"))? {
            if !value.is_object() || value.as_object().unwrap().keys()
                .any(|key| !["const", "title", "description", "type"].contains(&key.as_str()))
                || value.get("type").is_some_and(|kind| kind != "string") {
                return Err(invalid("选项含暂不支持的约束"));
            }
            let key = text(&value["const"])?;
            let label = value.get("title").map(text).transpose()?.unwrap_or(key);
            result.push((key.into(), label.into()));
        }
    }
    if result.len() > MAX_OPTIONS
        || result.iter().map(|(value, _)| value).collect::<HashSet<_>>().len() != result.len()
        || result.is_empty() && ["enum", "oneOf", "anyOf"].iter().any(|key| schema.get(key).is_some())
    {
        return Err(invalid("选项为空、重复或超过显示上限"));
    }
    Ok(result)
}

fn bounded(schema: &Value, key: &str, count: u64, minimum: bool) -> bool {
    schema.get(key).is_none_or(|value| value.as_u64()
        .is_some_and(|limit| if minimum { count >= limit } else { count <= limit }))
}

impl Field {
    fn parse(id: &str, schema: &Value, required: bool) -> Result<Self, ApiError> {
        if id.is_empty() || id.len() > 256 || !schema.is_object() {
            return Err(invalid("字段身份无效"));
        }
        // ACP 表单仅接受扁平的标量和枚举；不接受未实现的约束后再假装已完成校验。
        let allowed = ["type", "title", "description", "default", "enum", "enumNames", "oneOf", "anyOf",
            "minLength", "maxLength", "format", "minimum", "maximum", "items", "minItems", "maxItems", "uniqueItems"];
        if schema.as_object().unwrap().keys().any(|key| !allowed.contains(&key.as_str())) {
            return Err(invalid("字段含暂不支持的约束"));
        }
        for key in ["title", "description"] {
            if let Some(value) = schema.get(key) { text(value)?; }
        }
        for key in ["minLength", "maxLength", "minItems", "maxItems"] {
            if schema.get(key).is_some_and(|value| value.as_u64().is_none()) {
                return Err(invalid("长度或数量约束无效"));
            }
        }
        for key in ["minimum", "maximum"] {
            if schema.get(key).is_some_and(|value| value.as_f64().is_none_or(|value| !value.is_finite())) {
                return Err(invalid("数字范围无效"));
            }
        }
        for (minimum, maximum) in [("minLength", "maxLength"), ("minItems", "maxItems"), ("minimum", "maximum")] {
            if let (Some(minimum), Some(maximum)) = (schema[minimum].as_f64(), schema[maximum].as_f64())
                && minimum > maximum {
                return Err(invalid("字段范围上下限矛盾"));
            }
        }
        if schema.get("format").is_some_and(|value|
            !matches!(value.as_str(), Some("email" | "uri" | "date" | "date-time")))
        {
            return Err(invalid("暂不支持此文字格式"));
        }
        let (kind, choices) = match schema["type"].as_str() {
            Some("string") => {
                let choices = options(schema)?;
                (if choices.is_empty() { "string" } else { "singleSelect" }, choices)
            }
            Some("array") => {
                let items = &schema["items"];
                if !items.is_object() || items.as_object().unwrap().keys()
                    .any(|key| !["type", "enum", "enumNames", "oneOf", "anyOf"].contains(&key.as_str()))
                    || items.get("type").is_some_and(|value| value != "string")
                {
                    return Err(invalid("多选字段必须为字符串选项"));
                }
                let choices = options(items)?;
                if choices.is_empty() { return Err(invalid("多选字段缺少选项")); }
                ("multiSelect", choices)
            }
            Some(kind @ ("boolean" | "integer" | "number")) => {
                if ["enum", "oneOf", "anyOf"].iter().any(|key| schema.get(key).is_some()) {
                    return Err(invalid("仅支持字符串枚举"));
                }
                (kind, if kind == "boolean" { vec![("true".into(), "是".into()), ("false".into(), "否".into())] } else { Vec::new() })
            }
            _ => return Err(invalid("暂不支持嵌套或此类型的字段")),
        };
        Ok(Self { id: id.into(), schema: schema.clone(), required, kind: kind.into(), options: choices })
    }

    fn accepts(&self, value: &Value) -> bool {
        match self.kind.as_str() {
            "string" | "singleSelect" => {
                let Some(value) = value.as_str().filter(|value| value.len() <= MAX_TEXT) else { return false };
                if !self.options.is_empty() && !self.options.iter().any(|(option, _)| option == value) {
                    return false;
                }
                if !bounded(&self.schema, "minLength", value.chars().count() as u64, true)
                    || !bounded(&self.schema, "maxLength", value.chars().count() as u64, false) {
                    return false;
                }
                match self.schema["format"].as_str() {
                    Some("email") => value.split_once('@').is_some_and(|(name, domain)|
                        !name.is_empty() && !domain.is_empty() && !domain.contains('@') && !value.chars().any(char::is_whitespace)),
                    Some("uri") => reqwest::Url::parse(value).is_ok(),
                    Some("date") => chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok(),
                    Some("date-time") => chrono::DateTime::parse_from_rfc3339(value).is_ok(),
                    _ => true,
                }
            }
            "multiSelect" => {
                let Some(values) = value.as_array().filter(|values| values.len() <= MAX_OPTIONS) else { return false };
                let strings: Option<Vec<_>> = values.iter().map(Value::as_str).collect();
                let Some(strings) = strings else { return false };
                strings.iter().collect::<HashSet<_>>().len() == strings.len()
                    && strings.iter().all(|value| self.options.iter().any(|(option, _)| option == value))
                    && bounded(&self.schema, "minItems", strings.len() as u64, true)
                    && bounded(&self.schema, "maxItems", strings.len() as u64, false)
            }
            "boolean" => value.is_boolean(),
            "integer" | "number" => value.as_f64().is_some_and(|number| {
                number.is_finite()
                    && (self.kind != "integer" || number.fract() == 0.0 && number.abs() <= SAFE_INTEGER)
                    && self.schema["minimum"].as_f64().is_none_or(|minimum| number >= minimum)
                    && self.schema["maximum"].as_f64().is_none_or(|maximum| number <= maximum)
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
        if let Some(default) = self.schema.get("default").filter(|value| self.accepts(value)) {
            field["default"] = default.clone();
        }
        field
    }
}

impl Form {
    pub fn parse(thread_id: &str, request_id: &str, native_id: &str, params: &Value) -> Result<Self, ApiError> {
        if params["mode"] != "form" || params["sessionId"] != native_id {
            return Err(invalid("仅支持所属原生会话的 form 请求"));
        }
        let message = text(&params["message"])?;
        let schema = &params["requestedSchema"];
        let properties = schema["properties"].as_object()
            .filter(|properties| !properties.is_empty() && properties.len() <= MAX_FIELDS)
            .ok_or_else(|| invalid("缺少字段或超过显示上限"))?;
        if schema["type"] != "object" {
            return Err(invalid("表单必须为对象"));
        }
        if schema.get("additionalProperties").is_some_and(|value| !value.is_boolean()) {
            return Err(invalid("表单附加字段约束无效"));
        }
        if schema.as_object().unwrap().keys().any(|key|
            !["type", "properties", "required", "additionalProperties", "title", "description", "$schema"].contains(&key.as_str()))
        {
            return Err(invalid("表单含暂不支持的约束"));
        }
        let required = match schema.get("required") {
            None => Vec::new(),
            Some(value) => value.as_array().and_then(|values| values.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
                .ok_or_else(|| invalid("必填字段清单无效"))?,
        };
        if required.iter().any(|id| !properties.contains_key(*id))
            || required.iter().collect::<HashSet<_>>().len() != required.len()
        {
            return Err(invalid("必填字段身份无效"));
        }
        let fields = properties.iter().map(|(id, schema)| Field::parse(id, schema, required.contains(&id.as_str())))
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
        let content = response["content"].as_object().ok_or_else(|| invalid("回答必须按原字段提交"))?;
        if content.keys().any(|id| !self.fields.iter().any(|field| &field.id == id)) {
            return Err(invalid("回答包含不属于此表单的字段"));
        }
        for field in &self.fields {
            match content.get(&field.id) {
                None if field.required => return Err(invalid("请填写所有必填问题")),
                Some(value) if !field.accepts(value) => return Err(invalid("回答的类型、选项或范围不符合原问题")),
                _ => {}
            }
        }
        // 用户要求每题独立作答；保留选项原值、数组和布尔/数字类型，不把整句广播给所有问题。
        Ok(json!({"action":"accept","content":content}))
    }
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
        for content in [json!({"q1":"blue"}), json!({"q2":"1, 2"}), json!({"q2":["1","1"]}),
            json!({"q2":["missing"]}), json!({"unknown":"answer"})] {
            assert!(form.reply(&json!({"response":{"action":"accept","content":content}})).is_err());
        }
        for action in ["cancel", "decline"] {
            assert_eq!(form.reply(&json!({"response":{"action":action,"content":{"q1":"invalid"}}})).unwrap(), json!({"action":action}));
        }
        assert!(form.reply(&json!({"response":{"answers":{"q1":{"answers":["blue"]}}}})).is_err());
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
        for content in [json!({"count":0}), json!({"enabled":"false","count":1}), json!({"enabled":true,"count":1.5}),
            json!({"enabled":true,"count":4}), json!({"enabled":true,"count":2,"text":""})] {
            assert!(form.reply(&json!({"response":{"action":"accept","content":content}})).is_err());
        }
        let mut wrong = params;
        wrong["sessionId"] = json!("foreign");
        assert!(Form::parse("thread", "request", "native", &wrong).is_err());
        wrong["sessionId"] = json!("native"); wrong["mode"] = json!("url");
        assert!(Form::parse("thread", "request", "native", &wrong).is_err());
        wrong["mode"] = json!("form"); wrong["requestedSchema"]["properties"]["nested"] = json!({"type":"object"});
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
            assert!(Form::parse("thread", "req", "native", &params).is_err(), "{params}");
        }
        let mut params = native_params();
        params["requestedSchema"]["required"] = json!(["missing"]);
        assert!(Form::parse("thread", "req", "native", &params).is_err());
        params["requestedSchema"]["required"] = json!([]);
        params["requestedSchema"]["properties"] = json!((0..=MAX_FIELDS)
            .map(|i| (format!("q{i}"), json!({"type":"boolean"}))).collect::<serde_json::Map<_, _>>());
        assert!(Form::parse("thread", "req", "native", &params).is_err());
    }
}
