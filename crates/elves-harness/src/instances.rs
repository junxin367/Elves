//! 会话类型注册表与运行环境实例；连接方式是实例能力，不是会话类型开关。
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::preferences::Environment;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionType {
    pub id: &'static str,
    pub label: &'static str,
    pub command: &'static str,
    pub detect_local: bool,
    pub local_adapter: bool,
    pub wsl_adapter: bool,
    pub instruction_file: &'static str,
}

// 用户要求未来可扩展多种类型；检测、分组和指令入口共用注册表，适配器就绪情况单独声明。
pub(super) const TYPES: &[SessionType] = &[
    SessionType {
        id: "codex",
        label: "Codex",
        command: "codex",
        detect_local: true,
        local_adapter: true,
        wsl_adapter: false,
        instruction_file: "AGENTS.md",
    },
    SessionType {
        id: "claude",
        label: "Claude",
        command: "claude",
        // 用户要求完整识别并接入本机 Windows Claude 与 WSL Claude，保持两套环境隔离。
        detect_local: true,
        local_adapter: true,
        wsl_adapter: true,
        instruction_file: "CLAUDE.md",
    },
    SessionType {
        id: "antigravity",
        label: "Antigravity",
        command: "agy",
        // 用户要求 Antigravity 同时识别并接入本机与 WSL 实例，且严格通过官方 CLI 的 ACP 协议处理。
        detect_local: true,
        local_adapter: true,
        wsl_adapter: true,
        instruction_file: "GEMINI.md",
    },
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Instance {
    pub id: String,
    pub backend: String,
    pub label: String,
    pub environment_id: String,
    pub distribution: String,
    pub user: String,
    pub executable: String,
    pub installed: bool,
    pub ready: bool,
    pub status: String,
    pub legacy_default: bool,
    pub connection_modes: Vec<&'static str>,
}

pub(super) fn id(backend: &str, distribution: &str, user: &str) -> String {
    if distribution.is_empty() {
        return format!("{backend}:local");
    }
    // 实例身份固定为类型、发行版和用户；升级可执行文件或重启进程不能重置开关或串用草稿。
    let identity = serde_json::to_vec(&(distribution.to_lowercase(), user)).unwrap();
    let digest = format!("{:x}", Sha256::digest(identity));
    format!("{backend}:wsl:{}", &digest[..24])
}

pub(super) fn label(backend: &str, distribution: &str, user: &str) -> String {
    // 用户要求实例名不拼接“本机”“WSL”标签，保留实际发行版；Claude 继续不附加 Linux 用户名。
    let kind = TYPES.iter().find(|kind| kind.id == backend);
    let mut parts = vec![kind.map_or(backend, |kind| kind.label)];
    if !distribution.is_empty() {
        parts.push(distribution);
        if !matches!(backend, "claude" | "antigravity") && !user.is_empty() {
            parts.push(user);
        }
    }
    parts.join(" · ")
}

pub(super) fn catalog(environments: &[Environment]) -> Vec<Instance> {
    environments
        .iter()
        .flat_map(|environment| {
            TYPES.iter().filter_map(move |kind| {
                let local = environment.distribution.is_empty();
                // 暂停识别的本机类型不展示旧检测结果，也不清除客户端已保存的实例偏好。
                if local && !kind.detect_local {
                    return None;
                }
                let executable = environment
                    .executables
                    .get(kind.id)
                    .cloned()
                    .unwrap_or_default();
                let installed = !executable.is_empty();
                // 用户要求（2026-12-06）：本机默认始终提供 Codex、Claude、Antigravity 三个实例，
                // 未安装时仍可在「设置 → 会话实例」中选中并一键安装；WSL 实例仍按实际检测到可执行文件展示。
                if !installed && !local {
                    return None;
                }
                let ready = installed
                    && environment.error.is_none()
                    && if local {
                        kind.local_adapter
                    } else {
                        kind.wsl_adapter
                    };
                Some(Instance {
                    id: id(kind.id, &environment.distribution, &environment.user),
                    backend: kind.id.into(),
                    label: label(kind.id, &environment.distribution, &environment.user),
                    environment_id: environment.id.clone(),
                    distribution: environment.distribution.clone(),
                    user: environment.user.clone(),
                    executable,
                    installed,
                    ready,
                    status: if !installed {
                        "未安装"
                    } else if ready {
                        "可接入"
                    } else {
                        "已检测，执行接入尚未支持"
                    }
                    .into(),
                    // 用户要求本机 Claude / Antigravity 默认关闭（legacy_default = false），由用户手动开启；
                    // 本机 Codex 仅在已安装时作为默认开启实例，避免未安装时在侧栏或新建会话误启用。
                    legacy_default: (local && kind.id == "codex" && installed)
                        || (!local && environment.configured && kind.id == "claude"),
                    // 用户要求 Codex 实例仅保留服务模式；Antigravity 严格通过官方 ACP 协议接入。
                    connection_modes: if ready && kind.id == "codex" {
                        vec!["service"]
                    } else if ready && kind.id == "antigravity" {
                        vec!["acp"]
                    } else if ready {
                        vec!["native"]
                    } else {
                        vec![]
                    },
                })
            })
        })
        .collect()
}

fn codex_row(value: &mut Value) {
    if let Some(row) = value.as_object_mut() {
        row.entry("backend").or_insert(json!("codex"));
        row.entry("instanceId").or_insert(json!("codex:local"));
        row.entry("instanceLabel")
            .or_insert_with(|| json!(label("codex", "", "")));
    }
}

pub(super) fn annotate_codex(value: &mut Value) {
    if let Some(thread) = value.get_mut("thread").filter(|thread| thread.is_object()) {
        codex_row(thread);
    }
    // 会话元数据只能补充已有列表/详情；写回执不能插入空字段，否则破坏幂等核对的原始结构。
    for key in ["recent", "pinnedThreads"] {
        for row in value
            .get_mut(key)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            codex_row(row);
        }
    }
    for project in value
        .get_mut("projects")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        for row in project
            .get_mut("threads")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            codex_row(row);
        }
    }
}

