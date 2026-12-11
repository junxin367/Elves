use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use anyhow::Context;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use toml_edit::{DocumentMut, Item};

pub const PRODUCTION_DESKTOP_PORT: u16 = 45223;
// 用户要求（2026-12-11）：Debug 独立并存版默认使用 46223（本机入口）与 46222（远程入口），
// 与已安装正式版 45223 / 45222 错开端口，实现同屏双开零端口冲突。
#[cfg(not(feature = "debug-edition"))]
pub const DEFAULT_DESKTOP_PORT: u16 = PRODUCTION_DESKTOP_PORT;
#[cfg(feature = "debug-edition")]
pub const DEFAULT_DESKTOP_PORT: u16 = crate::debug_baseline::DEBUG_DESKTOP_PORT;

#[cfg(not(feature = "debug-edition"))]
pub const DEFAULT_REMOTE_PORT: u16 = 45222;
#[cfg(feature = "debug-edition")]
pub const DEFAULT_REMOTE_PORT: u16 = crate::debug_baseline::DEBUG_REMOTE_PORT;

/// 设置文件格式版本，保存时写入顶层 `settingsVersion`。
/// v2：本地代理重构为 Magpie 风格纯聚合与自动协议网关，移除旧模型列表、逐模型协议表、分层压缩与 CLI 配置覆写字段。
/// 当前版本发现文件版本高于自身支持的版本时仍可读取，但拒绝覆盖，避免较旧的程序抹掉较新版本写入的配置。
pub const SETTINGS_FORMAT_VERSION: u64 = 2;
const SETTINGS_VERSION_KEY: &str = "settingsVersion";
/// 进程内设置快照最多缓存的文件数；正式运行只有一两个设置文件，上限只防测试大量临时路径无限增长。
const MAX_CACHED_SETTINGS_FILES: usize = 16;

/// v1 升级到 v2 时局部保存顺带清理的废弃顶层字段（保留其他未知用户扩展字段）。
/// 用户要求恢复代理侧自定义上下文压缩能力，因此 8 个 `layeredCompaction*` 字段为正式配置，不得列入清理列表。
const LEGACY_REMOVED_TOP_LEVEL_KEYS: &[&str] = &[
    "wsFailureFallbackToHttp",
    "gptReasoningContinuation",
    "gptReasoningContinuationMaxRounds",
    "relayBaseUrl",
    "relayApiKey",
    "relayCommonConfigContents",
    "relayContextConfigContents",
    "relayTestModel",
    "providerSyncEnabled",
    "providerSyncSavedProviders",
    "providerSyncManualProviders",
    "providerSyncLastSelectedProvider",
];

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HarnessSettings {
    // 用户要求桌面不依赖远程会话：45223 是固定本机入口，与代理 45221、网页 45222 分开。
    pub desktop_port: u16,
}

impl Default for HarnessSettings {
    fn default() -> Self {
        Self {
            desktop_port: DEFAULT_DESKTOP_PORT,
        }
    }
}

#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    PartialOrd,
    Ord,
    serde::Serialize,
    serde::Deserialize,
    Default,
)]
#[serde(rename_all = "camelCase")]
pub enum RelayProtocol {
    #[default]
    Responses,
    ChatCompletions,
    Anthropic,
    Gemini,
}

impl RelayProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chatCompletions",
            Self::Anthropic => "anthropic",
            Self::Gemini => "gemini",
        }
    }

    pub fn display_label(self) -> &'static str {
        match self {
            Self::Responses => "Responses",
            Self::ChatCompletions => "Chat Completions",
            Self::Anthropic => "Anthropic",
            Self::Gemini => "Gemini",
        }
    }
}

/// 上游渠道单协议一键探测结果（参考 Magpie `Detect`）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedProtocolEndpoint {
    pub protocol: RelayProtocol,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
}

/// 精简后的纯网关上游渠道定义。
/// 用户要求：代理侧不再配置模型列表、逐模型协议表、分层压缩、子代理或 CLI 配置文件，
/// 仅保留上游连接信息、启停、权重与一键协议探测结果。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayProfile {
    pub id: String,
    pub name: String,
    #[serde(default, alias = "upstreamBaseUrl")]
    pub base_url: String,
    #[serde(default, deserialize_with = "deserialize_profile_api_key")]
    pub api_key: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_aggregate_member_weight")]
    pub weight: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub user_agent: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub detected_protocols: Vec<DetectedProtocolEndpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_at_ms: Option<u64>,
    // 以下字段仅在读取 v1 旧版 settings.json 时一次性迁移 base_url/api_key 与剔除旧 official/aggregate 占位项，永不写回。
    #[serde(default, skip_serializing, rename = "relayMode")]
    pub legacy_relay_mode: Option<String>,
    #[serde(default, skip_serializing, rename = "configContents")]
    pub legacy_config_contents: String,
    #[serde(default, skip_serializing, rename = "authContents")]
    pub legacy_auth_contents: String,
}

impl Default for RelayProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            api_key: String::new(),
            enabled: true,
            weight: default_aggregate_member_weight(),
            user_agent: String::new(),
            detected_protocols: Vec::new(),
            detected_at_ms: None,
            legacy_relay_mode: None,
            legacy_config_contents: String::new(),
            legacy_auth_contents: String::new(),
        }
    }
}

impl RelayProfile {
    pub fn effective_base_url(&self) -> &str {
        self.base_url.trim()
    }

    pub fn is_usable_upstream(&self) -> bool {
        self.enabled && !self.effective_base_url().is_empty()
    }

    /// 返回该渠道经探测确认支持且记录了实际基址的协议 URL（例如自动补 `/v1` 后的地址）。
    /// 若用户修改了 `base_url` 导致探测记录的来源/前缀不再匹配，自动忽略过期探测结果以防流量被劫持到旧地址。
    pub fn detected_base_url(&self, protocol: RelayProtocol) -> Option<&str> {
        self.detected_protocols
            .iter()
            .find(|entry| {
                entry.protocol == protocol
                    && entry.supported
                    && !entry.base_url.trim().is_empty()
                    && detected_url_matches_profile_base(
                        self.effective_base_url(),
                        entry.base_url.trim(),
                    )
            })
            .map(|entry| entry.base_url.trim())
    }

    /// 若渠道做过协议探测且至少命中一个与当前 `base_url` 匹配的协议，返回已确认支持的协议列表；否则返回 `None` 表示按默认规则自动路由。
    pub fn detected_supported_protocols(&self) -> Option<Vec<RelayProtocol>> {
        let base = self.effective_base_url();
        let supported = self
            .detected_protocols
            .iter()
            .filter(|entry| {
                entry.supported
                    && (entry.base_url.trim().is_empty()
                        || detected_url_matches_profile_base(base, entry.base_url.trim()))
            })
            .map(|entry| entry.protocol)
            .collect::<Vec<_>>();
        (!supported.is_empty()).then_some(supported)
    }
}

