use std::collections::BTreeMap;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::catalog_visibility::parse_claude_disable_auto_updater;
use super::compaction_and_context::{
    validate_auto_compact_percent, validate_context_window, validate_prompt_cache_ttl,
};
use super::options;
use crate::permissions::{self, ConfigFile};
use crate::{ApiError, HarnessAuthorization, WebState};

// 用户要求提升设置页切换实例速度：CLI `--help` 与 `doctor` 能力属于静态二进制元数据，
// 缓存窗口与模型目录、版本缓存统一为 5 分钟；手动「重新读取」（force_reload=true）时强制刷新。
const CLAUDE_CAPABILITY_CACHE_TTL: Duration = Duration::from_secs(300);
type HelpCache = BTreeMap<String, (Instant, String)>;
static CLAUDE_HELP: OnceLock<Mutex<HelpCache>> = OnceLock::new();
type CapabilityCache = BTreeMap<String, (Instant, Value)>;
static CLAUDE_OPTIONS: OnceLock<Mutex<CapabilityCache>> = OnceLock::new();

// 用户要求核对真实 Claude 实例；与 WSL 配置写入程序的布尔键白名单保持一致，不探测任意用户键。
pub(super) const CLAUDE_BOOLEAN_OPTIONS: &[&str] = &[
    "syncClaudeAiSkills",
    "syncClaudeAiPlugins",
    "disableBundledSkills",
    "skipDangerousModePermissionPrompt",
    "switchModelsOnFlag",
];

const CLAUDE_SKILL_OVERRIDE_STATES: &[&str] = &["on", "name-only", "user-invocable-only", "off"];

async fn claude_help(
    config: &crate::claude::WslConfig,
    force_reload: bool,
) -> Result<String, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_HELP.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force_reload
        && let Some((at, text)) = cache.lock().await.get(&key)
        && at.elapsed() < CLAUDE_CAPABILITY_CACHE_TTL
    {
        return Ok(text.clone());
    }
    crate::instances::validate_instance_env_config(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    // 用户要求能力查询只走所属实例原生 CLI（本机或 WSL），并固定在对应用户 Home 目录，不加载项目上下文。
    let mut command = crate::claude::Claude::home_probe_command(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    command.arg("--help");
    let text = String::from_utf8(crate::preferences::output(command).await?)
        .map_err(|_| ApiError::new(503, "Claude CLI 帮助返回格式无效"))?;
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), text.clone()));
    Ok(text)
}

