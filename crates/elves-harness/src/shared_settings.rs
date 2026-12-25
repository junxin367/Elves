//! 除外观之外的远程偏好由同一服务保存；不按设备分库，不存放草稿、凭据或操作系统授权。
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::{ApiError, HarnessAuthorization, HarnessController, WebState, permissions};

// 用户确认将提示词优化配置并入 shared_settings：3 份风格提示词各最高 20,000 中文字符（UTF-8 最坏约 180 KiB）
// 叠加会话命名系统提示词与其余共享偏好，原 64 KiB 上限会误拦截合法保存，因此将上限调整为 256 KiB。
pub(crate) const MAX_BYTES: usize = 256 * 1024;
pub(crate) const MAX_REVISION: u64 = 9_007_199_254_740_991;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Document {
    revision: u64,
    #[serde(default = "empty_object")]
    values: Value,
}

impl Default for Document {
    fn default() -> Self {
        // 空库和缺字段的反序列化采用同一个有效默认值，不能把共享设置初始化为 null。
        Self {
            revision: 0,
            values: empty_object(),
        }
    }
}

pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    let document: Document = serde_json::from_value(value.clone())?;
    anyhow::ensure!(document.revision <= MAX_REVISION, "共享设置修订号无效");
    let encoded_len = serde_json::to_vec(&document)?.len();
    anyhow::ensure!(encoded_len <= MAX_BYTES, "共享设置超过 256 KiB");
    effective(&document.values)?;
    Ok(())
}

fn empty_object() -> Value {
    json!({})
}

pub(super) fn defaults() -> Value {
    json!({
        "conversationWidth":950,"projectThreadLimit":5,
        // 用户拍板（OPT-010 + OPT-003，2026-12-08）：两项会话发送偏好统一存入同一 Harness 共享设置，多端实时同步：
        // - sendShortcut：会话发送快捷键，合法枚举 "ctrl_enter" | "enter"，默认 "ctrl_enter"（Ctrl/⌘+Enter 发送、Enter 换行；选 enter 时 Enter 发送、Ctrl/⌘+Enter 主换行且保留 Shift+Enter 兼容换行）；
        // - sessionSendMode：执行中「发送当前」方式，合法枚举 "queue" | "steer"，默认 "queue"（排队方式；选 steer 时执行中直发原生引导，遇受限态静默自动降级入队）。
        "sendShortcut":"ctrl_enter","sessionSendMode":"queue",
        "sessionTypes":{"codex":true,"claude":false,"antigravity":false},"sessionInstances":null,"sessionFilter":"all",
        // 用户要求最近会话“优先事项”分组支持跨端共享的排序规则（status=状态优先，default=加入顺序），默认按状态优先。
        "sidebar":{"mode":null,"chats":null,"projects":null,"pinned":null,"showPinned":false,"prioritySort":"status"},
        "newChat":{},
        "notifications":{"enabled":false,"approval":true,"question":true,"completed":true,"failed":false},
        "conversationNaming":super::conversation_naming::Settings::default(),
        "promptOptimization":super::prompt_optimization::PromptOptimizationSettings::default()
    })
}

fn valid_text(value: &Value, limit: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.len() <= limit && !text.chars().any(char::is_control))
}

fn exact_keys(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
    })
}

fn validate(value: &Value) -> Result<(), ApiError> {
    let invalid = || ApiError::new(400, "共享设置字段或取值无效");
    if !exact_keys(
        value,
        &[
            "conversationWidth",
            "projectThreadLimit",
            "sendShortcut",
            "sessionSendMode",
            "sessionTypes",
            "sessionInstances",
            "sessionFilter",
            "sidebar",
            "newChat",
            "notifications",
            "conversationNaming",
            "promptOptimization",
        ],
    ) || !value["conversationWidth"]
        .as_u64()
        .is_some_and(|width| (320..=3840).contains(&width))
        || !value["projectThreadLimit"]
            .as_u64()
            .is_some_and(|limit| [5, 10, 20, 50].contains(&limit))
        || !matches!(value["sendShortcut"].as_str(), Some("ctrl_enter" | "enter"))
        || !matches!(value["sessionSendMode"].as_str(), Some("queue" | "steer"))
    {
        return Err(invalid());
    }
    for key in ["sessionTypes", "sessionInstances"] {
        if key == "sessionInstances" && value[key].is_null() {
            continue;
        }
        if !value[key].as_object().is_some_and(|entries| {
            entries.len() <= 128
                && entries.iter().all(|(id, value)| {
                    elves_core::is_ascii_token(id, 160, true, b":-_") && value.is_boolean()
                })
        }) {
            return Err(invalid());
        }
    }
    let filter = &value["sessionFilter"];
    super::conversation_naming::validate(&value["conversationNaming"], false)?;
    super::prompt_optimization::validate_settings(&value["promptOptimization"], false)?;
    if filter != "all"
        && !filter.as_array().is_some_and(|ids| {
            !ids.is_empty()
                && ids.len() <= 128
                && ids.iter().all(|id| {
                    id.as_str()
                        .is_some_and(|id| elves_core::is_ascii_token(id, 160, true, b":-_"))
                })
        })
    {
        return Err(invalid());
    }
    let sidebar = &value["sidebar"];
    if !exact_keys(
        sidebar,
        &[
            "mode",
            "chats",
            "projects",
            "pinned",
            "showPinned",
            "prioritySort",
        ],
    ) || !(sidebar["mode"].is_null()
        || ["project", "list"]
            .iter()
            .any(|mode| sidebar["mode"] == *mode))
        || !["chats", "projects", "pinned"].iter().all(|key| {
            sidebar[key].is_null()
                || ["manual", "updated_at"]
                    .iter()
                    .any(|mode| sidebar[key] == *mode)
        })
        || !sidebar["showPinned"].is_boolean()
        || !["default", "status"]
            .iter()
            .any(|mode| sidebar["prioritySort"] == *mode)
    {
        return Err(invalid());
    }
    if !value["newChat"].as_object().is_some_and(|instances| {
        instances.len() <= 128
            && instances.iter().all(|(id, choice)| {
                elves_core::is_ascii_token(id, 160, true, b":-_")
                    && choice.as_object().is_some_and(|fields| {
                        fields.len() <= 3
                            && fields.iter().all(|(key, value)| match key.as_str() {
                                "model" => valid_text(value, 200),
                                "reasoningEffort" => valid_text(value, 32),
                                "permissionMode" => {
                                    value == ""
                                        || permissions::validate_mode(
                                            id.split(':').next().unwrap_or(""),
                                            value,
                                        )
                                        .is_ok()
                                }
                                _ => false,
                            })
                    })
            })
    }) {
        return Err(invalid());
    }
    if !exact_keys(
        &value["notifications"],
        &["enabled", "approval", "question", "completed", "failed"],
    ) || !value["notifications"]
        .as_object()
        .unwrap()
        .values()
        .all(Value::is_boolean)
        || value["notifications"]["failed"] != false
    {
        return Err(invalid());
    }
    Ok(())
}