/// 校验探测记录里的协议 URL 是否仍属于当前渠道配置的 `base_url`（同 scheme/host/port 且路径兼容）。
pub(crate) fn detected_url_matches_profile_base(profile_base: &str, detected_base: &str) -> bool {
    let Ok(p) = reqwest::Url::parse(profile_base.trim()) else {
        return false;
    };
    let Ok(d) = reqwest::Url::parse(detected_base.trim()) else {
        return false;
    };
    if !p.scheme().eq_ignore_ascii_case(d.scheme())
        || p.host_str().map(|s| s.to_ascii_lowercase())
            != d.host_str().map(|s| s.to_ascii_lowercase())
        || p.port_or_known_default() != d.port_or_known_default()
    {
        return false;
    }
    let p_path = p.path().trim_matches('/').to_ascii_lowercase();
    let d_path = d.path().trim_matches('/').to_ascii_lowercase();
    if p_path.is_empty() || p_path == "v1" || p_path == "v1beta" {
        return true;
    }
    let p_root = p_path.strip_suffix("/v1").unwrap_or(&p_path);
    d_path == p_root || d_path.starts_with(&format!("{p_root}/"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum AggregateRelayStrategy {
    #[default]
    Failover,
    ConversationRoundRobin,
    RequestRoundRobin,
    WeightedRoundRobin,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateRelayMember {
    #[serde(rename = "relayId")]
    pub relay_id: String,
    #[serde(default = "default_aggregate_member_weight")]
    pub weight: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AggregateRelayProfile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub strategy: AggregateRelayStrategy,
    #[serde(default)]
    pub members: Vec<AggregateRelayMember>,
}

/// 按模型名称推断首选出站协议（无逐模型配置表时的默认家族推断，运行时再结合同协议透传与 unfit 自动降级）。
pub fn infer_relay_protocol_for_model(model: &str) -> RelayProtocol {
    let normalized = model.trim().to_ascii_lowercase();
    let slug = normalized
        .rsplit('/')
        .find(|segment| !segment.is_empty())
        .unwrap_or(normalized.as_str());

    if slug == "claude" || slug.starts_with("claude-") || slug.starts_with("anthropic.claude") {
        return RelayProtocol::Anthropic;
    }

    if slug == "gemini"
        || slug.starts_with("gemini-")
        || slug == "gemma"
        || slug.starts_with("gemma-")
        || normalized.contains("google/gemini")
    {
        return RelayProtocol::Gemini;
    }

    if slug == "gpt"
        || slug.starts_with("gpt-")
        || slug == "chatgpt"
        || slug.starts_with("chatgpt-")
        || slug == "codex"
        || slug.starts_with("codex-")
        || slug
            .strip_prefix('o')
            .and_then(|rest| rest.chars().next())
            .is_some_and(|ch| ch.is_ascii_digit())
    {
        return RelayProtocol::Responses;
    }

    if slug.is_empty() {
        RelayProtocol::Responses
    } else {
        RelayProtocol::ChatCompletions
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteAccessSettings {
    pub enabled: bool,
    pub ngrok_enabled: bool,
    pub bind_host: String,
    pub port: u16,
    pub zrok_setup_value: String,
    pub device_session_hours: u16,
    pub read_only: bool,
    pub allow_approvals: bool,
}

impl Default for RemoteAccessSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            ngrok_enabled: false,
            bind_host: "127.0.0.1".into(),
            port: DEFAULT_REMOTE_PORT,
            zrok_setup_value: String::new(),
            device_session_hours: 0,
            read_only: false,
            allow_approvals: true,
        }
    }
}

impl RemoteAccessSettings {
    /// 仅校验监听地址、端口范围与授权有效期，不限制本机桌面入口保留端口；
    /// 供 `start_desktop(45223)` 启动本机工作区监听时使用。
    pub fn validate_endpoint(&self) -> anyhow::Result<()> {
        let address: std::net::IpAddr = self
            .bind_host
            .parse()
            .map_err(|_| anyhow::anyhow!("远程访问监听地址必须是 IP 地址"))?;
        anyhow::ensure!(self.port > 0, "远程访问端口必须在 1–65535 之间");
        anyhow::ensure!(
            (0..=720).contains(&self.device_session_hours),
            "设备授权有效期必须在 0–720 小时之间"
        );
        anyhow::ensure!(
            !self.enabled || address.is_loopback(),
            "远程会话网页仅允许监听本机回环地址"
        );
        Ok(())
    }

    /// 校验远程会话网页配置，额外禁止占用本地代理端口（45221）、正式版保留本机端口（45223）
    /// 和当前 Elves 本机入口端口（正式版 45223 / Debug 版 46223）。
    pub fn validate_for_desktop_port(&self, desktop_port: u16) -> anyhow::Result<()> {
        self.validate_endpoint()?;
        let conflict = self.port == crate::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT
            || self.port == PRODUCTION_DESKTOP_PORT
            || self.port == DEFAULT_DESKTOP_PORT
            || self.port == desktop_port;
        if conflict {
            if desktop_port != PRODUCTION_DESKTOP_PORT {
                anyhow::bail!(
                    "远程会话不能占用本地代理端口（45221）、正式版保留端口（{}）或 Elves 本机入口端口（{}）",
                    PRODUCTION_DESKTOP_PORT,
                    desktop_port
                );
            }
            anyhow::bail!(
                "远程会话不能占用本地代理端口（45221）或 Elves 本机入口端口（{}）",
                desktop_port
            );
        }
        Ok(())
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        self.validate_for_desktop_port(DEFAULT_DESKTOP_PORT)
    }
}

/// 按模型家族配置的独立上下文压缩模型。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LayeredCompactionModels {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub gpt: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub claude: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub other: String,
}

impl LayeredCompactionModels {
    pub fn model_for_family(&self, family: crate::model_capabilities::ModelFamily) -> &str {
        match family {
            crate::model_capabilities::ModelFamily::Gpt => &self.gpt,
            crate::model_capabilities::ModelFamily::Claude => &self.claude,
            crate::model_capabilities::ModelFamily::Other => &self.other,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.gpt.trim().is_empty() && self.claude.trim().is_empty() && self.other.trim().is_empty()
    }
}

/// 独立压缩模型的触发策略：`cacheMiss` 仅在缓存租约过期或未知时切换，`default` 每次本地压缩均切换。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum LayeredCompactionModelUsage {
    #[default]
    CacheMiss,
    Default,
}

impl LayeredCompactionModelUsage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CacheMiss => "cacheMiss",
            Self::Default => "default",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct BackendSettings {
    #[serde(default)]
    pub harness: HarnessSettings,
    #[serde(
        rename = "codexHomePath",
        default,
        deserialize_with = "deserialize_codex_home_path"
    )]
    pub codex_home_path: String,
    /// 本地协议代理总开关（是否对外提供代理路由）。
    #[serde(rename = "relayProfilesEnabled", default = "default_true")]
    pub relay_profiles_enabled: bool,
    // 用户要求将“是否随 Elves 启动代理服务”独立于代理路由目标；正式版默认开启，
    // Debug 版默认关闭以直接复用正式版已在 45221 运行的本地协议代理而不抢占或守护它。
    #[serde(
        rename = "localProxyStartupEnabled",
        default = "default_local_proxy_startup_enabled"
    )]
    pub local_proxy_startup_enabled: bool,
    #[serde(rename = "lanProxyEnabled", default)]
    pub lan_proxy_enabled: bool,
    #[serde(rename = "remoteAccess", default)]
    pub remote_access: RemoteAccessSettings,
    // 用户要求恢复代理侧自定义上下文压缩能力（总开关、保留最近一轮、保留 token 目标、提示词覆盖与按家族独立压缩模型）。
    #[serde(rename = "layeredCompactionEnabled", default)]
    pub layered_compaction_enabled: bool,
    #[serde(rename = "layeredCompactionRetainRecentRoundEnabled", default)]
    pub layered_compaction_retain_recent_round_enabled: bool,
    #[serde(
        rename = "layeredCompactionRetainTokens",
        default = "default_layered_compaction_retain_tokens",
        deserialize_with = "deserialize_layered_compaction_retain_tokens"
    )]
    pub layered_compaction_retain_tokens: u32,
    #[serde(
        rename = "layeredCompactionPromptOverride",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub layered_compaction_prompt_override: String,
    #[serde(rename = "layeredCompactionModelOverrideEnabled", default)]
    pub layered_compaction_model_override_enabled: bool,
    #[serde(rename = "layeredCompactionModelUsage", default)]
    pub layered_compaction_model_usage: LayeredCompactionModelUsage,
    #[serde(rename = "layeredCompactionModels", default)]
    pub layered_compaction_models: LayeredCompactionModels,
    /// 旧版单一压缩模型配置，仅用于读取迁移。
    #[serde(
        rename = "layeredCompactionModel",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub layered_compaction_model: String,
    /// 纯上游渠道列表（名称、Base URL、API Key、启停、权重、协议探测）。
    #[serde(rename = "relayProfiles", default)]
    pub relay_profiles: Vec<RelayProfile>,
    /// 当前生效的单上游渠道 ID（当未选中聚合组时生效）。
    #[serde(rename = "activeRelayId", default)]
    pub active_relay_id: String,
    /// 聚合路由组列表（故障转移、会话轮询、请求轮询、权重轮询）。
    #[serde(rename = "aggregateRelayProfiles", default)]
    pub aggregate_relay_profiles: Vec<AggregateRelayProfile>,
    /// 当前生效的聚合组 ID；非空且指向有效聚合组时优先于 `activeRelayId`。
    #[serde(rename = "activeAggregateRelayId", default)]
    pub active_aggregate_relay_id: String,
    #[serde(rename = "cliWrapperEnabled", default)]
    pub cli_wrapper_enabled: bool,
    #[serde(rename = "cliWrapperBaseUrl", default)]
    pub cli_wrapper_base_url: String,
    #[serde(rename = "cliWrapperApiKey", default)]
    pub cli_wrapper_api_key: String,
    #[serde(
        rename = "cliWrapperApiKeyEnv",
        default = "default_api_key_env",
        deserialize_with = "empty_as_default_api_key_env"
    )]
    pub cli_wrapper_api_key_env: String,
    // 以下字段仅用于 v1 旧版 settings.json 一次性迁移，不写回。
    #[serde(rename = "relayBaseUrl", default, skip_serializing)]
    pub legacy_relay_base_url: String,
    #[serde(rename = "relayApiKey", default, skip_serializing)]
    pub legacy_relay_api_key: String,
}