async fn claude_option_capabilities(
    config: &crate::claude::WslConfig,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    let cache = CLAUDE_OPTIONS.get_or_init(|| Mutex::new(BTreeMap::new()));
    if !force_reload
        && let Some((at, value)) = cache.lock().await.get(&key)
        && at.elapsed() < CLAUDE_CAPABILITY_CACHE_TTL
    {
        return Ok(value.clone());
    }
    crate::instances::validate_instance_env_config(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    let probe = CLAUDE_BOOLEAN_OPTIONS
        .iter()
        .map(|key| ((*key).to_owned(), json!("__elves_type_probe__")))
        .collect::<serde_json::Map<_, _>>();
    // 使用 home_probe_command 注入 DISABLE_AUTOUPDATER=1 与 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1，
    // 跳过 doctor 的外网连通性探测（实测 WSL 耗时可由 ~3.2s 降至 ~0.3s）并保留全部布尔配置类型校验输出。
    let mut command = crate::claude::Claude::home_probe_command(config)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    // doctor 只检查配置；临时命令行覆盖用于确认字段类型，不写用户配置、不创建模型请求或会话。
    command.args([
        "--settings",
        &serde_json::to_string(&probe).unwrap(),
        "doctor",
    ]);
    let output = String::from_utf8(crate::preferences::output(command).await?)
        .map_err(|_| ApiError::new(503, "Claude 配置能力检查返回格式无效"))?;
    let mut value = json!({});
    for field in CLAUDE_BOOLEAN_OPTIONS {
        value[*field] = json!(output.lines().any(|line| {
            line.contains(&format!("› {field}: Expected boolean"))
                && line.contains("received string")
        }));
    }
    // 不返回 doctor 原文；其中可能包含账号、路径、命令和其他原生配置。
    cache
        .lock()
        .await
        .insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

pub(crate) async fn invalidate_claude_capability_caches(config: &crate::claude::WslConfig) {
    let key = format!("{}:{}", config.instance_id(), config.executable);
    if let Some(cache) = CLAUDE_HELP.get() {
        cache.lock().await.remove(&key);
    }
    if let Some(cache) = CLAUDE_OPTIONS.get() {
        cache.lock().await.remove(&key);
    }
}

pub(crate) fn native_document(backend: &str, text: &str) -> Result<Value, ApiError> {
    if backend == "codex" {
        let value = toml::from_str::<toml::Value>(text)
            .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
        serde_json::to_value(value).map_err(|_| ApiError::new(422, "Codex 配置格式无效"))
    } else {
        let value = if text.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|_| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?
        };
        if !value.is_object() {
            return Err(ApiError::new(422, "Claude 配置必须为 JSON 对象"));
        }
        Ok(value)
    }
}

fn claude_skill_name(id: &str) -> Option<&str> {
    let name = id.strip_prefix("claude-skill:")?;
    (!name.is_empty()
        && name.len() <= 256
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_' | ':' | '.')))
    .then_some(name)
}

fn claude_skill_override_state<'a>(document: &'a Value, name: &str) -> Result<&'a str, ApiError> {
    let overrides = &document["skillOverrides"];
    if overrides.is_null() {
        return Ok("on");
    }
    let overrides = overrides
        .as_object()
        .ok_or_else(|| ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件"))?;
    let Some(value) = overrides.get(name) else {
        return Ok("on");
    };
    let state = value
        .as_str()
        .filter(|state| CLAUDE_SKILL_OVERRIDE_STATES.contains(state));
    state.ok_or_else(|| ApiError::new(422, "Claude Skill 覆盖状态无效，未覆盖原文件"))
}

pub(super) fn decorate_claude_skill_inventory(
    inventory: &mut Value,
    document: &Value,
) -> Result<(), ApiError> {
    let Some(rows) = inventory["data"].as_array_mut() else {
        return Err(ApiError::new(503, "Claude Skill 列表格式无效"));
    };
    for row in rows {
        let Some(name) = row["name"].as_str() else {
            continue;
        };
        let state = claude_skill_override_state(document, name)?;
        let plugin = row["scope"] == "plugin";
        row["override"] = json!(state);
        row["enabled"] = json!(state != "off");
        row["canToggle"] = json!(!plugin);
        if plugin {
            row["readOnlyReason"] = json!("插件 Skill 由插件管理");
        }
    }
    Ok(())
}

pub(super) fn updated_claude_skill_override(
    text: &str,
    change: &Value,
) -> Result<String, ApiError> {
    let change = change
        .as_object()
        .filter(|change| change.len() == 2)
        .ok_or_else(|| ApiError::new(400, "Claude Skill 开关参数无效"))?;
    let id = change
        .get("id")
        .and_then(Value::as_str)
        .and_then(claude_skill_name)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的 Claude Skill"))?;
    let enabled = change
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::new(400, "Claude Skill 开关必须为布尔值"))?;
    let mut document = native_document("claude", text)?;
    let root = document
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "Claude 配置必须为 JSON 对象"))?;
    if enabled {
        let remove_overrides = if let Some(overrides) = root.get_mut("skillOverrides") {
            let overrides = overrides.as_object_mut().ok_or_else(|| {
                ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件")
            })?;
            overrides.remove(id);
            overrides.is_empty()
        } else {
            false
        };
        if remove_overrides {
            root.remove("skillOverrides");
        }
    } else {
        let overrides = root
            .entry("skillOverrides")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| {
                ApiError::new(422, "Claude skillOverrides 配置格式无效，未覆盖原文件")
            })?;
        overrides.insert(id.to_owned(), json!("off"));
    }
    Ok(elves_core::format_json_preserving_style(text, &document))
}

fn optional_bool(value: &Value) -> Result<Value, ApiError> {
    if value.is_null() || value.is_boolean() {
        Ok(value.clone())
    } else {
        Err(ApiError::new(422, "实例配置中的开关类型无效，未覆盖原配置"))
    }
}