fn leaves(
    value: &Value,
    path: &mut Vec<String>,
    result: &mut Vec<(Vec<String>, Value)>,
) -> Result<(), ApiError> {
    if path.len() > 4 || result.len() >= 1024 {
        return Err(ApiError::new(400, "共享设置结构过深或字段过多"));
    }
    if let Some(object) = value.as_object().filter(|object| !object.is_empty()) {
        for (key, value) in object {
            path.push(key.clone());
            leaves(value, path, result)?;
            path.pop();
        }
    } else {
        result.push((path.clone(), value.clone()));
    }
    Ok(())
}

fn at<'a>(value: &'a Value, path: &[String]) -> Option<&'a Value> {
    path.iter()
        .try_fold(value, |value, key| value.as_object()?.get(key))
}

fn put(value: &mut Value, path: &[String], replacement: Value) {
    if path.len() == 3
        && path[0] == "newChat"
        && matches!(
            path[2].as_str(),
            "model" | "reasoningEffort" | "permissionMode"
        )
        && replacement.is_null()
    {
        if let Some(choice_map) = value
            .as_object_mut()
            .and_then(|root| root.get_mut("newChat"))
            .and_then(Value::as_object_mut)
            .and_then(|instances| instances.get_mut(&path[1]))
            .and_then(Value::as_object_mut)
        {
            choice_map.remove(&path[2]);
        }
        return;
    }
    if path.is_empty() {
        *value = replacement;
        return;
    }
    if !value.is_object() {
        *value = Value::Object(serde_json::Map::new());
    }
    if let Some(map) = value.as_object_mut() {
        let entry = map.entry(path[0].clone()).or_insert(Value::Null);
        put(entry, &path[1..], replacement);
    }
}

fn effective(values: &Value) -> Result<Value, ApiError> {
    if !values.is_object() {
        return Err(ApiError::new(422, "共享设置文件格式无效，未覆盖原文件"));
    }
    let mut result = defaults();
    let mut fields = vec![];
    leaves(values, &mut vec![], &mut fields)?;
    for (path, value) in fields {
        if !path.is_empty() {
            put(&mut result, &path, value);
        }
    }
    // 用户确认方案 A：命名更新改为事件边界自动托管，移除消息数/字数与更早的压缩轮次阈值；
    // 读取历史共享设置时静默忽略旧字段，保留原开关、实例、模型、长度上限与自定义提示词。
    if let Some(naming) = result["conversationNaming"].as_object_mut() {
        naming.remove("refreshEveryTurns");
        naming.remove("refreshEveryMessages");
        naming.remove("refreshAfterChars");
    }
    if [
        super::conversation_naming::PREVIOUS_DEFAULT_PROMPT,
        super::conversation_naming::PREVIOUS_TASK_PROMPT,
        super::conversation_naming::PREVIOUS_LOW_FREQ_PROMPT,
        super::conversation_naming::PREVIOUS_BOUNDARY_PROMPT,
    ]
    .iter()
    .any(|prompt| result["conversationNaming"]["systemPrompt"] == *prompt)
    {
        result["conversationNaming"]["systemPrompt"] =
            json!(super::conversation_naming::DEFAULT_PROMPT);
    }
    if let Ok(normalized) =
        super::prompt_optimization::validate_settings(&result["promptOptimization"], false)
        && let Ok(encoded) = serde_json::to_value(&normalized)
    {
        result["promptOptimization"] = encoded;
    }
    validate(&result)?;
    Ok(result)
}

pub(super) struct SharedSettings {
    directory: PathBuf,
    serial: Mutex<()>,
    epoch: String,
    instance_revision: AtomicU64,
    mcp_revision: AtomicU64,
    skills_revision: AtomicU64,
}

impl SharedSettings {
    pub fn new(directory: &std::path::Path) -> Self {
        Self {
            directory: directory.into(),
            serial: Mutex::new(()),
            epoch: uuid::Uuid::new_v4().to_string(),
            instance_revision: AtomicU64::new(0),
            mcp_revision: AtomicU64::new(0),
            skills_revision: AtomicU64::new(0),
        }
    }