impl Default for BackendSettings {
    fn default() -> Self {
        Self {
            harness: HarnessSettings::default(),
            codex_home_path: String::new(),
            relay_profiles_enabled: true,
            local_proxy_startup_enabled: default_local_proxy_startup_enabled(),
            lan_proxy_enabled: false,
            remote_access: RemoteAccessSettings::default(),
            layered_compaction_enabled: false,
            layered_compaction_retain_recent_round_enabled: false,
            layered_compaction_retain_tokens: default_layered_compaction_retain_tokens(),
            layered_compaction_prompt_override: String::new(),
            layered_compaction_model_override_enabled: false,
            layered_compaction_model_usage: LayeredCompactionModelUsage::CacheMiss,
            layered_compaction_models: LayeredCompactionModels::default(),
            layered_compaction_model: String::new(),
            relay_profiles: Vec::new(),
            active_relay_id: String::new(),
            aggregate_relay_profiles: Vec::new(),
            active_aggregate_relay_id: String::new(),
            cli_wrapper_enabled: false,
            cli_wrapper_base_url: String::new(),
            cli_wrapper_api_key: String::new(),
            cli_wrapper_api_key_env: default_api_key_env(),
            legacy_relay_base_url: String::new(),
            legacy_relay_api_key: String::new(),
        }
    }
}

impl BackendSettings {
    /// 返回当前激活的聚合路由组（仅当 `active_aggregate_relay_id` 指向有效聚合组时）。
    pub fn active_aggregate_relay_profile(&self) -> Option<AggregateRelayProfile> {
        let id = self.active_aggregate_relay_id.trim();
        if id.is_empty() {
            return None;
        }
        self.aggregate_relay_profiles
            .iter()
            .find(|group| group.id == id)
            .cloned()
    }

    /// 返回当前激活的单上游渠道（当未启用聚合组时）。
    pub fn active_single_relay_profile(&self) -> Option<RelayProfile> {
        if self.active_aggregate_relay_profile().is_some() {
            return None;
        }
        let id = self.active_relay_id.trim();
        if !id.is_empty() {
            if let Some(profile) = self.relay_profiles.iter().find(|p| p.id == id) {
                return Some(profile.clone());
            }
        }
        self.relay_profiles
            .iter()
            .find(|p| p.is_usable_upstream())
            .cloned()
    }

    /// 返回一个代表性的活跃上游渠道（供提示词优化等单请求调用使用：单渠道直接返回，聚合组返回首个可用成员）。
    pub fn active_relay_profile(&self) -> Option<RelayProfile> {
        if let Some(aggregate) = self.active_aggregate_relay_profile() {
            for member in &aggregate.members {
                if let Some(profile) = self
                    .relay_profiles
                    .iter()
                    .find(|p| p.id == member.relay_id && p.is_usable_upstream())
                {
                    return Some(profile.clone());
                }
            }
            return None;
        }
        self.active_single_relay_profile()
    }

    /// 返回指定聚合组内所有启用且具备有效 Base URL 的成员（及其有效权重）。
    pub fn usable_aggregate_members(
        &self,
        aggregate: &AggregateRelayProfile,
    ) -> Vec<(RelayProfile, u32)> {
        aggregate
            .members
            .iter()
            .filter_map(|member| {
                let profile = self
                    .relay_profiles
                    .iter()
                    .find(|p| p.id == member.relay_id && p.is_usable_upstream())?;
                let weight = if member.weight > 0 {
                    member.weight
                } else {
                    profile.weight.max(1)
                };
                Some((profile.clone(), weight))
            })
            .collect()
    }

    /// 当前本地代理是否具备可转发的上游目标且总开关已开启。
    pub fn active_relay_uses_protocol_proxy(&self) -> bool {
        if !self.relay_profiles_enabled {
            return false;
        }
        if let Some(aggregate) = self.active_aggregate_relay_profile() {
            return !self.usable_aggregate_members(&aggregate).is_empty();
        }
        self.active_single_relay_profile()
            .is_some_and(|profile| profile.is_usable_upstream())
    }

    /// 返回指定模型家族对应的独立压缩模型名（未按家族配置时兼容读取旧版单一 `layeredCompactionModel`）。
    pub fn compaction_model_for_family(
        &self,
        family: crate::model_capabilities::ModelFamily,
    ) -> &str {
        if !self.layered_compaction_models.is_empty() {
            return self
                .layered_compaction_models
                .model_for_family(family)
                .trim();
        }
        self.layered_compaction_model.trim()
    }

    /// 按独立压缩模型开关与策略判断当前压缩请求是否应改用独立压缩模型。
    pub fn should_use_independent_compaction_model(&self, cache_lease_valid: bool) -> bool {
        if !self.layered_compaction_enabled || !self.layered_compaction_model_override_enabled {
            return false;
        }
        match self.layered_compaction_model_usage {
            LayeredCompactionModelUsage::Default => true,
            LayeredCompactionModelUsage::CacheMiss => !cache_lease_valid,
        }
    }
}

pub fn default_layered_compaction_retain_tokens() -> u32 {
    crate::layered_compaction::DEFAULT_RETAIN_TOKENS
}

fn clamp_layered_compaction_retain_tokens(value: u32) -> u32 {
    value.clamp(
        crate::layered_compaction::MIN_RETAIN_TOKENS,
        crate::layered_compaction::MAX_RETAIN_TOKENS,
    )
}

fn deserialize_layered_compaction_retain_tokens<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<u32>::deserialize(deserializer)?;
    Ok(clamp_layered_compaction_retain_tokens(
        value.unwrap_or_else(default_layered_compaction_retain_tokens),
    ))
}

pub fn default_api_key_env() -> String {
    "CUSTOM_OPENAI_API_KEY".to_string()
}

pub fn default_true() -> bool {
    true
}

pub fn default_local_proxy_startup_enabled() -> bool {
    !crate::paths::is_debug_edition()
}

pub fn default_aggregate_member_weight() -> u32 {
    1
}

pub fn empty_as_default_api_key_env<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value
        .filter(|value| !value.is_empty())
        .unwrap_or_else(default_api_key_env))
}