pub(super) fn general_view(backend: &str, document: &Value) -> Result<Value, ApiError> {
    if backend == "codex" {
        let legacy_agents = optional_bool(&document["features"]["multi_agent"])?;
        let v2_agents = optional_bool(&document["features"]["multi_agent_v2"]["enabled"])?;
        let agents = if legacy_agents == true || v2_agents == true {
            json!(true)
        } else if legacy_agents == false && v2_agents == false {
            json!(false)
        } else {
            Value::Null
        };
        // 用户要求记忆区对齐 Codex App：第二项「允许从使用工具的聊天中生成记忆」映射官方 memories.disable_on_external_context
        //（兼顾旧键 no_memories_if_mcp_or_web_search），反向语义且原生未设置时默认为允许（true）。
        let disable_external = optional_bool(&document["memories"]["disable_on_external_context"])?;
        let legacy_no_tools =
            optional_bool(&document["memories"]["no_memories_if_mcp_or_web_search"])?;
        let memories_allow_tools = match disable_external
            .as_bool()
            .or_else(|| legacy_no_tools.as_bool())
        {
            Some(disabled) => json!(!disabled),
            None => json!(true),
        };
        let check_update = optional_bool(&document["check_for_update_on_startup"])?;
        let disable_auto_update = check_update.as_bool() == Some(false);
        Ok(json!({
            "todo":optional_bool(&document["tools"]["update_plan"]["enabled"])?,
            "memories":optional_bool(&document["features"]["memories"])?,
            "memoriesAllowTools":memories_allow_tools,
            "multiAgent":agents,
            "goals":optional_bool(&document["features"]["goals"])?,
            "disableAutoUpdate":disable_auto_update
        }))
    } else {
        Ok(json!({
            "awaySummaryEnabled":optional_bool(&document["awaySummaryEnabled"])?,
            "promptSuggestionEnabled":optional_bool(&document["promptSuggestionEnabled"])?,
            "disableAutoUpdate":parse_claude_disable_auto_updater(document)
        }))
    }
}

pub(super) fn set_toml(
    item: &mut toml_edit::Item,
    path: &[&str],
    value: Option<toml_edit::Value>,
) -> Result<(), ApiError> {
    let table = item
        .as_table_like_mut()
        .ok_or_else(|| ApiError::new(422, "原生配置结构不兼容，未覆盖原文件"))?;
    let key = path[0];
    if path.len() == 1 {
        if let Some(mut value) = value {
            if let Some(original) = table.get(key).and_then(toml_edit::Item::as_value) {
                *value.decor_mut() = original.decor().clone();
            }
            // 已有键直接替换值，保留键本身的前缀注释；insert 会重建键并丢失模型前的注释。
            if let Some(original) = table.get_mut(key) {
                *original = toml_edit::Item::Value(value);
            } else {
                table.insert(key, toml_edit::Item::Value(value));
            }
        } else {
            table.remove(key);
        }
    } else {
        if !table.contains_key(key) {
            if value.is_none() {
                return Ok(());
            }
            let mut child = toml_edit::Table::new();
            child.set_implicit(true);
            table.insert(key, toml_edit::Item::Table(child));
        }
        set_toml(table.get_mut(key).unwrap(), &path[1..], value)?;
    }
    Ok(())
}