fn retain_enabled_instance_rows(container: &mut Value, field: &str, ids: &[String]) {
    if let Some(rows) = container.get_mut(field).and_then(Value::as_array_mut) {
        rows.retain(|row| {
            row["instanceId"]
                .as_str()
                .is_some_and(|id| ids.iter().any(|enabled| enabled == id))
        });
    }
}

pub(super) fn filter_sidebar(value: &mut Value, ids: &[String]) {
    for key in ["recent", "pinnedThreads"] {
        retain_enabled_instance_rows(value, key, ids);
    }
    for project in value
        .get_mut("projects")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        retain_enabled_instance_rows(project, "threads", ids);
    }
}

/// 校验实例是否属于目标后端、已就绪且在显式启用列表中。
pub(crate) fn is_ready_enabled_backend_instance(
    instance: &Instance,
    backend: &str,
    enabled: &[String],
) -> bool {
    instance.backend == backend && instance.ready && enabled.iter().any(|id| id == &instance.id)
}

/// 历史会话已知实例配置的轻量只读视图（供 Claude / Antigravity 共用实例回填）。
pub(crate) struct KnownInstanceConfig<'a> {
    pub id: String,
    pub distribution: &'a str,
    pub user: &'a str,
    pub executable: &'a str,
    pub is_local: bool,
}

/// 后端环境配置向 `append_known_backend_instances` 提供校验后实例信息的统一接口（ARCH-R25 共用）。
pub(crate) trait KnownInstanceConfigSource {
    fn known_instance_config(&self) -> Option<KnownInstanceConfig<'_>>;
}

macro_rules! impl_known_instance_config_source {
    ($ty:ty) => {
        impl crate::instances::KnownInstanceConfigSource for $ty {
            fn known_instance_config(&self) -> Option<crate::instances::KnownInstanceConfig<'_>> {
                self.validate().ok()?;
                Some(crate::instances::KnownInstanceConfig {
                    id: self.instance_id(),
                    distribution: &self.distribution,
                    user: &self.user,
                    executable: &self.executable,
                    is_local: self.is_local(),
                })
            }
        }
    };
}
pub(crate) use impl_known_instance_config_source;