fn deserialize_profile_api_key<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_codex_home_path<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?
        .map(|value| normalize_codex_home_path(&value))
        .unwrap_or_default())
}

pub fn normalize_codex_home_path(path: &str) -> String {
    path.trim().trim_matches('"').trim().to_string()
}

#[derive(Debug, Clone)]
pub struct SettingsStore {
    path: PathBuf,
}

impl Default for SettingsStore {
    fn default() -> Self {
        Self::new(crate::paths::default_settings_path())
    }
}

/// 单次原子读盘或写盘产出的设置与字节级修订号同源快照，用于跨进程乐观并发控制。
#[derive(Debug, Clone)]
pub struct SettingsSnapshot {
    pub settings: BackendSettings,
    pub revision: String,
}

/// 跨进程乐观锁冲突错误：在单次读-校验-改-写原子窗口内发现磁盘配置已被其他进程修改。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SettingsRevisionConflict;

impl std::fmt::Display for SettingsRevisionConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("配置已由其他客户端修改，请刷新后合并本次草稿。")
    }
}

impl std::error::Error for SettingsRevisionConflict {}

/// 基于配置文件原始字节计算 SHA-256 修订号（前置 8 字节小端长度，与独立代理管理器乐观锁一致）。
pub fn compute_settings_revision(bytes: &[u8]) -> String {
    use sha2::Digest;
    let mut hash = sha2::Sha256::new();
    hash.update((bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
    format!("{:x}", hash.finalize())
}

impl SettingsStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 严格读取设置。文件不存在时返回默认配置；读取失败、不是有效 JSON、或含当前版本无法识别的内容时返回错误。
    /// 同一文件内容只解析一次：按字节比对进程内快照缓存。
    pub fn load(&self) -> anyhow::Result<BackendSettings> {
        self.load_with_revision().map(|snapshot| snapshot.settings)
    }

    /// 原子单次读盘并基于同一份字节同时产出解析后的 `BackendSettings` 与 SHA-256 `revision`，
    /// 彻底消除“配置读取”与“修订号计算”两次读盘之间的跨进程双向 TOCTOU 竞态。
    pub fn load_with_revision(&self) -> anyhow::Result<SettingsSnapshot> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                forget_cached_settings(&self.path);
                return Ok(SettingsSnapshot {
                    settings: BackendSettings::default(),
                    revision: compute_settings_revision(&[]),
                });
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("读取设置文件 {} 失败", self.path.display()));
            }
        };
        let revision = compute_settings_revision(&bytes);
        if let Some(settings) = cached_settings(&self.path, &bytes) {
            return Ok(SettingsSnapshot { settings, revision });
        }
        let settings = parse_settings_bytes(&self.path, &bytes)?;
        remember_settings(&self.path, bytes, &settings);
        Ok(SettingsSnapshot { settings, revision })
    }

    /// 供协议代理、监控循环等不能因一次读取失败就中断的读取方使用：
    /// 文件当前内容无法解析时，沿用本进程最后一次成功解析的结果，并按每种错误记录一次诊断。
    pub fn load_or_last_good(&self) -> anyhow::Result<BackendSettings> {
        match self.load() {
            Ok(settings) => Ok(settings),
            Err(error) => last_good_settings(&self.path, &error).ok_or(error),
        }
    }

    pub fn save(&self, settings: &BackendSettings) -> anyhow::Result<()> {
        let settings = normalize_gateway_settings(settings.clone());
        settings
            .remote_access
            .validate_for_desktop_port(settings.harness.desktop_port)?;
        self.prepare_full_overwrite()?;
        let Value::Object(mut object) =
            serde_json::to_value(&settings).context("设置序列化失败，未写入配置文件")?
        else {
            anyhow::bail!("设置序列化结果不是 JSON 对象，未写入配置文件");
        };
        object.insert(
            SETTINGS_VERSION_KEY.to_string(),
            json!(SETTINGS_FORMAT_VERSION),
        );
        let bytes = serde_json::to_vec_pretty(&Value::Object(object))?;
        let result = atomic_write(&self.path, &bytes);
        forget_cached_settings(&self.path);
        result
    }

    fn prepare_full_overwrite(&self) -> anyhow::Result<()> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("读取设置文件 {} 失败，未写入配置文件", self.path.display())
                });
            }
        };
        if let Ok(Value::Object(object)) = serde_json::from_slice::<Value>(&bytes) {
            ensure_settings_version_writable(&self.path, &object)?;
        }
        if parse_settings_bytes(&self.path, &bytes).is_err() {
            quarantine_corrupt_file(&self.path)?;
        }
        Ok(())
    }

    pub fn update(&self, payload: Value) -> anyhow::Result<BackendSettings> {
        self.update_with_revision(payload)
            .map(|snapshot| snapshot.settings)
    }

    /// 合并写回指定配置字段，并在原子落盘成功后基于实际写入的同一份字节直接返回同源 `SettingsSnapshot`，
    /// 避免写后二次读盘或后续异步代理同步等待期间受外部写入干扰而返回错配的 `(settings, revision)`。
    pub fn update_with_revision(&self, payload: Value) -> anyhow::Result<SettingsSnapshot> {
        let Value::Object(payload) = payload else {
            return self.load_with_revision();
        };
        self.transform_with_expected_revision(None, |_| Ok(Some(Value::Object(payload))))
    }

    /// 单次读盘原子执行「读取原始字节 -> 校验 `expected_revision` -> 生成补丁 -> 合并规范化 -> 原子写盘」，
    /// 消除乐观锁校验与实际读-改-写分离产生的跨进程 TOCTOU 窗口；`build_patch` 返回 `None` 时跳过写盘直接返回同源快照。
    pub fn transform_with_expected_revision<F>(
        &self,
        expected_revision: Option<&str>,
        build_patch: F,
    ) -> anyhow::Result<SettingsSnapshot>
    where
        F: FnOnce(&BackendSettings) -> anyhow::Result<Option<Value>>,
    {
        let (raw_bytes, mut raw, current_settings) = match fs::read(&self.path) {
            Ok(bytes) => {
                let current_revision = compute_settings_revision(&bytes);
                if let Some(expected) = expected_revision
                    && expected != current_revision
                {
                    return Err(anyhow::Error::new(SettingsRevisionConflict));
                }
                let raw = match serde_json::from_slice::<Value>(&bytes).with_context(|| {
                    format!("设置文件 {} 解析失败，未写入配置文件", self.path.display())
                })? {
                    Value::Object(map) => map,
                    _ => anyhow::bail!(
                        "设置文件 {} 必须是 JSON 对象，未写入配置文件",
                        self.path.display()
                    ),
                };
                let parsed = parse_settings_bytes(&self.path, &bytes)?;
                (bytes, raw, parsed)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let current_revision = compute_settings_revision(&[]);
                if let Some(expected) = expected_revision
                    && expected != current_revision
                {
                    return Err(anyhow::Error::new(SettingsRevisionConflict));
                }
                let defaults = BackendSettings::default();
                let raw = settings_to_object(&defaults);
                (Vec::new(), raw, defaults)
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to read settings {}", self.path.display()));
            }
        };
        let current_revision = compute_settings_revision(&raw_bytes);
        let Some(patch_value) = build_patch(&current_settings)? else {
            return Ok(SettingsSnapshot {
                settings: current_settings,
                revision: current_revision,
            });
        };
        let Value::Object(payload) = patch_value else {
            return Ok(SettingsSnapshot {
                settings: current_settings,
                revision: current_revision,
            });
        };

        ensure_settings_version_writable(&self.path, &raw)?;
        for legacy_key in LEGACY_REMOVED_TOP_LEVEL_KEYS {
            raw.remove(*legacy_key);
        }
        merge_known_setting_fields(&mut raw, &payload)?;
        let settings = normalize_gateway_settings(
            serde_json::from_value(Value::Object(raw.clone()))
                .context("更新后的设置格式无效，未写入配置文件")?,
        );
        settings
            .remote_access
            .validate_for_desktop_port(settings.harness.desktop_port)?;
        // 同步写回精简规范化后的代理渠道与聚合组，彻底清除旧版废弃子字段。
        raw.insert(
            "relayProfiles".to_string(),
            serde_json::to_value(&settings.relay_profiles)?,
        );
        raw.insert(
            "activeRelayId".to_string(),
            Value::String(settings.active_relay_id.clone()),
        );
        raw.insert(
            "aggregateRelayProfiles".to_string(),
            serde_json::to_value(&settings.aggregate_relay_profiles)?,
        );
        raw.insert(
            "activeAggregateRelayId".to_string(),
            Value::String(settings.active_aggregate_relay_id.clone()),
        );
        raw.insert(
            "layeredCompactionRetainTokens".to_string(),
            json!(settings.layered_compaction_retain_tokens),
        );
        if settings.layered_compaction_prompt_override.is_empty() {
            raw.remove("layeredCompactionPromptOverride");
        } else {
            raw.insert(
                "layeredCompactionPromptOverride".to_string(),
                Value::String(settings.layered_compaction_prompt_override.clone()),
            );
        }
        raw.insert(
            "layeredCompactionModels".to_string(),
            serde_json::to_value(&settings.layered_compaction_models)?,
        );
        if settings.layered_compaction_model.is_empty() {
            raw.remove("layeredCompactionModel");
        } else {
            raw.insert(
                "layeredCompactionModel".to_string(),
                Value::String(settings.layered_compaction_model.clone()),
            );
        }
        raw.insert(
            SETTINGS_VERSION_KEY.to_string(),
            json!(SETTINGS_FORMAT_VERSION),
        );
        let bytes = serde_json::to_vec_pretty(&Value::Object(raw))?;
        let revision = compute_settings_revision(&bytes);
        let result = atomic_write(&self.path, &bytes);
        if let Err(error) = result {
            forget_cached_settings(&self.path);
            return Err(error);
        }
        remember_settings(&self.path, bytes, &settings);
        Ok(SettingsSnapshot { settings, revision })
    }
}