pub(super) fn toml_output(original: &str, document: &toml_edit::DocumentMut) -> String {
    // 原生配置编辑必须保留 BOM 和换行格式；常规设置与 MCP 共用，避免 toml_edit 渲染时丢失这些信息。
    let mut output = document.to_string();
    if original.contains("\r\n") {
        output = output.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if original.starts_with('\u{feff}') && !output.starts_with('\u{feff}') {
        output.insert(0, '\u{feff}');
    }
    output
}

pub(super) fn updated_native(
    backend: &str,
    section: &str,
    text: &str,
    changes: &Value,
) -> Result<String, ApiError> {
    let changes = changes
        .as_object()
        .filter(|changes| !changes.is_empty() && changes.len() <= 4)
        .ok_or_else(|| ApiError::new(400, "请选择需要保存的设置"))?;
    if backend == "codex" {
        update_codex_native(section, text, changes)
    } else {
        update_claude_native(backend, section, text, changes)
    }
}

fn update_codex_native(
    section: &str,
    text: &str,
    changes: &serde_json::Map<String, Value>,
) -> Result<String, ApiError> {
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    for (key, value) in changes {
        if options::apply_codex(&mut document, section, key, value)? {
            continue;
        }
        if section == "general" && key == "contextWindow" {
            let window = validate_context_window("codex", value)?;
            let replacement = window.map(|tokens| toml_edit::Value::from(tokens as i64));
            set_toml(
                document.as_item_mut(),
                &["model_context_window"],
                replacement,
            )?;
            continue;
        }
        if section == "general" && key == "disableAutoUpdate" {
            // 用户要求（2026-12-06）：Codex 禁用自动升级写入原生 check_for_update_on_startup = false，
            // 关闭开关时移除该键恢复原生默认（true）。
            let disabled = value
                .as_bool()
                .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
            let replacement = if disabled {
                Some(toml_edit::Value::from(false))
            } else {
                None
            };
            set_toml(
                document.as_item_mut(),
                &["check_for_update_on_startup"],
                replacement,
            )?;
            continue;
        }
        if section == "general" && key == "memoriesAllowTools" {
            // 允许工具聊天生成记忆与 Codex 官方字段 memories.disable_on_external_context 语义相反，
            // 写入时同步清理旧别名 memories.no_memories_if_mcp_or_web_search，避免双键冲突。
            let replacement = if value.is_null() {
                None
            } else {
                let allow = value
                    .as_bool()
                    .ok_or_else(|| ApiError::new(400, "记忆开关必须为布尔值"))?;
                Some(toml_edit::Value::from(!allow))
            };
            set_toml(
                document.as_item_mut(),
                &["memories", "disable_on_external_context"],
                replacement,
            )?;
            set_toml(
                document.as_item_mut(),
                &["memories", "no_memories_if_mcp_or_web_search"],
                None,
            )?;
            continue;
        }
        // 用户要求移除设置页「实例默认值」，不再通过实例设置改写原生 model / model_reasoning_effort。
        let path: &[&str] = match (section, key.as_str()) {
            ("general", "todo") => &["tools", "update_plan", "enabled"],
            ("general", "memories") => &["features", "memories"],
            ("general", "multiAgent") => &["features", "multi_agent_v2", "enabled"],
            ("general", "goals") => &["features", "goals"],
            ("hooks", "enabled") => &["features", "hooks"],
            _ => return Err(ApiError::new(400, "不支持的 Codex 实例设置")),
        };
        let replacement = if value.is_null() {
            None
        } else {
            Some(toml_edit::Value::from(
                value
                    .as_bool()
                    .ok_or_else(|| ApiError::new(400, "开关必须为布尔值"))?,
            ))
        };
        // 用户要求 Todo、记忆、子智能体和目标模式按实例控制；保留原文件注释及所有其他配置。
        if section == "general" && key == "multiAgent" {
            // 当前 CLI 同时提供两代子智能体；总开关关闭两者，不能只关闭 V2 后回退旧版。
            set_toml(
                document.as_item_mut(),
                &["features", "multi_agent"],
                replacement.clone(),
            )?;
        }
        set_toml(document.as_item_mut(), path, replacement)?;
    }
    Ok(toml_output(text, &document))
}

fn set_claude_env_key(
    root: &mut serde_json::Map<String, Value>,
    env_key: &str,
    value: Option<Value>,
) -> Result<(), ApiError> {
    match value {
        None => {
            if let Some(env_value) = root.get_mut("env") {
                let env = env_value
                    .as_object_mut()
                    .ok_or_else(|| ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件"))?;
                env.remove(env_key);
                if env.is_empty() {
                    root.remove("env");
                }
            }
        }
        Some(val) => {
            let env = root
                .entry("env")
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .ok_or_else(|| ApiError::new(422, "Claude env 配置格式无效，未覆盖原文件"))?;
            env.insert(env_key.to_owned(), val);
        }
    }
    Ok(())
}

fn update_claude_native(
    backend: &str,
    section: &str,
    text: &str,
    changes: &serde_json::Map<String, Value>,
) -> Result<String, ApiError> {
    let mut document = native_document(backend, text)?;
    let root = document
        .as_object_mut()
        .ok_or_else(|| ApiError::new(422, "Claude 配置格式无效，未覆盖原文件"))?;
    if (changes.contains_key("autoCompactPercent")
        || changes.contains_key("contextWindow")
        || changes.contains_key("promptCacheTtl")
        || changes.contains_key("disableAutoUpdate"))
        && changes.len() != 1
    {
        return Err(ApiError::new(400, "该实例设置需要单独保存"));
    }
    for (key, value) in changes {
        if !options::claude_boolean(section, key, value) {
            match (section, key.as_str()) {
                ("general", "awaySummaryEnabled") if value.is_boolean() => {}
                ("general", "promptSuggestionEnabled") if value.is_null() || value.is_boolean() => {
                }
                ("general", "autoCompactPercent") => {
                    let percent = validate_auto_compact_percent("claude", value)?;
                    set_claude_env_key(
                        root,
                        "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
                        percent.map(|pct| json!(pct.to_string())),
                    )?;
                    continue;
                }
                ("general", "contextWindow") => {
                    let window = validate_context_window("claude", value)?;
                    set_claude_env_key(
                        root,
                        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
                        window.map(|tokens| json!(tokens.to_string())),
                    )?;
                    continue;
                }
                ("general", "promptCacheTtl") => {
                    let ttl = validate_prompt_cache_ttl(value)?;
                    // 清理顶层同名 promptCacheTtl，防止清空 env 后旧顶层键继续生效。
                    root.remove("promptCacheTtl");
                    set_claude_env_key(
                        root,
                        "CLAUDE_CODE_PROMPT_CACHE_TTL",
                        ttl.map(|ttl| json!(ttl)),
                    )?;
                    continue;
                }
                ("general", "disableAutoUpdate") => {
                    let disabled = value
                        .as_bool()
                        .ok_or_else(|| ApiError::new(400, "禁用自动升级开关必须为布尔值"))?;
                    set_claude_env_key(root, "DISABLE_AUTOUPDATER", disabled.then(|| json!("1")))?;
                    continue;
                }
                ("hooks", "enabled") if value.is_boolean() => {
                    root.insert("disableAllHooks".into(), json!(!value.as_bool().unwrap()));
                    continue;
                }
                _ => return Err(ApiError::new(400, "不支持的 Claude 实例设置")),
            }
        }
        if value.is_null() {
            root.remove(key);
        } else {
            root.insert(key.clone(), value.clone());
        }
    }
    Ok(elves_core::format_json_preserving_style(text, &document))
}

pub(super) fn extension_view(
    section: &str,
    backend: &str,
    document: &Value,
) -> Result<Value, ApiError> {
    // 扩展页只返回名称、状态和数量，不把 MCP 环境变量、Header 或 Hook 命令及其中凭据发送给网页。
    if backend == "claude" {
        let disabled = optional_bool(&document["disableAllHooks"])?;
        let rows = if section == "hooks" {
            document["hooks"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(event, rules)| {
                    json!({
                        "id":event,"name":event,
                        "description":format!("{} 条匹配规则",rules.as_array().map_or(0,Vec::len)),
                        "canToggle":false
                    })
                })
                .collect::<Vec<_>>()
        } else {
            vec![]
        };
        return Ok(json!({"data":rows,
            "enabled":disabled.as_bool().map(|disabled|!disabled),
            "message":"仅显示所选实例用户级配置；项目、插件和组织策略继续由原生 CLI 管理。"}));
    }
    Ok(match section {
        "mcp" => {
            if let Some(servers) = document["mcp_servers"].as_object() {
                for value in servers.values() {
                    optional_bool(&value["enabled"])?;
                }
            }
            let rows = document["mcp_servers"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, value)| {
                    json!({
                        "id":name,"name":name,"enabled":value["enabled"],"canToggle":true,
                        // 用户要求 MCP 读取后明确显示开关：原生 CLI 未配置 enabled 时默认开启，原值仍保留空值以说明继承来源。
                        "defaultEnabled":true,
                        "transport":if value["command"].is_string() {"stdio"} else if value["url"].is_string() {"http"} else {"未指定连接方式"}
                    })
                })
                .collect::<Vec<_>>();
            // MCP 列表不显示常规说明，仍只展示用户级配置，不接管项目或插件服务。
            json!({"data":rows})
        }
        "hooks" => {
            let rows = document["hooks"]["state"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, value)| {
                    json!({
                        "id":name,"name":name,"enabled":value["enabled"].as_bool()
                    })
                })
                .collect::<Vec<_>>();
            json!({"data":rows,"enabled":optional_bool(&document["features"]["hooks"])?})
        }
        _ => json!({"data":[]}),
    })
}