    fn read(&self) -> Result<(Document, String), ApiError> {
        let database =
            crate::storage::Database::open(&self.directory).map_err(super::authorization_error)?;
        let value = database
            .read(crate::storage::Domain::SharedSettings)
            .map_err(super::authorization_error)?;
        let file_revision =
            crate::storage::revision(value.as_ref()).map_err(super::authorization_error)?;
        let document: Document = value
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| ApiError::new(422, "共享设置格式无效，未覆盖数据库"))?
            .unwrap_or_default();
        if document.revision > MAX_REVISION {
            return Err(ApiError::new(422, "共享设置版本超出客户端可精确表示的范围"));
        }
        effective(&document.values)?;
        Ok((document, file_revision))
    }

    fn view(&self, document: &Document) -> Result<Value, ApiError> {
        Ok(
            json!({"revision":document.revision,"settings":effective(&document.values)?,"stored":document.values,
            "epoch":self.epoch,"instanceRevision":self.instance_revision.load(Ordering::Acquire)}),
        )
    }

    pub async fn snapshot(&self) -> Result<Value, ApiError> {
        let _serial = self.serial.lock().await;
        self.view(&self.read()?.0)
    }

    /// 读取共享设置中指定前缀（如 `"antigravity:"`、`"claude:"`）下显式启用的实例标识列表
    /// （供 Harness 启动期纯只读会话发现预热、空闲错峰模型目录预热及自动更新复用）。
    /// 仅返回 `sessionInstances` 中显式为 `true` 的项（默认未开启的实例不视为已启用），并按字典序排序。
    pub async fn enabled_instance_ids_with_prefix(&self, prefix: &str) -> Vec<String> {
        let _serial = self.serial.lock().await;
        let Ok((document, _)) = self.read() else {
            return Vec::new();
        };
        let Ok(settings) = effective(&document.values) else {
            return Vec::new();
        };
        let mut ids: Vec<String> = settings["sessionInstances"]
            .as_object()
            .into_iter()
            .flat_map(|entries| entries.iter())
            .filter_map(|(id, enabled)| {
                (id.starts_with(prefix) && enabled.as_bool() == Some(true)).then(|| id.clone())
            })
            .collect();
        ids.sort();
        ids
    }

    pub fn instance_version(&self) -> (&str, u64) {
        // 用户要求保存后不重复加载；回执携带同一服务的原生设置版本，用于识别随后到达的同版本通知。
        (&self.epoch, self.instance_revision.load(Ordering::Acquire))
    }

    pub fn instance_changed(&self, controller: &HarnessController, instance: &str) {
        self.publish_instance_change_inner(controller, instance, None, true);
    }

    /// 实例认证状态或账号身份（首次登录、退出登录、切换账号、订阅等级变更或账号/API 模式切换）发生实质变化时广播：
    /// 递增 `instance_revision` 并显式置 `modelCatalogChanged: true` 与 `skillCatalogChanged: true`，
    /// 驱逐登录前缓存的未认证模型快照、Fast 可用性、错误退避及账号关联的云端 Skills 目录。
    pub fn instance_auth_changed(&self, controller: &HarnessController, instance: &str) {
        self.publish_instance_change(controller, instance, Some((true, true, false)));
    }

    /// 跨实例统一 MCP 写入完成后定向广播，使用独立 mcp_revision，绝不递增 instance_revision，
    /// 避免后续 /api/session 轮询误触发模型与 Skills 目录全量重探。
    pub fn mcp_settings_changed(&self, controller: &HarnessController) {
        // 同步温和 Draining AGY 旧共享宿主（不打断运行中会话），使新会话/分叉加载最新 MCP。
        controller.engines.antigravity().notify_mcp_changed();
        let revision = self.mcp_revision.fetch_add(1, Ordering::AcqRel) + 1;
        controller.publish_event(json!({
            "method": "remote/settingsChanged",
            "params": {
                "kind": "mcp",
                "epoch": self.epoch,
                "mcpRevision": revision
            }
        }));
    }

    /// 跨实例统一 Skills 写入完成后定向广播，使用独立 skills_revision 触发输入区 `/` 目录与 Skills 页刷新，
    /// 绝不递增 instance_revision，避免误触发无关模型目录全量重探。
    pub fn skills_settings_changed(&self, controller: &HarnessController) {
        let revision = self.skills_revision.fetch_add(1, Ordering::AcqRel) + 1;
        controller.publish_event(json!({
            "method": "remote/settingsChanged",
            "params": {
                "kind": "skills",
                "epoch": self.epoch,
                "skillsRevision": revision
            }
        }));
    }

    pub fn instance_settings_changed(
        &self,
        controller: &HarnessController,
        instance: &str,
        changes: &Value,
    ) {
        // 用户要求常规设置不重复探测模型与 Skills；只传目录影响标记，不在事件中传播原生配置值。
        // 新增会影响目录的设置时须同步此列表；其他原生更新入口继续用 instance_changed 完整撤销缓存。
        let changed = |keys: &[&str]| keys.iter().any(|key| changes.get(*key).is_some());
        let models = changed(&[
            "model",
            "reasoningEffort",
            "effortLevel",
            "ultraReasoningEnabled",
            "defaultServiceTier",
            "hiddenModelIds",
            "apiSettings",
            "instanceApiSettings",
        ]);
        let skills = changed(&[
            "skill",
            "syncClaudeAiSkills",
            "syncClaudeAiPlugins",
            "disableBundledSkills",
        ]);
        self.publish_instance_change(
            controller,
            instance,
            Some((models, skills, changes.get("instructions").is_some())),
        );
    }

    fn publish_instance_change(
        &self,
        controller: &HarnessController,
        instance: &str,
        catalogs: Option<(bool, bool, bool)>,
    ) {
        self.publish_instance_change_inner(controller, instance, catalogs, false);
    }

    fn publish_instance_change_inner(
        &self,
        controller: &HarnessController,
        instance: &str,
        catalogs: Option<(bool, bool, bool)>,
        runtime_changed: bool,
    ) {
        let revision = self.instance_revision.fetch_add(1, Ordering::AcqRel) + 1;
        let mut params = json!({
            "kind":"instance","instanceId":instance,"epoch":self.epoch,"instanceRevision":revision
        });
        if runtime_changed {
            params["runtimeChanged"] = json!(true);
        }
        if let Some((models, skills, instructions)) = catalogs {
            params["modelCatalogChanged"] = json!(models);
            params["skillCatalogChanged"] = json!(skills);
            params["instructionsChanged"] = json!(instructions);
        }
        controller.publish_event(json!({"method":"remote/settingsChanged","params":params}));
    }

    pub(crate) async fn update(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> Result<Value, ApiError> {
        // 必须在执行任何外部实例/环境探测前完成鉴权与动态只读核验，防止撤销令牌或只读态先触发环境扫描或误返回 400/409。
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        let patch = &payload["patch"];
        if patch["conversationNaming"]
            .get("refreshEveryTurns")
            .is_some()
            || patch["conversationNaming"]
                .get("refreshEveryMessages")
                .is_some()
            || patch["conversationNaming"]
                .get("refreshAfterChars")
                .is_some()
        {
            return Err(ApiError::new(
                409,
                "命名更新触发方式已升级，请刷新设置页后重新保存",
            ));
        }
        if !patch.as_object().is_some_and(|object| !object.is_empty())
            || serde_json::to_vec(patch).unwrap().len() > MAX_BYTES
        {
            return Err(ApiError::new(400, "共享设置修改内容无效或超过 256 KiB"));
        }
        let initialize = payload["operation"] == "initialize";
        if !initialize && payload["operation"] != "save" {
            return Err(ApiError::new(400, "共享设置操作无效"));
        }
        let expected = payload["expectedRevision"]
            .as_u64()
            .ok_or_else(|| ApiError::new(400, "缺少共享设置版本"))?;
        // 若本次显式保存提示词优化设置，在持锁前先解析目标实例（patch 显式提供或沿用当前已存实例）并核对可用性，
        // 避免在 serial 锁内等待环境探测，也防止旧实例失效后仅改 model/style 绕过可用性检查；
        // 持锁后会复核合并后的最终 instanceId 仍与此处验证值一致，彻底闭合 TOCTOU 窗口。
        let mut verified_opt_instance: Option<String> = None;
        if !initialize && let Some(opt_patch) = patch.get("promptOptimization") {
            let opt_obj = opt_patch
                .as_object()
                .ok_or_else(|| ApiError::new(400, "提示词优化设置字段无效"))?;
            let target_instance = if let Some(raw_id) = opt_obj.get("instanceId") {
                raw_id
                    .as_str()
                    .map(|s| s.trim().to_owned())
                    .ok_or_else(|| ApiError::new(400, "提示词优化仅支持 Codex 或 Claude 实例"))?
            } else {
                let current_snap = self.snapshot().await?;
                current_snap["settings"]["promptOptimization"]["instanceId"]
                    .as_str()
                    .unwrap_or(super::prompt_optimization::DEFAULT_INSTANCE_ID)
                    .to_owned()
            };
            super::prompt_optimization::resolve_target_engine(
                &authorization.controller,
                &target_instance,
            )
            .await?;
            verified_opt_instance = Some(target_instance);
        }
        // 若本次显式保存会话命名设置且启用 Claude 实例，持锁前核对目标 Claude 确为 API 接入模式（禁止账号登录方式），
        // 避免在 serial 锁内等待环境探测，持锁后复核 instanceId 防 TOCTOU。
        let mut verified_naming_claude: Option<String> = None;
        if !initialize && let Some(naming_patch) = patch.get("conversationNaming") {
            let naming_obj = naming_patch
                .as_object()
                .ok_or_else(|| ApiError::new(400, "会话命名设置字段无效"))?;
            let current_snap = self.snapshot().await?;
            let effective_enabled = naming_obj
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| {
                    current_snap["settings"]["conversationNaming"]["enabled"]
                        .as_bool()
                        .unwrap_or(false)
                });
            let effective_instance = naming_obj
                .get("instanceId")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    current_snap["settings"]["conversationNaming"]["instanceId"]
                        .as_str()
                        .unwrap_or("codex:local")
                        .to_owned()
                });
            if effective_enabled && effective_instance.starts_with("claude:") {
                super::conversation_naming::ensure_naming_instance_supported(
                    &authorization.controller,
                    &effective_instance,
                )
                .await?;
                verified_naming_claude = Some(effective_instance);
            }
        }
        // 命名配置保存与最终标题写回互斥；锁顺序固定为配置锁、共享文件锁，保存完成后不再落入旧配置结果。
        let _naming_configuration = if patch.get("conversationNaming").is_some() {
            Some(
                authorization
                    .controller
                    .engines
                    .conversation_naming()
                    .configuration
                    .write()
                    .await,
            )
        } else {
            None
        };
        let _serial = self.serial.lock().await;
        let (mut document, file_revision) = self.read()?;
        let current = effective(&document.values)?;
        let mut changes = vec![];
        leaves(patch, &mut vec![], &mut changes)?;
        // 用户要求命名实例与模型关联：即使两端选择同名模型，旧端也不能把另一实例的模型合并进新实例。
        let naming_target_patch = changes.iter().any(|(path, _)| {
            path.first().is_some_and(|key| key == "conversationNaming")
                && path
                    .get(1)
                    .is_some_and(|key| matches!(key.as_str(), "instanceId" | "model"))
        });
        let naming_target_conflict = naming_target_patch
            && ["instanceId", "model"].iter().any(|key| {
                payload["base"]["conversationNaming"][*key] != current["conversationNaming"][*key]
            });
        // 提示词优化的实例、模型与思考深度成组关联：防止旧端基于旧版本把另一实例的模型或档位并入新实例。
        let prompt_opt_target_patch = changes.iter().any(|(path, _)| {
            path.first().is_some_and(|key| key == "promptOptimization")
                && path.get(1).is_some_and(|key| {
                    matches!(key.as_str(), "instanceId" | "model" | "reasoningEffort")
                })
        });
        let prompt_opt_target_conflict = prompt_opt_target_patch
            && ["instanceId", "model", "reasoningEffort"]
                .iter()
                .any(|key| {
                    payload["base"]["promptOptimization"][*key]
                        != current["promptOptimization"][*key]
                });
        // 多端仅提交显式修改的叶子字段；旧版本可合并不冲突字段，同一字段被其他端修改时返回冲突，不自动覆盖。
        if expected > document.revision
            || !initialize
                && expected != document.revision
                && (naming_target_conflict
                    || prompt_opt_target_conflict
                    || changes
                        .iter()
                        .any(|(path, _)| at(&payload["base"], path) != at(&current, path)))
        {
            return Err(ApiError::new(
                409,
                "设置已在其他客户端更新，请重新读取后再修改",
            ));
        }
        let before = document.values.clone();
        for (path, value) in changes {
            // 空实例映射表示明确关闭全部；模型和等级按实例成对迁移，不能被后来客户端的旧值拆散；
            // promptOptimization 同样作为原子配置组保护，避免 initialize 把另一实例的思考深度混入已有配置。
            let group_initialized = initialize
                && (matches!(
                    path.first().map(String::as_str),
                    Some("sessionInstances" | "notifications" | "promptOptimization")
                ) && before.get(&path[0]).is_some()
                    || path.first().is_some_and(|key| key == "newChat")
                        && (path.len() > 1 && at(&before, &path[..2]).is_some()
                            || before["newChat"]
                                .as_object()
                                .is_some_and(|values| values.is_empty())));
            if !group_initialized && (!initialize || at(&before, &path).is_none()) {
                put(&mut document.values, &path, value);
            }
        }
        let next_effective = effective(&document.values)?;
        if !initialize && patch.get("conversationNaming").is_some() {
            // 显式保存会话命名配置时拒绝启用 Antigravity 或 Claude 账号登录命名引擎（读取历史存档允许通过以防升级锁死）。
            let validated_naming =
                super::conversation_naming::validate(&next_effective["conversationNaming"], true)?;
            if validated_naming.enabled
                && validated_naming.instance_id.starts_with("claude:")
                && verified_naming_claude.as_deref() != Some(validated_naming.instance_id.as_str())
            {
                return Err(ApiError::new(
                    409,
                    "设置已在其他客户端更新，请重新读取后再修改",
                ));
            }
        }
        if !initialize && patch.get("promptOptimization").is_some() {
            // 用户要求保存提示词优化设置时必须显式选定非空模型，并同步落盘规范化后的字段值。
            let normalized = super::prompt_optimization::validate_settings(
                &next_effective["promptOptimization"],
                true,
            )?;
            if let Some(verified) = verified_opt_instance.as_deref()
                && normalized.instance_id != verified
            {
                return Err(ApiError::new(
                    409,
                    "设置已在其他客户端更新，请重新读取后再修改",
                ));
            }
            if let Some(opt_obj) = document
                .values
                .get_mut("promptOptimization")
                .and_then(Value::as_object_mut)
            {
                if opt_obj.contains_key("instanceId") {
                    opt_obj.insert("instanceId".into(), json!(normalized.instance_id));
                }
                if opt_obj.contains_key("model") {
                    opt_obj.insert("model".into(), json!(normalized.model));
                }
                if opt_obj.contains_key("reasoningEffort") {
                    opt_obj.insert("reasoningEffort".into(), json!(normalized.reasoning_effort));
                }
                if opt_obj.contains_key("style") {
                    opt_obj.insert("style".into(), json!(normalized.style));
                }
            }
        }
        if document.values != before {
            // 网页与 Android 共用整数版本；保持在 JavaScript 可精确表示的 53 位范围内。
            document.revision = document
                .revision
                .checked_add(1)
                .filter(|revision| *revision <= MAX_REVISION)
                .ok_or_else(|| ApiError::new(409, "共享设置版本已达上限"))?;
            let output = serde_json::to_string(&document).unwrap();
            if output.len() > MAX_BYTES {
                return Err(ApiError::new(413, "共享设置超过 256 KiB"));
            }
            let permit = authorization
                .prepare_dispatch()
                .await
                .map_err(super::authorization_error)?;
            permit
                .commit(|| {
                    crate::storage::Database::open(&self.directory)?.write_checked(
                        crate::storage::Domain::SharedSettings,
                        serde_json::to_value(&document)?,
                        Some(file_revision),
                    )
                })
                .map_err(super::authorization_error)?;
            authorization
                .controller
                .publish_event(json!({"method":"remote/settingsChanged",
                "params":{"kind":"preferences","epoch":self.epoch,"revision":document.revision}}));
        }
        authorization
            .check()
            .await
            .map_err(super::authorization_error)?;
        self.view(&document)
    }
}