fn parse_settings_bytes(path: &Path, bytes: &[u8]) -> anyhow::Result<BackendSettings> {
    let raw: Value = serde_json::from_slice(bytes).with_context(|| {
        format!(
            "设置文件 {} 不是有效的 JSON，未使用默认配置",
            path.display()
        )
    })?;
    anyhow::ensure!(
        raw.is_object(),
        "设置文件 {} 必须是 JSON 对象，未使用默认配置",
        path.display()
    );
    let settings = serde_json::from_value::<BackendSettings>(raw).with_context(|| {
        format!(
            "设置文件 {} 含当前版本无法识别的内容，未使用默认配置",
            path.display()
        )
    })?;
    Ok(normalize_gateway_settings(settings))
}

/// 规范化设置并一次性完成 v1 旧配置（official/aggregate 占位项、configContents/authContents 中嵌套的 URL/Key）向 v2 纯上游渠道的迁移。
fn normalize_gateway_settings(mut settings: BackendSettings) -> BackendSettings {
    settings.codex_home_path = normalize_codex_home_path(&settings.codex_home_path);
    settings.layered_compaction_retain_tokens =
        clamp_layered_compaction_retain_tokens(settings.layered_compaction_retain_tokens);
    // 纯空白自定义提示词归空，确保序列化省略该字段且与“空值走项目默认提示词”语义一致。
    if settings
        .layered_compaction_prompt_override
        .trim()
        .is_empty()
    {
        settings.layered_compaction_prompt_override.clear();
    }
    settings.layered_compaction_models.gpt =
        settings.layered_compaction_models.gpt.trim().to_string();
    settings.layered_compaction_models.claude =
        settings.layered_compaction_models.claude.trim().to_string();
    settings.layered_compaction_models.other =
        settings.layered_compaction_models.other.trim().to_string();
    settings.layered_compaction_model = settings.layered_compaction_model.trim().to_string();

    let mut seen_ids = HashSet::new();
    let mut normalized_profiles = Vec::with_capacity(settings.relay_profiles.len());
    for mut profile in settings.relay_profiles {
        let legacy_mode = profile
            .legacy_relay_mode
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase);
        if matches!(legacy_mode.as_deref(), Some("official" | "aggregate")) {
            continue;
        }
        profile.id = profile.id.trim().to_string();
        if profile.id.is_empty() || !seen_ids.insert(profile.id.clone()) {
            continue;
        }
        profile.name = profile.name.trim().to_string();
        if profile.name.is_empty() {
            profile.name = profile.id.clone();
        }
        profile.base_url = profile.base_url.trim().to_string();
        if profile.base_url.is_empty() && !profile.legacy_config_contents.trim().is_empty() {
            if let Some(url) = extract_base_url_from_toml(&profile.legacy_config_contents) {
                profile.base_url = url;
            }
        }
        profile.api_key = profile.api_key.trim().to_string();
        if profile.api_key.is_empty() {
            if let Some(key) = extract_api_key_from_auth_json(&profile.legacy_auth_contents)
                .or_else(|| extract_bearer_token_from_toml(&profile.legacy_config_contents))
            {
                profile.api_key = key;
            }
        }
        profile.weight = profile.weight.max(1);
        profile.user_agent = profile.user_agent.trim().to_string();
        for endpoint in &mut profile.detected_protocols {
            endpoint.base_url = endpoint.base_url.trim().to_string();
            endpoint.message = endpoint.message.trim().to_string();
        }
        // 修改 base_url 后自动丢弃不再匹配当前地址来源/前缀的旧探测记录，防止流量被劫持到旧地址。
        if !profile.detected_protocols.is_empty() {
            let base = profile.base_url.clone();
            profile.detected_protocols.retain(|endpoint| {
                endpoint.base_url.is_empty()
                    || detected_url_matches_profile_base(&base, &endpoint.base_url)
            });
            if profile.detected_protocols.is_empty() {
                profile.detected_at_ms = None;
            }
        }
        profile.legacy_relay_mode = None;
        profile.legacy_config_contents.clear();
        profile.legacy_auth_contents.clear();
        normalized_profiles.push(profile);
    }

    if normalized_profiles.is_empty() && !settings.legacy_relay_base_url.trim().is_empty() {
        normalized_profiles.push(RelayProfile {
            id: "default".to_string(),
            name: "默认渠道".to_string(),
            base_url: settings.legacy_relay_base_url.trim().to_string(),
            api_key: settings.legacy_relay_api_key.trim().to_string(),
            enabled: true,
            weight: 1,
            ..RelayProfile::default()
        });
    }
    settings.legacy_relay_base_url.clear();
    settings.legacy_relay_api_key.clear();
    settings.relay_profiles = normalized_profiles;

    let valid_profile_ids = settings
        .relay_profiles
        .iter()
        .map(|p| p.id.as_str())
        .collect::<HashSet<_>>();
    let mut seen_agg_ids = HashSet::new();
    let mut normalized_aggregates = Vec::with_capacity(settings.aggregate_relay_profiles.len());
    for mut group in settings.aggregate_relay_profiles {
        group.id = group.id.trim().to_string();
        if group.id.is_empty() || !seen_agg_ids.insert(group.id.clone()) {
            continue;
        }
        group.name = group.name.trim().to_string();
        if group.name.is_empty() {
            group.name = group.id.clone();
        }
        let mut seen_members = HashSet::new();
        group.members = group
            .members
            .into_iter()
            .filter_map(|mut member| {
                member.relay_id = member.relay_id.trim().to_string();
                if member.relay_id.is_empty()
                    || !valid_profile_ids.contains(member.relay_id.as_str())
                    || !seen_members.insert(member.relay_id.clone())
                {
                    return None;
                }
                member.weight = member.weight.max(1);
                Some(member)
            })
            .collect();
        normalized_aggregates.push(group);
    }
    settings.aggregate_relay_profiles = normalized_aggregates;

    // 校验活跃聚合组或单渠道指针：v1 若通过 activeRelayId 指向聚合组 ID，自动迁入 activeAggregateRelayId。
    settings.active_aggregate_relay_id = settings.active_aggregate_relay_id.trim().to_string();
    settings.active_relay_id = settings.active_relay_id.trim().to_string();
    if settings.active_aggregate_relay_id.is_empty()
        && !settings.active_relay_id.is_empty()
        && settings
            .aggregate_relay_profiles
            .iter()
            .any(|g| g.id == settings.active_relay_id)
    {
        settings.active_aggregate_relay_id = settings.active_relay_id.clone();
        settings.active_relay_id.clear();
    }
    if !settings.active_aggregate_relay_id.is_empty()
        && !settings
            .aggregate_relay_profiles
            .iter()
            .any(|g| g.id == settings.active_aggregate_relay_id)
    {
        settings.active_aggregate_relay_id.clear();
    }
    if !settings.active_relay_id.is_empty()
        && !settings
            .relay_profiles
            .iter()
            .any(|p| p.id == settings.active_relay_id)
    {
        settings.active_relay_id.clear();
    }
    if settings.active_aggregate_relay_id.is_empty() && settings.active_relay_id.is_empty() {
        if let Some(first) = settings
            .relay_profiles
            .iter()
            .find(|p| p.is_usable_upstream())
            .or_else(|| settings.relay_profiles.first())
        {
            settings.active_relay_id = first.id.clone();
        }
    }

    settings
}