/// 汇总指定后端历史会话中已知但可能暂未检测到的运行环境实例（ARCH-R25 Claude/Antigravity 共用唯一实现）。
/// 用户要求 WSL 改名或移除后，旧 WSL 实例直接不显示：
/// 历史会话所属 WSL 发行版已不在当前检测到的环境中时直接跳过，不回填幽灵实例；
/// 本机默认槽位及仍存在于当前系统中的 WSL 发行版维持原有历史会话状态标注。
pub(super) fn append_known_backend_instances<'a>(
    backend: &str,
    legacy_default_id: Option<&str>,
    configs: impl IntoIterator<Item = KnownInstanceConfig<'a>>,
    environments: &[Environment],
    instances: &mut Vec<Instance>,
) {
    for cfg in configs {
        if !cfg.is_local
            && !environments.iter().any(|env| {
                !env.distribution.is_empty()
                    && env.distribution.eq_ignore_ascii_case(cfg.distribution)
            })
        {
            continue;
        }
        if let Some(existing) = instances.iter_mut().find(|item| item.id == cfg.id) {
            // 本机默认槽位暂未检测到可执行文件但存在历史会话时，保留未安装状态以允许一键安装，并标注历史会话提示。
            if !existing.installed {
                existing.status = "已有会话，环境暂未检测到".into();
            }
            continue;
        }
        let legacy_default = legacy_default_id == Some(cfg.id.as_str());
        instances.push(Instance {
            id: cfg.id,
            backend: backend.into(),
            // 历史保留实例与已检测实例共用简化显示名，用户信息仍用于执行路由。
            label: label(backend, cfg.distribution, cfg.user),
            environment_id: if cfg.is_local {
                "local".into()
            } else {
                format!("wsl:{}", cfg.distribution)
            },
            distribution: cfg.distribution.to_owned(),
            user: cfg.user.to_owned(),
            executable: cfg.executable.to_owned(),
            // 非本机（如暂未启动的 WSL）已有历史会话保留项并非未安装默认槽位，保持 installed=true 以便查看历史或关闭显示。
            installed: !cfg.is_local,
            ready: false,
            status: "已有会话，环境暂未检测到".into(),
            legacy_default,
            connection_modes: vec![],
        });
    }
}

/// 按给定候选键顺序在侧栏 `projects` 数组中查找匹配 `project_id` 的项目条目。
/// 仅当 `project_id` 为字符串时匹配，避免 `null` 与缺失字段误相等。
pub(crate) fn find_sidebar_project_by_id<'a>(
    sidebar: &'a Value,
    project_id: &Value,
    keys: &[&str],
) -> Option<&'a Value> {
    if !project_id.is_string() {
        return None;
    }
    sidebar["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|project| keys.iter().any(|key| project[*key] == *project_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_sidebar_project_by_id_respects_keys_and_string_guard() {
        let sidebar = json!({
            "projects": [
                {
                    "id": "proj-1",
                    "desktopProjectId": "desk-1",
                    "serverProjectId": "srv-1",
                    "harnessProjectId": "har-1"
                },
                {
                    "id": "proj-2",
                    "harnessProjectId": "har-2"
                }
            ]
        });
        let three_keys = ["id", "desktopProjectId", "serverProjectId"];
        let four_keys = [
            "id",
            "desktopProjectId",
            "serverProjectId",
            "harnessProjectId",
        ];
        let cases = [
            (
                "match_id_three_keys",
                json!("proj-1"),
                three_keys.as_slice(),
                Some("proj-1"),
            ),
            (
                "match_desktop_three_keys",
                json!("desk-1"),
                three_keys.as_slice(),
                Some("proj-1"),
            ),
            (
                "match_server_three_keys",
                json!("srv-1"),
                three_keys.as_slice(),
                Some("proj-1"),
            ),
            (
                "skip_harness_with_three_keys",
                json!("har-2"),
                three_keys.as_slice(),
                None,
            ),
            (
                "match_harness_with_four_keys",
                json!("har-2"),
                four_keys.as_slice(),
                Some("proj-2"),
            ),
            (
                "ignore_null_project_id",
                Value::Null,
                four_keys.as_slice(),
                None,
            ),
            (
                "ignore_non_string_project_id",
                json!(123),
                four_keys.as_slice(),
                None,
            ),
            (
                "miss_unknown_id",
                json!("unknown"),
                four_keys.as_slice(),
                None,
            ),
        ];
        for (name, project_id, keys, expected_id) in cases {
            let actual = find_sidebar_project_by_id(&sidebar, &project_id, keys)
                .and_then(|project| project["id"].as_str());
            assert_eq!(actual, expected_id, "{name}");
        }
        assert!(find_sidebar_project_by_id(&json!({}), &json!("proj-1"), &four_keys).is_none());
    }
}