pub(super) async fn read_value(state: &WebState, device: crate::Device) -> Result<Value, ApiError> {
    let authorization = state.controller.authorization(device, None);
    let snapshot = state
        .controller
        .engines
        .shared_settings()
        .snapshot()
        .await?;
    authorization
        .check()
        .await
        .map_err(super::authorization_error)?;
    Ok(json!({"ok":true,"snapshot":snapshot}))
}

pub(super) async fn read(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    let value = read_value(&state, device).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response())
}

pub(super) async fn write(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> Result<Response, ApiError> {
    let device = super::authorized(&state, &headers).await?;
    if state.settings.read_only {
        return Err(ApiError::new(403, "当前为只读访问"));
    }
    let authorization = state
        .controller
        .authorization(device, Some("setSharedSettings"));
    let snapshot = state
        .controller
        .engines
        .shared_settings()
        .update(&payload, &authorization)
        .await?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({"ok":true,"snapshot":snapshot})),
    )
        .into_response())
}

#[cfg(test)]
mod shared_settings_development {
    use super::*;

    #[test]
    fn conversation_naming_legacy_interval_uses_new_defaults_and_keeps_explicit_values() {
        let old = effective(&json!({"conversationNaming":{
            "enabled":true,"instanceId":"codex:local","model":"fixture",
            "refreshEveryTurns":50,"refreshEveryMessages":30,"refreshAfterChars":8000,
            "systemPrompt":"自定义提示词"
        }}))
        .unwrap();
        assert_eq!(old["conversationNaming"]["enabled"], true);
        assert_eq!(old["conversationNaming"]["refreshEnabled"], true);
        assert_eq!(old["conversationNaming"]["systemPrompt"], "自定义提示词");
        assert!(old["conversationNaming"].get("refreshEveryTurns").is_none());
        assert!(
            old["conversationNaming"]
                .get("refreshEveryMessages")
                .is_none()
        );
        assert!(old["conversationNaming"].get("refreshAfterChars").is_none());
        for previous_default in [
            crate::conversation_naming::PREVIOUS_LOW_FREQ_PROMPT,
            crate::conversation_naming::PREVIOUS_BOUNDARY_PROMPT,
        ] {
            let upgraded_prompt = effective(&json!({"conversationNaming":{
                "systemPrompt": previous_default
            }}))
            .unwrap();
            assert_eq!(
                upgraded_prompt["conversationNaming"]["systemPrompt"],
                crate::conversation_naming::DEFAULT_PROMPT
            );
        }
    }