fn extract_api_key_from_auth_json(contents: &str) -> Option<String> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = serde_json::from_str::<Value>(trimmed).ok()?;
    parsed
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_base_url_from_toml(contents: &str) -> Option<String> {
    let doc = contents.parse::<DocumentMut>().ok()?;
    let provider_id = doc
        .get("model_provider")
        .and_then(Item::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let url = doc
        .get("model_providers")
        .and_then(Item::as_table)
        .and_then(|providers| providers.get(provider_id))
        .and_then(Item::as_table)
        .and_then(|provider| provider.get("base_url"))
        .and_then(Item::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    // 跳过旧本地代理回环地址，防止 v1 迁移把 127.0.0.1:45221 当成上游地址导致回环死循环。
    if url.contains("127.0.0.1:45221") || url.contains("localhost:45221") {
        return None;
    }
    Some(url.to_owned())
}

fn extract_bearer_token_from_toml(contents: &str) -> Option<String> {
    let doc = contents.parse::<DocumentMut>().ok()?;
    let provider_id = doc
        .get("model_provider")
        .and_then(Item::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    doc.get("model_providers")
        .and_then(Item::as_table)
        .and_then(|providers| providers.get(provider_id))
        .and_then(Item::as_table)
        .and_then(|provider| provider.get("experimental_bearer_token"))
        .and_then(Item::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn ensure_settings_version_writable(
    path: &Path,
    object: &Map<String, Value>,
) -> anyhow::Result<()> {
    let Some(version) = object.get(SETTINGS_VERSION_KEY) else {
        return Ok(());
    };
    match version.as_u64() {
        Some(version) if version <= SETTINGS_FORMAT_VERSION => Ok(()),
        Some(version) => anyhow::bail!(
            "设置文件 {} 由更新版本的 Elves 写入（格式版本 {version}，当前支持 {SETTINGS_FORMAT_VERSION}），当前版本不能覆盖；请升级后再修改设置",
            path.display()
        ),
        None => anyhow::bail!("设置文件 {} 的格式版本无效，未写入配置文件", path.display()),
    }
}

struct CachedSettings {
    bytes: Vec<u8>,
    settings: BackendSettings,
    reported_failure: Option<String>,
}

fn settings_cache() -> &'static Mutex<HashMap<PathBuf, CachedSettings>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedSettings>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_settings(path: &Path, bytes: &[u8]) -> Option<BackendSettings> {
    let cache = settings_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    cache
        .get(path)
        .filter(|cached| cached.bytes == bytes)
        .map(|cached| cached.settings.clone())
}

fn remember_settings(path: &Path, bytes: Vec<u8>, settings: &BackendSettings) {
    let mut cache = settings_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if cache.len() >= MAX_CACHED_SETTINGS_FILES && !cache.contains_key(path) {
        cache.clear();
    }
    cache.insert(
        path.to_path_buf(),
        CachedSettings {
            bytes,
            settings: settings.clone(),
            reported_failure: None,
        },
    );
}

fn forget_cached_settings(path: &Path) {
    settings_cache()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(path);
}

fn last_good_settings(path: &Path, error: &anyhow::Error) -> Option<BackendSettings> {
    let message = format!("{error:#}");
    let settings = {
        let mut cache = settings_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let cached = cache.get_mut(path)?;
        let report = cached.reported_failure.as_deref() != Some(message.as_str());
        cached.reported_failure = Some(message.clone());
        (cached.settings.clone(), report)
    };
    if settings.1 {
        let _ = crate::diagnostic_log::append_diagnostic_log(
            "settings.load_failed_using_last_good",
            json!({"path":path.display().to_string(),"error":message}),
        );
    }
    Some(settings.0)
}

/// 把无法解析的状态或配置文件另存为 `<文件名>.corrupt-<毫秒时间戳>`，返回副本路径；原文件保持不变。
pub fn quarantine_corrupt_file(path: &Path) -> anyhow::Result<PathBuf> {
    let mut name = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(format!(
        ".corrupt-{}",
        crate::proxy_log::current_timestamp_ms()
    ));
    let copy = path.with_file_name(name);
    fs::copy(path, &copy)
        .with_context(|| format!("无法另存损坏的文件 {}，未覆盖原文件", path.display()))?;
    let _ = crate::diagnostic_log::append_diagnostic_log(
        "state.corrupt_file_preserved",
        json!({"path":path.display().to_string(),"copy":copy.display().to_string()}),
    );
    Ok(copy)
}

fn merge_known_setting_fields(
    target: &mut Map<String, Value>,
    source: &Map<String, Value>,
) -> anyhow::Result<()> {
    if let Some(value) = source.get("codexHomePath").and_then(Value::as_str) {
        target.insert(
            "codexHomePath".to_string(),
            Value::String(normalize_codex_home_path(value)),
        );
    }
    merge_bool_setting(target, source, "relayProfilesEnabled");
    merge_bool_setting(target, source, "localProxyStartupEnabled");
    merge_bool_setting(target, source, "lanProxyEnabled");
    merge_bool_setting(target, source, "layeredCompactionEnabled");
    merge_bool_setting(target, source, "layeredCompactionRetainRecentRoundEnabled");
    if let Some(value) = source
        .get("layeredCompactionRetainTokens")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
    {
        target.insert(
            "layeredCompactionRetainTokens".to_string(),
            json!(clamp_layered_compaction_retain_tokens(value)),
        );
    }
    if let Some(value) = source
        .get("layeredCompactionPromptOverride")
        .and_then(Value::as_str)
    {
        if value.trim().is_empty() {
            target.remove("layeredCompactionPromptOverride");
        } else {
            target.insert(
                "layeredCompactionPromptOverride".to_string(),
                Value::String(value.to_string()),
            );
        }
    }
    merge_bool_setting(target, source, "layeredCompactionModelOverrideEnabled");
    if let Some(value) = source
        .get("layeredCompactionModelUsage")
        .and_then(Value::as_str)
    {
        if matches!(value, "cacheMiss" | "default") {
            target.insert(
                "layeredCompactionModelUsage".to_string(),
                Value::String(value.to_string()),
            );
        }
    }
    if let Some(value) = source.get("layeredCompactionModels") {
        let mut models = serde_json::from_value::<LayeredCompactionModels>(value.clone())
            .context("独立压缩模型配置格式无效，未写入配置文件")?;
        models.gpt = models.gpt.trim().to_string();
        models.claude = models.claude.trim().to_string();
        models.other = models.other.trim().to_string();
        target.insert(
            "layeredCompactionModels".to_string(),
            serde_json::to_value(models)?,
        );
    }
    if let Some(value) = source.get("layeredCompactionModel").and_then(Value::as_str) {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            target.remove("layeredCompactionModel");
        } else {
            target.insert(
                "layeredCompactionModel".to_string(),
                Value::String(trimmed.to_string()),
            );
        }
    }
    if let Some(value) = source.get("remoteAccess") {
        let current = target
            .get("remoteAccess")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));
        let mut remote =
            serde_json::to_value(serde_json::from_value::<RemoteAccessSettings>(current)?)?;
        let object = value.as_object().context("远程访问设置格式无效")?;
        let target_object = remote.as_object_mut().context("远程访问设置格式无效")?;
        for (key, value) in object {
            if target_object.contains_key(key) {
                target_object.insert(key.clone(), value.clone());
            }
        }
        let desktop_port = target
            .get("harness")
            .and_then(|harness| harness.get("desktopPort"))
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
            .unwrap_or(DEFAULT_DESKTOP_PORT);
        serde_json::from_value::<RemoteAccessSettings>(remote.clone())?
            .validate_for_desktop_port(desktop_port)?;
        target.insert("remoteAccess".into(), remote);
    }
    if let Some(value) = source.get("relayProfiles").and_then(Value::as_array) {
        let profiles = serde_json::from_value::<Vec<RelayProfile>>(Value::Array(value.clone()))
            .context("渠道列表格式无效，未写入配置文件")?;
        target.insert("relayProfiles".to_string(), serde_json::to_value(profiles)?);
    }
    if let Some(value) = source.get("activeRelayId").and_then(Value::as_str) {
        target.insert(
            "activeRelayId".to_string(),
            Value::String(value.to_string()),
        );
    }
    if let Some(value) = source
        .get("aggregateRelayProfiles")
        .and_then(Value::as_array)
    {
        let groups =
            serde_json::from_value::<Vec<AggregateRelayProfile>>(Value::Array(value.clone()))
                .context("聚合路由列表格式无效，未写入配置文件")?;
        target.insert(
            "aggregateRelayProfiles".to_string(),
            serde_json::to_value(groups)?,
        );
    }
    if let Some(value) = source.get("activeAggregateRelayId").and_then(Value::as_str) {
        target.insert(
            "activeAggregateRelayId".to_string(),
            Value::String(value.to_string()),
        );
    }
    merge_bool_setting(target, source, "cliWrapperEnabled");
    if let Some(value) = source.get("cliWrapperBaseUrl").and_then(Value::as_str) {
        target.insert(
            "cliWrapperBaseUrl".to_string(),
            Value::String(value.to_string()),
        );
    }
    if let Some(value) = source.get("cliWrapperApiKey").and_then(Value::as_str) {
        target.insert(
            "cliWrapperApiKey".to_string(),
            Value::String(value.to_string()),
        );
    }
    if let Some(value) = source.get("cliWrapperApiKeyEnv").and_then(Value::as_str) {
        target.insert(
            "cliWrapperApiKeyEnv".to_string(),
            Value::String(if value.is_empty() {
                default_api_key_env()
            } else {
                value.to_string()
            }),
        );
    }
    Ok(())
}

fn merge_bool_setting(target: &mut Map<String, Value>, source: &Map<String, Value>, key: &str) {
    if let Some(value) = source.get(key).and_then(Value::as_bool) {
        target.insert(key.to_string(), Value::Bool(value));
    }
}

fn settings_to_object(settings: &BackendSettings) -> Map<String, Value> {
    match serde_json::to_value(settings).unwrap_or_else(|_| Value::Object(Map::new())) {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// 所有配置与状态文件（设置、回执、各会话存档、凭据等）共用的落盘入口。
pub fn atomic_write(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("failed to create directory {}", parent.display()))?;
    }
    if atomic_write_blocked_for_tests(path) {
        anyhow::bail!(
            "failed to write temp file for {}: blocked for tests",
            path.display()
        );
    }

    let temp_path = temp_path_for(path);
    let written = (|| -> anyhow::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&temp_path)
            .with_context(|| format!("failed to write temp file {}", temp_path.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("failed to write temp file {}", temp_path.display()))?;
        file.sync_all()
            .with_context(|| format!("failed to flush temp file {}", temp_path.display()))?;
        drop(file);
        replace_file(&temp_path, path).with_context(|| {
            format!(
                "failed to replace {} with {}",
                path.display(),
                temp_path.display()
            )
        })
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temp_path);
        return written;
    }
    sync_parent_directory(path);
    Ok(())
}