fn updated_mcp(text: &str, change: &Value) -> Result<String, ApiError> {
    let id = change["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 200)
        .ok_or_else(|| ApiError::new(400, "请选择当前实例的 MCP 服务"))?;
    let enabled = change["enabled"]
        .as_bool()
        .ok_or_else(|| ApiError::new(400, "MCP 开关必须为布尔值"))?;
    let original = native_document("codex", text)?;
    if !original["mcp_servers"]
        .as_object()
        .is_some_and(|servers| servers.get(id).is_some_and(Value::is_object))
    {
        return Err(ApiError::new(409, "MCP 服务已不在当前实例中，请重新读取"));
    }
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|_| ApiError::new(422, "Codex 配置格式无效，未覆盖原文件"))?;
    set_toml(
        document.as_item_mut(),
        &["mcp_servers", id, "enabled"],
        Some(toml_edit::Value::from(enabled)),
    )?;
    Ok(toml_output(text, &document))
}

pub(super) async fn claude_mcp(
    state: &WebState,
    config: &crate::claude::WslConfig,
    authorization: &HarnessAuthorization,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> Result<Value, ApiError> {
    if state.settings.read_only {
        return Ok(json!({"data":[],"message":
            "只读访问不会启动 Claude MCP 健康检查，请在该实例的原生 CLI 中查看。"}));
    }
    if !config.is_local() {
        crate::wsl_gateway::check_wsl_wake(&config.distribution, wake_policy)
            .await
            .map_err(|stopped| {
                ApiError::new(
                    503,
                    format!(
                        "WSL 发行版 {} 当前已停止，暂不自动唤醒以检查 Claude MCP",
                        stopped.distro
                    ),
                )
            })?;
    }
    let mut command = crate::claude::Claude::cli_command(config, None)
        .map_err(|_| ApiError::new(400, "Claude 实例身份或 CLI 路径无效"))?;
    let wsl_token = if !config.is_local() {
        let token = crate::wsl_gateway::next_wsl_token();
        crate::wsl_gateway::inject_wsl_token_env(&mut command, &token);
        Some(token)
    } else {
        None
    };
    command
        .args(["mcp", "list"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(config.is_local());
    // CLI 会检测已批准的 MCP；派发前再次检查写保护，不能在授权变成只读后启动本机工具进程。
    let probe = state
        .controller
        .authorization(authorization.device.clone(), Some("probeInstanceSettings"));
    let permit = probe
        .prepare_dispatch()
        .await
        .map_err(crate::authorization_error)?;
    let child = permit
        .commit(|| Ok(command.spawn()?))
        .map_err(crate::authorization_error)?;
    let output = if let Some(token) = wsl_token {
        let target = crate::wsl_gateway::WslTarget::new(
            &config.distribution,
            (!config.user.is_empty()).then_some(config.user.as_str()),
        );
        let supervised =
            crate::wsl_gateway::SupervisedWslChild::from_spawned(child, Some(target), token);
        crate::wsl_gateway::supervision::wait_supervised_output(supervised, Duration::from_secs(25))
            .await
            .map_err(|_| ApiError::new(503, "无法读取所选 Claude 实例的 MCP 列表"))?
            .ok_or_else(|| ApiError::new(504, "Claude MCP 检查超时，请在该实例原生 CLI 中核对"))?
    } else {
        tokio::time::timeout(Duration::from_secs(25), child.wait_with_output())
            .await
            .map_err(|_| ApiError::new(504, "Claude MCP 检查超时，请在该实例原生 CLI 中核对"))?
            .map_err(|_| ApiError::new(503, "无法读取所选 Claude 实例的 MCP 列表"))?
    };
    if !output.status.success() || output.stdout.len() > 64 * 1024 {
        return Err(ApiError::new(
            503,
            "Claude CLI 未成功返回 MCP 列表，请在该实例原生 CLI 中核对",
        ));
    }
    let text = String::from_utf8(output.stdout)
        .map_err(|_| ApiError::new(503, "Claude MCP 列表编码无效"))?;
    let rows = text
        .lines()
        .filter_map(|line| {
            let (name, status) = line.trim().split_once(": ")?;
            if name.is_empty()
                || name.len() > 160
                || !name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_.@/-".contains(c))
            {
                return None;
            }
            let status = if status.contains("Connected") {
                "已连接"
            } else if status.contains("Pending approval") {
                "等待原生批准"
            } else if status.contains("Failed") {
                "连接失败"
            } else if status.to_ascii_lowercase().contains("authentication") {
                "需要登录"
            } else if status.to_ascii_lowercase().contains("disabled") {
                "已关闭"
            } else {
                return None;
            };
            // 不转发 CLI 原文：命令、URL、环境和 Header 可能包含凭据，只返回受限名称和状态。
            Some(json!({"id":name,"name":name,"description":status,"canToggle":false}))
        })
        .collect::<Vec<_>>();
    if rows.is_empty()
        && elves_protocol_types::classify_claude_mcp_list_output(&text)
            != elves_protocol_types::ElvesErrorKind::NotConfigured
    {
        return Err(ApiError::new(
            503,
            "Claude CLI 返回的 MCP 列表格式尚未支持，未将其显示为空列表",
        ));
    }
    Ok(json!({"data":rows,"message":
        "由所选实例的 Claude CLI 返回；服务增删和项目授权继续在同一 CLI 中管理。"}))
}

pub(super) async fn model_catalog(
    state: &WebState,
    instance: &str,
    authorization: &HarnessAuthorization,
    force_reload: bool,
) -> Result<Value, ApiError> {
    let value = state
        .controller
        .call_authorized(
            "models",
            json!({"instanceId":instance,"includeAvailable":true,"forceReload":force_reload}),
            authorization,
        )
        .await
        .map_err(crate::authorization_error)?;
    crate::native_result(value)
}

pub(super) async fn save_native(
    target: &ConfigFile,
    text: &str,
    revision: &str,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> Result<(), ApiError> {
    if payload["expectedRevision"] != revision {
        return Err(ApiError::new(409, "实例配置已变化，请重新读取后再保存"));
    }
    let output = if target.backend == "codex" && payload["section"] == "mcp" {
        let changes = payload["settings"].as_object().unwrap();
        if changes.len() != 1 || !changes.contains_key("server") {
            return Err(ApiError::new(400, "只允许切换已有 MCP 服务"));
        }
        updated_mcp(text, &changes["server"])?
    } else {
        updated_native(
            &target.backend,
            payload["section"].as_str().unwrap_or("general"),
            text,
            &payload["settings"],
        )?
    };
    let native_changes = if target.backend == "claude" && payload["section"] == "hooks" {
        json!({"disableAllHooks":!payload["settings"]["enabled"].as_bool().unwrap()})
    } else {
        payload["settings"].clone()
    };
    permissions::save_settings_file(target, &output, &native_changes, revision, authorization).await
}

pub(super) async fn settings_capabilities(
    state: &WebState,
    target: &ConfigFile,
    instance: &str,
    section: &str,
    force_reload: bool,
) -> (Value, Value, String) {
    let mut capabilities = json!({});
    let mut native_features = json!({});
    let mut capability_error = String::new();
    if section == "general"
        && let Some(config) = &target.claude_config
    {
        // 先确认 `--help` 包含 `--settings` 与 `doctor` 后再执行 `claude_option_capabilities`，
        // 避免对旧版 Claude CLI 误传不支持的参数引发交互式启动或错误吞没；`doctor` 已通过
        // `home_probe_command` 禁用联网测速，整体冷探测耗时由 ~3.7s 降至 ~0.5s。
        let help = match claude_help(config, force_reload).await {
            Ok(help) => help,
            Err(error) => {
                capability_error = error.message;
                String::new()
            }
        };
        capabilities = json!({
            "promptSuggestions":help.contains("--prompt-suggestions")
        });
        if section == "general" && help.contains("--settings") && help.contains("doctor") {
            match claude_option_capabilities(config, force_reload).await {
                Ok(value) => capabilities["extraSettings"] = value,
                Err(error) => {
                    if !capability_error.is_empty() {
                        capability_error.push(' ');
                    }
                    capability_error.push_str(&error.message);
                }
            }
        }
    }
    if target.backend == "codex" && instance == "codex:local" && section == "general" {
        match state
            .controller
            .engines
            .codex()
            .settings_features(force_reload)
            .await
        {
            Ok(value) => native_features = value,
            Err(_) => capability_error =
                "所选 Codex 原生引擎未成功返回特性目录，压缩本地聊天历史暂不可修改，请重新读取。"
                    .into(),
        }
    }
    (capabilities, native_features, capability_error)
}