    async fn fixture() -> (tempfile::TempDir, HarnessAuthorization) {
        let (directory, auth) = super::super::tests::service_dispatch_fixture().await;
        let authorization = auth
            .controller
            .authorization(auth.device.clone(), Some("setSharedSettings"));
        (directory, authorization)
    }

    #[tokio::test]
    async fn shared_settings_development_merge_independent_client_fields_and_persist() {
        let (directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        let a = settings.snapshot().await.unwrap();
        let first = settings
            .update(
                &json!({"operation":"save","expectedRevision":a["revision"],
            "base":a["settings"],"patch":{"conversationWidth":1100}}),
                &auth,
            )
            .await
            .unwrap();
        let second = settings
            .update(
                &json!({"operation":"save","expectedRevision":a["revision"],
            "base":a["settings"],"patch":{"projectThreadLimit":20}}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(first["settings"]["conversationWidth"], 1100);
        assert_eq!(second["settings"]["conversationWidth"], 1100);
        assert_eq!(second["settings"]["projectThreadLimit"], 20);
        let reopened = SharedSettings::new(directory.path())
            .snapshot()
            .await
            .unwrap();
        assert_eq!(reopened["settings"], second["settings"]);
        assert_eq!(reopened["revision"], 2);
    }

    #[tokio::test]
    async fn shared_settings_development_conflicting_field_does_not_overwrite() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        let a = settings.snapshot().await.unwrap();
        settings
            .update(
                &json!({"operation":"save","expectedRevision":0,"base":a["settings"],
            "patch":{"conversationWidth":1100}}),
                &auth,
            )
            .await
            .unwrap();
        let failure = settings
            .update(
                &json!({"operation":"save","expectedRevision":0,"base":a["settings"],
            "patch":{"conversationWidth":2000}}),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(failure.status_code(), 409);
        assert_eq!(
            settings.snapshot().await.unwrap()["settings"]["conversationWidth"],
            1100
        );
    }

    #[tokio::test]
    async fn shared_settings_development_naming_is_global_and_keeps_field_conflicts() {
        let (directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        let initial = settings.snapshot().await.unwrap();
        let first = settings.update(&json!({"operation":"save","expectedRevision":0,"base":initial["settings"],
            "patch":{"conversationNaming":{"enabled":true,"instanceId":"codex:wsl:fixture","model":"fixture-model"}}}),&auth).await.unwrap();
        let second = settings
            .update(
                &json!({"operation":"save","expectedRevision":0,"base":initial["settings"],
            "patch":{"conversationNaming":{"maxTitleChars":48}}}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(
            second["settings"]["conversationNaming"]["instanceId"],
            "codex:wsl:fixture"
        );
        assert_eq!(
            second["settings"]["conversationNaming"]["model"],
            "fixture-model"
        );
        assert_eq!(
            second["settings"]["conversationNaming"]["maxTitleChars"],
            48
        );
        let conflict = settings
            .update(
                &json!({"operation":"save","expectedRevision":0,"base":initial["settings"],
            "patch":{"conversationNaming":{"model":"stale-model"}}}),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(conflict.status_code(), 409);
        let moved = settings
            .update(
                &json!({"operation":"save","expectedRevision":second["revision"],
            "base":second["settings"],"patch":{"conversationNaming":{"instanceId":"codex:local"}}}),
                &auth,
            )
            .await
            .unwrap();
        let stale_model = settings.update(&json!({"operation":"save","expectedRevision":second["revision"],
            "base":second["settings"],"patch":{"conversationNaming":{"model":"model-from-old-instance"}}}),&auth).await.unwrap_err();
        assert_eq!(stale_model.status_code(), 409);
        let reopened = SharedSettings::new(directory.path())
            .snapshot()
            .await
            .unwrap();
        assert_eq!(
            reopened["settings"]["conversationNaming"],
            moved["settings"]["conversationNaming"]
        );
        assert!(
            first["settings"]["conversationNaming"]
                .get("refreshEveryMessages")
                .is_none()
        );
        assert!(
            first["settings"]["conversationNaming"]
                .get("refreshAfterChars")
                .is_none()
        );
    }

    #[tokio::test]
    async fn shared_settings_development_initialization_only_fills_missing_fields() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        settings
            .update(
                &json!({"operation":"initialize","expectedRevision":0,
            "patch":{"conversationWidth":1100,"sidebar":{"mode":"list"}}}),
                &auth,
            )
            .await
            .unwrap();
        let value = settings
            .update(
                &json!({"operation":"initialize","expectedRevision":0,
            "patch":{"conversationWidth":2000,"sidebar":{"mode":"project","showPinned":true}}}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(value["settings"]["conversationWidth"], 1100);
        assert_eq!(value["settings"]["sidebar"]["mode"], "list");
        assert_eq!(value["settings"]["sidebar"]["showPinned"], true);
    }

    #[tokio::test]
    async fn shared_settings_development_migration_preserves_empty_instances_and_model_pair() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        settings
            .update(
                &json!({"operation":"save","expectedRevision":0,"patch":{
            "sessionInstances":{},"newChat":{"codex:local":{"model":"new-model"}}}}),
                &auth,
            )
            .await
            .unwrap();
        let value = settings
            .update(
                &json!({"operation":"initialize","expectedRevision":0,"patch":{
            "sessionInstances":{"codex:local":true},"newChat":{"codex:local":{
                "model":"old-model","reasoningEffort":"ultra"}}}}),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(value["settings"]["sessionInstances"], json!({}));
        assert_eq!(
            value["settings"]["newChat"]["codex:local"]["model"],
            "new-model"
        );
        assert!(value["settings"]["newChat"]["codex:local"]["reasoningEffort"].is_null());

        // 支持对 newChat.<instanceId>.permissionMode 传 null 清除单字段新建记忆且保留同实例 model
        let saved_perm = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": value["revision"],
                    "patch": {
                        "newChat": {
                            "codex:local": { "permissionMode": "full-access" }
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(
            saved_perm["settings"]["newChat"]["codex:local"]["permissionMode"],
            "full-access"
        );
        let cleared_perm = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": saved_perm["revision"],
                    "patch": {
                        "newChat": {
                            "codex:local": { "permissionMode": null }
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert!(
            cleared_perm["settings"]["newChat"]["codex:local"]["permissionMode"].is_null(),
            "传 null 应清除 newChat.<instanceId>.permissionMode 且不报 400"
        );
        assert_eq!(
            cleared_perm["settings"]["newChat"]["codex:local"]["model"], "new-model",
            "清除单字段权限记忆不得丢失同实例已记的 model"
        );
    }

    #[tokio::test]
    async fn shared_settings_development_reject_appearance_unknown_fields_and_invalid_choices() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        for patch in [
            json!({"fontSize":18}),
            json!({"conversationWidth":10}),
            json!({"notifications":{"failed":true}}),
            json!({"sessionInstances":{"bad/path":true}}),
            json!({"newChat":{"codex:local":{"permissionMode":"bypassPermissions"}}}),
        ] {
            assert!(
                settings
                    .update(
                        &json!({"operation":"save","expectedRevision":0,"patch":patch}),
                        &auth
                    )
                    .await
                    .is_err()
            );
        }
        assert_eq!(settings.snapshot().await.unwrap()["revision"], 0);
    }

    #[tokio::test]
    async fn shared_settings_development_readonly_policy_stops_writes() {
        let (_directory, auth) = fixture().await;
        auth.controller
            .publish_access_policy(&super::super::RemoteAccessSettings {
                enabled: true,
                read_only: true,
                ..Default::default()
            });
        let failure = auth
            .controller
            .engines
            .shared_settings()
            .update(
                &json!({"operation":"save",
            "expectedRevision":0,"patch":{"projectThreadLimit":50}}),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(failure.status_code(), 403);
        assert_eq!(
            auth.controller
                .engines
                .shared_settings()
                .snapshot()
                .await
                .unwrap()["revision"],
            0
        );
    }

    #[tokio::test]
    async fn instance_api_settings_change_marks_model_catalog_without_leaking_credentials() {
        let (_directory, auth) = fixture().await;
        let mut events = auth.controller.tunnel.subscribe_events();
        for payload in [
            json!({"apiSettings": {"url": "https://gateway.example.com", "key": "sk-secret-must-not-leak"}}),
            json!({"instanceApiSettings": true}),
        ] {
            auth.controller
                .engines
                .shared_settings()
                .instance_settings_changed(&auth.controller, "claude:wsl:test", &payload);
            let event = events.recv().await.unwrap();
            assert_eq!(event["method"], "remote/settingsChanged");
            assert_eq!(event["params"]["kind"], "instance");
            assert_eq!(event["params"]["instanceId"], "claude:wsl:test");
            assert_eq!(event["params"]["modelCatalogChanged"], true);
            assert_eq!(event["params"]["skillCatalogChanged"], false);
            assert!(!event.to_string().contains("sk-secret-must-not-leak"));
        }
    }

    #[tokio::test]
    async fn enabled_instance_ids_with_prefix_filters_only_explicitly_enabled_antigravity() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        assert!(
            settings
                .enabled_instance_ids_with_prefix("antigravity:")
                .await
                .is_empty(),
            "默认 sessionInstances=null 时不得把任何 Antigravity 实例视为已启用"
        );
        settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": 0,
                    "patch": {
                        "sessionInstances": {
                            "codex:local": true,
                            "claude:wsl:demo": true,
                            "antigravity:wsl:disabled": false,
                            "antigravity:wsl:enabled": true,
                            "antigravity:local": true
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(
            settings
                .enabled_instance_ids_with_prefix("antigravity:")
                .await,
            vec![
                "antigravity:local".to_owned(),
                "antigravity:wsl:enabled".to_owned(),
            ]
        );
    }

    #[tokio::test]
    async fn prompt_optimization_shares_settings_enforces_target_conflicts_and_supports_256kib() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        let initial = settings.snapshot().await.unwrap();
        assert_eq!(
            initial["settings"]["promptOptimization"]["instanceId"],
            "codex:local"
        );
        assert_eq!(initial["settings"]["promptOptimization"]["model"], "");

        // 1) 空模型或 Antigravity 实例在 save 时被拒绝
        let empty_model = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {"promptOptimization": {"style": "coding"}}
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(empty_model.status_code(), 400);

        let agy_rejected = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {"promptOptimization": {"instanceId": "antigravity:local", "model": "gemini-4"}}
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(agy_rejected.status_code(), 400);

        // 2) 合法 Codex 配置可保存，且无关字段可基于旧修订合并，目标组(instanceId/model/reasoningEffort)冲突返回 409
        let first = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {
                        "promptOptimization": {
                            "instanceId": "codex:local",
                            "model": "gpt-5.4",
                            "reasoningEffort": "high"
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(first["settings"]["promptOptimization"]["model"], "gpt-5.4");

        // 另一端基于 initial 修改 style/includeRecentContext（不冲突）应合并成功
        let merged = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {
                        "promptOptimization": {
                            "style": "coding",
                            "includeRecentContext": true
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(merged["settings"]["promptOptimization"]["model"], "gpt-5.4");
        assert_eq!(merged["settings"]["promptOptimization"]["style"], "coding");
        assert_eq!(
            merged["settings"]["promptOptimization"]["includeRecentContext"],
            true
        );

        // 旧端修改同组 reasoningEffort 必须触发 409 冲突
        let conflict = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {"promptOptimization": {"reasoningEffort": "low"}}
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(conflict.status_code(), 409);

        // 3) 3 份各 10,000 中文字符（约 90 KiB UTF-8，超过旧 64 KiB 上限）应可在 256 KiB 新上限内正常保存
        let long_cn = "优".repeat(10_000);
        let saved_large = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": merged["revision"],
                    "base": merged["settings"],
                    "patch": {
                        "promptOptimization": {
                            "prompts": {
                                "concise": long_cn,
                                "structured": long_cn,
                                "coding": long_cn
                            }
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(
            saved_large["settings"]["promptOptimization"]["prompts"]["coding"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            10_000
        );

        // 4) 历史已存 enabled && antigravity:* 命名配置必须可读且允许用户切回 Codex 自救，但新保存必须拒绝
        let legacy_agy_doc = json!({
            "revision": 10,
            "values": {
                "conversationNaming": {
                    "enabled": true,
                    "instanceId": "antigravity:local",
                    "model": "gemini-4-neon"
                }
            }
        });
        assert!(validate_storage(&legacy_agy_doc).is_ok());
        crate::storage::test_write(
            _directory.path(),
            crate::storage::Domain::SharedSettings,
            &serde_json::to_vec(&legacy_agy_doc).unwrap(),
        )
        .unwrap();
        let recovered_snap = settings.snapshot().await.unwrap();
        assert_eq!(
            recovered_snap["settings"]["conversationNaming"]["instanceId"],
            "antigravity:local"
        );
        // 试图继续以 antigravity:* 启用保存被拒绝（400）
        let agy_naming_err = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": recovered_snap["revision"],
                    "base": recovered_snap["settings"],
                    "patch": {"conversationNaming": {"maxTitleChars": 40}}
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(agy_naming_err.status_code(), 400);
        // 用户切回 codex:local 可正常自救保存
        let fixed_naming = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": recovered_snap["revision"],
                    "base": recovered_snap["settings"],
                    "patch": {"conversationNaming": {"instanceId": "codex:local", "model": "gpt-5.4"}}
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(
            fixed_naming["settings"]["conversationNaming"]["instanceId"],
            "codex:local"
        );
    }

    #[tokio::test]
    async fn shared_settings_sidebar_priority_sort_defaults_persists_and_validates() {
        let (directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();

        // 1) 默认值为状态优先（status），且兼容无 prioritySort 的历史存档
        let initial = settings.snapshot().await.unwrap();
        assert_eq!(initial["settings"]["sidebar"]["prioritySort"], "status");
        let legacy_doc = json!({
            "revision": 1,
            "values": {
                "sidebar": { "showPinned": true }
            }
        });
        assert!(validate_storage(&legacy_doc).is_ok());

        // 2) 保存为加入顺序（default）并重开校验持久化
        let updated = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": { "sidebar": { "prioritySort": "default" } }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(updated["settings"]["sidebar"]["prioritySort"], "default");
        let reopened = SharedSettings::new(directory.path())
            .snapshot()
            .await
            .unwrap();
        assert_eq!(reopened["settings"]["sidebar"]["prioritySort"], "default");

        // 3) 切回状态优先（status）
        let back = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": updated["revision"],
                    "base": updated["settings"],
                    "patch": { "sidebar": { "prioritySort": "status" } }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(back["settings"]["sidebar"]["prioritySort"], "status");

        // 4) 非法取值必须被拒绝且不推进 revision
        for bad in [
            json!("active"),
            json!(""),
            json!(null),
            json!(true),
            json!(1),
        ] {
            let err = settings
                .update(
                    &json!({
                        "operation": "save",
                        "expectedRevision": back["revision"],
                        "base": back["settings"],
                        "patch": { "sidebar": { "prioritySort": bad } }
                    }),
                    &auth,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status_code(), 400);
        }
        assert_eq!(
            settings.snapshot().await.unwrap()["revision"],
            back["revision"]
        );
    }

    #[tokio::test]
    async fn send_shortcut_and_session_send_mode_defaults_save_and_validate() {
        let (directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();

        // 1) 默认值保持现行习惯：Ctrl+Enter 发送（ctrl_enter）与排队方式（queue）
        let initial = settings.snapshot().await.unwrap();
        assert_eq!(initial["settings"]["sendShortcut"], "ctrl_enter");
        assert_eq!(initial["settings"]["sessionSendMode"], "queue");

        // 2) 分别增量保存两项偏好并跨重开持久化
        let updated = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {
                        "sendShortcut": "enter",
                        "sessionSendMode": "steer"
                    }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(updated["settings"]["sendShortcut"], "enter");
        assert_eq!(updated["settings"]["sessionSendMode"], "steer");

        let reopened = SharedSettings::new(directory.path())
            .snapshot()
            .await
            .unwrap();
        assert_eq!(reopened["settings"]["sendShortcut"], "enter");
        assert_eq!(reopened["settings"]["sessionSendMode"], "steer");

        // 3) 不同字段并发增量保存可合并；同字段过期基线冲突返回 409
        let branch_a = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": updated["revision"],
                    "base": updated["settings"],
                    "patch": { "sendShortcut": "ctrl_enter" }
                }),
                &auth,
            )
            .await
            .unwrap();
        let merged_b = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": updated["revision"],
                    "base": updated["settings"],
                    "patch": { "sessionSendMode": "queue" }
                }),
                &auth,
            )
            .await
            .unwrap();
        assert_eq!(merged_b["settings"]["sendShortcut"], "ctrl_enter");
        assert_eq!(merged_b["settings"]["sessionSendMode"], "queue");
        let conflict = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": branch_a["revision"],
                    "base": updated["settings"],
                    "patch": { "sessionSendMode": "steer" }
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(conflict.status_code(), 409);

        // 4) 非法枚举值必须返回 400 且不推进 revision
        for (field, bad) in [
            ("sendShortcut", json!("shift_enter")),
            ("sendShortcut", json!("")),
            ("sendShortcut", json!(null)),
            ("sessionSendMode", json!("direct")),
            ("sessionSendMode", json!("")),
            ("sessionSendMode", json!(true)),
        ] {
            let err = settings
                .update(
                    &json!({
                        "operation": "save",
                        "expectedRevision": merged_b["revision"],
                        "base": merged_b["settings"],
                        "patch": { field: bad }
                    }),
                    &auth,
                )
                .await
                .unwrap_err();
            assert_eq!(err.status_code(), 400);
        }
        assert_eq!(
            settings.snapshot().await.unwrap()["revision"],
            merged_b["revision"]
        );
    }

    #[tokio::test]
    async fn claude_account_instance_is_rejected_for_naming_and_prompt_optimization() {
        let (_directory, auth) = fixture().await;
        let settings = &auth.controller.engines.shared_settings();
        let initial = settings.snapshot().await.unwrap();

        let naming_err = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {
                        "conversationNaming": {
                            "enabled": true,
                            "instanceId": "claude:wsl:account-only",
                            "model": "claude-haiku-4-5"
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(naming_err.status_code(), 400);
        assert!(naming_err.message.contains("Claude 账号登录"));

        let opt_err = settings
            .update(
                &json!({
                    "operation": "save",
                    "expectedRevision": initial["revision"],
                    "base": initial["settings"],
                    "patch": {
                        "promptOptimization": {
                            "instanceId": "claude:wsl:account-only",
                            "model": "claude-haiku-4-5"
                        }
                    }
                }),
                &auth,
            )
            .await
            .unwrap_err();
        assert_eq!(opt_err.status_code(), 400);
        assert!(opt_err.message.contains("Claude 账号登录"));
    }

    #[tokio::test]
    async fn instance_auth_and_runtime_changes_emit_catalog_and_runtime_flags() {
        let (_directory, auth) = fixture().await;
        let mut events = auth.controller.tunnel.subscribe_events();
        let settings = auth.controller.engines.shared_settings();

        settings.instance_auth_changed(&auth.controller, "codex:local");
        let auth_event = events.recv().await.unwrap();
        assert_eq!(auth_event["method"], "remote/settingsChanged");
        assert_eq!(auth_event["params"]["kind"], "instance");
        assert_eq!(auth_event["params"]["instanceId"], "codex:local");
        assert_eq!(auth_event["params"]["modelCatalogChanged"], true);
        assert_eq!(auth_event["params"]["skillCatalogChanged"], true);
        assert_eq!(auth_event["params"]["instructionsChanged"], false);
        assert!(auth_event["params"].get("runtimeChanged").is_none());

        settings.instance_changed(&auth.controller, "codex:local");
        let runtime_event = events.recv().await.unwrap();
        assert_eq!(runtime_event["method"], "remote/settingsChanged");
        assert_eq!(runtime_event["params"]["kind"], "instance");
        assert_eq!(runtime_event["params"]["instanceId"], "codex:local");
        assert_eq!(runtime_event["params"]["runtimeChanged"], true);
        assert!(runtime_event["params"].get("modelCatalogChanged").is_none());
    }
}