#[cfg(unix)]
fn sync_parent_directory(path: &Path) {
    if let Some(parent) = path.parent()
        && let Ok(directory) = fs::File::open(parent)
    {
        let _ = directory.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent_directory(_path: &Path) {}

static BLOCKED_ATOMIC_WRITES: AtomicUsize = AtomicUsize::new(0);

fn blocked_atomic_write_paths() -> &'static Mutex<HashSet<PathBuf>> {
    static PATHS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    PATHS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn atomic_write_blocked_for_tests(path: &Path) -> bool {
    BLOCKED_ATOMIC_WRITES.load(Ordering::Acquire) != 0
        && blocked_atomic_write_paths()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains(path)
}

pub fn block_atomic_writes_for_tests(path: &Path) -> BlockedAtomicWrite {
    blocked_atomic_write_paths()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(path.to_path_buf());
    BLOCKED_ATOMIC_WRITES.fetch_add(1, Ordering::AcqRel);
    BlockedAtomicWrite(path.to_path_buf())
}

pub struct BlockedAtomicWrite(PathBuf);

impl Drop for BlockedAtomicWrite {
    fn drop(&mut self) {
        blocked_atomic_write_paths()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.0);
        BLOCKED_ATOMIC_WRITES.fetch_sub(1, Ordering::AcqRel);
    }
}

fn replace_file(temp_path: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::Win32::Storage::FileSystem::{
            MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
        };
        use windows::core::PCWSTR;

        let source = temp_path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        let target = path
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(target.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
            .map_err(std::io::Error::other)
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(temp_path, path)
    }
}

fn temp_path_for(path: &Path) -> PathBuf {
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    let mut name = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(format!(".{}-{sequence}.tmp", std::process::id()));
    path.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_dir() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "elves-core-settings-test-{}-{}",
            std::process::id(),
            NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn settings_default_and_gateway_routing_readiness() {
        let mut settings = BackendSettings::default();
        assert!(settings.relay_profiles_enabled);
        assert_eq!(
            settings.local_proxy_startup_enabled,
            default_local_proxy_startup_enabled()
        );
        assert!(!settings.lan_proxy_enabled);
        assert!(!settings.active_relay_uses_protocol_proxy());
        assert!(settings.remote_access.validate().is_ok());

        settings.relay_profiles.push(RelayProfile {
            id: "gw-1".into(),
            name: "主网关".into(),
            base_url: "https://relay.example.com/v1".into(),
            api_key: "sk-test".into(),
            enabled: true,
            weight: 2,
            ..RelayProfile::default()
        });
        settings.active_relay_id = "gw-1".into();
        assert!(settings.active_relay_uses_protocol_proxy());

        settings.relay_profiles[0].enabled = false;
        assert!(!settings.active_relay_uses_protocol_proxy());
    }

    #[test]
    fn migrates_v1_settings_and_drops_removed_proxy_fields() {
        let dir = temp_dir();
        let store = SettingsStore::new(dir.join("settings.json"));
        let v1 = json!({
            "settingsVersion": 1,
            "relayProfilesEnabled": true,
            "localProxyStartupEnabled": true,
            "lanProxyEnabled": true,
            "layeredCompactionEnabled": true,
            "relayCommonConfigContents": "model = \"gpt-5.4\"\n",
            "activeRelayId": "agg-1",
            "activeAggregateRelayId": "agg-1",
            "relayProfiles": [
                {
                    "id": "default",
                    "name": "官方账号",
                    "relayMode": "official",
                    "upstreamBaseUrl": ""
                },
                {
                    "id": "p1",
                    "name": "一号中转",
                    "relayMode": "pureApi",
                    "upstreamBaseUrl": "https://one.example.com/v1",
                    "authContents": "{\"OPENAI_API_KEY\":\"sk-one\"}",
                    "modelMappings": [{"requestModel":"gpt-5.4","protocol":"responses"}],
                    "responsesWebsocketEnabled": true
                },
                {
                    "id": "p2",
                    "name": "二号中转",
                    "relayMode": "mixedApi",
                    "configContents": "model_provider = \"r2\"\n[model_providers.r2]\nbase_url = \"https://two.example.com\"\nexperimental_bearer_token = \"sk-two\"\n"
                },
                {
                    "id": "agg-1",
                    "name": "主聚合",
                    "relayMode": "aggregate"
                }
            ],
            "aggregateRelayProfiles": [
                {
                    "id": "agg-1",
                    "name": "主聚合",
                    "strategy": "failover",
                    "members": [
                        {"relayId": "p1", "weight": 3},
                        {"relayId": "missing", "weight": 1},
                        {"relayId": "p2", "weight": 1}
                    ]
                }
            ]
        });
        fs::write(store.path(), serde_json::to_vec_pretty(&v1).unwrap()).unwrap();

        let loaded = store.load().unwrap();
        assert_eq!(loaded.relay_profiles.len(), 2);
        assert_eq!(loaded.relay_profiles[0].id, "p1");
        assert_eq!(
            loaded.relay_profiles[0].base_url,
            "https://one.example.com/v1"
        );
        assert_eq!(loaded.relay_profiles[0].api_key, "sk-one");
        assert_eq!(loaded.relay_profiles[1].id, "p2");
        assert_eq!(loaded.relay_profiles[1].base_url, "https://two.example.com");
        assert_eq!(loaded.relay_profiles[1].api_key, "sk-two");
        let agg = loaded.active_aggregate_relay_profile().unwrap();
        assert_eq!(agg.id, "agg-1");
        assert_eq!(agg.members.len(), 2);
        assert!(loaded.active_relay_uses_protocol_proxy());

        store.save(&loaded).unwrap();
        let raw: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert_eq!(raw["settingsVersion"], SETTINGS_FORMAT_VERSION);
        // 恢复自定义上下文压缩后，旧配置中的 layeredCompactionEnabled 应完整保留。
        assert_eq!(raw["layeredCompactionEnabled"], true);
        assert!(raw.get("relayCommonConfigContents").is_none());
        assert!(raw["relayProfiles"][0].get("modelMappings").is_none());
        assert!(raw["relayProfiles"][0].get("authContents").is_none());
    }

    #[test]
    fn settings_store_update_persists_layered_compaction_settings() {
        let dir = temp_dir();
        let store = SettingsStore::new(dir.join("settings.json"));

        let updated = store
            .update(json!({
                "layeredCompactionEnabled": true,
                "layeredCompactionRetainRecentRoundEnabled": true,
                "layeredCompactionRetainTokens": 24000,
                "layeredCompactionPromptOverride": "Preserve the active task",
                "layeredCompactionModelOverrideEnabled": true,
                "layeredCompactionModelUsage": "default",
                "layeredCompactionModels": {
                    "gpt": "gpt-compact",
                    "claude": "claude-compact",
                    "other": "other-compact"
                },
                "layeredCompactionModel": ""
            }))
            .unwrap();

        assert!(updated.layered_compaction_enabled);
        assert!(updated.layered_compaction_retain_recent_round_enabled);
        assert_eq!(updated.layered_compaction_retain_tokens, 24_000);
        assert_eq!(
            updated.layered_compaction_prompt_override,
            "Preserve the active task"
        );
        assert!(updated.layered_compaction_model_override_enabled);
        assert_eq!(
            updated.layered_compaction_model_usage,
            LayeredCompactionModelUsage::Default
        );
        assert_eq!(updated.layered_compaction_models.gpt, "gpt-compact");
        assert_eq!(updated.layered_compaction_models.claude, "claude-compact");
        assert_eq!(updated.layered_compaction_models.other, "other-compact");
        assert_eq!(store.load().unwrap(), updated);
        assert!(updated.should_use_independent_compaction_model(true));
        assert_eq!(
            updated.compaction_model_for_family(crate::model_capabilities::ModelFamily::Claude),
            "claude-compact"
        );

        let cleared = store
            .update(json!({
                "layeredCompactionPromptOverride": "   ",
                "layeredCompactionRetainTokens": 120000
            }))
            .unwrap();
        assert_eq!(cleared.layered_compaction_prompt_override, "");
        assert_eq!(
            cleared.layered_compaction_retain_tokens,
            crate::layered_compaction::MAX_RETAIN_TOKENS
        );
    }

    #[test]
    fn refuses_to_overwrite_future_settings_version_and_quarantines_corrupt_json() {
        let dir = temp_dir();
        let store = SettingsStore::new(dir.join("settings.json"));
        fs::write(
            store.path(),
            serde_json::to_vec(&json!({ "settingsVersion": SETTINGS_FORMAT_VERSION + 1 })).unwrap(),
        )
        .unwrap();
        assert!(store.save(&BackendSettings::default()).is_err());

        fs::write(store.path(), b"{corrupt json").unwrap();
        assert!(store.load().is_err());
        store.save(&BackendSettings::default()).unwrap();
        let has_quarantine = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"));
        assert!(has_quarantine);
    }

    #[test]
    fn infers_default_protocol_family_from_model_name() {
        assert_eq!(
            infer_relay_protocol_for_model("gpt-5.4"),
            RelayProtocol::Responses
        );
        assert_eq!(
            infer_relay_protocol_for_model("o4-mini"),
            RelayProtocol::Responses
        );
        assert_eq!(
            infer_relay_protocol_for_model("claude-opus-4-6"),
            RelayProtocol::Anthropic
        );
        assert_eq!(
            infer_relay_protocol_for_model("gemini-4-neon"),
            RelayProtocol::Gemini
        );
        assert_eq!(
            infer_relay_protocol_for_model("deepseek-reasoner"),
            RelayProtocol::ChatCompletions
        );
    }

    #[test]
    fn normalize_gateway_settings_clears_whitespace_only_prompt_override() {
        let dir = temp_dir();
        let store = SettingsStore::new(dir.join("settings.json"));
        let settings = BackendSettings {
            layered_compaction_enabled: true,
            layered_compaction_prompt_override: "  \t\r\n  ".to_string(),
            ..BackendSettings::default()
        };
        store.save(&settings).unwrap();
        let loaded = store.load().unwrap();
        assert_eq!(loaded.layered_compaction_prompt_override, "");
        let raw: Value = serde_json::from_slice(&fs::read(store.path()).unwrap()).unwrap();
        assert!(raw.get("layeredCompactionPromptOverride").is_none());

        // 磁盘已有纯空白值时，load 也应归空。
        let mut with_blank = raw.as_object().unwrap().clone();
        with_blank.insert("layeredCompactionPromptOverride".into(), json!("   \n "));
        fs::write(
            store.path(),
            serde_json::to_vec_pretty(&Value::Object(with_blank)).unwrap(),
        )
        .unwrap();
        assert_eq!(store.load().unwrap().layered_compaction_prompt_override, "");
    }
}
