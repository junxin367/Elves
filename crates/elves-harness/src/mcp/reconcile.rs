//! 统一 MCP 矩阵对账、未纳管/差异发现与远程硬脱敏投影（纯函数，零 I/O）。
use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use super::driver::{project_cwd_for_target, project_stdio_for_target};
use super::model::{
    McpServer, McpTransport, NativeInstanceSnapshot, RegistryDocument, mask_url_preview,
    requires_wsl_override, validate_server,
};

fn format_target_preview(server: &McpServer) -> String {
    match server.transport {
        McpTransport::Stdio => {
            let Some(stdio) = &server.stdio else {
                return String::new();
            };
            if stdio.args.is_empty() {
                stdio.command.clone()
            } else {
                format!("{} {}", stdio.command, stdio.args.join(" "))
            }
        }
        McpTransport::Http | McpTransport::Sse => server
            .remote
            .as_ref()
            .map(|r| mask_url_preview(&r.url))
            .unwrap_or_default(),
    }
}

/// 判定目标实例原生条目是否与统一仓库规范存在实质性漂移（忽略仅由 Windows↔WSL 投影引起的可预期差异）。
pub(crate) fn entry_drifted_from_registry(
    managed: &McpServer,
    native: &McpServer,
    backend: &str,
    is_wsl: bool,
) -> bool {
    if managed.transport != native.transport {
        // Codex / Antigravity 原生不区分 sse/http 的 type 键；Claude 原生严格区分 type="http"/"sse"，不得忽略差异。
        let both_remote = backend != "claude"
            && matches!(managed.transport, McpTransport::Http | McpTransport::Sse)
            && matches!(native.transport, McpTransport::Http | McpTransport::Sse);
        if !both_remote {
            return true;
        }
    }
    match managed.transport {
        McpTransport::Stdio => {
            let Ok((expected_cmd, expected_args)) = project_stdio_for_target(managed, is_wsl) else {
                return true;
            };
            let Some(managed_stdio) = &managed.stdio else {
                return true;
            };
            let Some(native_stdio) = &native.stdio else {
                return true;
            };
            let expected_cwd = project_cwd_for_target(managed_stdio.cwd.as_deref(), is_wsl);
            expected_cmd != native_stdio.command
                || expected_args != native_stdio.args
                || managed_stdio.env != native_stdio.env
                || expected_cwd != native_stdio.cwd
        }
        McpTransport::Http | McpTransport::Sse => {
            let Some(managed_remote) = &managed.remote else {
                return true;
            };
            let Some(native_remote) = &native.remote else {
                return true;
            };
            managed_remote.url != native_remote.url
                || managed_remote.headers != native_remote.headers
        }
    }
}

/// 合并统一仓库与全部实例的实时快照，生成最终接口响应。
///
/// 安全红线（见 product-behavior.md）：当 `redact_sensitive == true`（远程网页 / PWA / Android）时，
/// 严格剥离 `command`、`args`、`env`、`cwd`、`wslCommand`、`url`、`headers`、`configPath`、`targetPreview`
/// 与 `discovered`，确保任何凭据或命令原文绝不下发到网络端。
pub(crate) fn build_matrix_response(
    registry: &RegistryDocument,
    registry_revision: &str,
    snapshots: &[NativeInstanceSnapshot],
    is_desktop: bool,
    read_only: bool,
) -> Value {
    let redact_sensitive = !is_desktop;
    let desktop_management = is_desktop && !read_only;

    // 1. 实例列头清单与各实例已开启服务计数（仅统计统一仓库内服务，与矩阵勾选框数量严格一致）
    let instances_json: Vec<Value> = snapshots
        .iter()
        .map(|snap| {
            let enabled_count = if snap.available {
                registry
                    .servers
                    .keys()
                    .filter(|id| snap.entries.get(*id).is_some_and(|entry| entry.enabled))
                    .count()
            } else {
                0
            };
            let mut obj = Map::new();
            obj.insert("id".into(), json!(snap.target.id));
            obj.insert("backend".into(), json!(snap.target.backend));
            obj.insert("name".into(), json!(snap.target.name));
            obj.insert("label".into(), json!(snap.target.label));
            obj.insert("environmentId".into(), json!(snap.target.environment_id));
            obj.insert("distribution".into(), json!(snap.target.distribution));
            obj.insert("user".into(), json!(snap.target.user));
            obj.insert("isWsl".into(), json!(snap.target.is_wsl));
            obj.insert(
                "hiddenInSidebar".into(),
                json!(snap.target.hidden_in_sidebar),
            );
            obj.insert("available".into(), json!(snap.available));
            if let Some(error) = &snap.error {
                obj.insert("error".into(), json!(error));
            }
            obj.insert("revision".into(), json!(snap.revision));
            obj.insert("enabledCount".into(), json!(enabled_count));
            if !redact_sensitive {
                obj.insert("configPath".into(), json!(snap.target.config_path_display));
            }
            Value::Object(obj)
        })
        .collect();

    // 2. 统一纳管服务矩阵行（按名称忽略大小写稳定排序）
    let mut managed_servers: Vec<&McpServer> = registry.servers.values().collect();
    managed_servers.sort_by(|a, b| {
        a.id.to_ascii_lowercase()
            .cmp(&b.id.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });

    let servers_json: Vec<Value> = managed_servers
        .iter()
        .map(|server| {
            let mut enabled_map = Map::new();
            let mut drifted = Vec::new();
            for snap in snapshots {
                let is_on = snap.available
                    && snap
                        .entries
                        .get(&server.id)
                        .is_some_and(|entry| entry.enabled);
                enabled_map.insert(snap.target.id.clone(), json!(is_on));
                if is_on
                    && let Some(native) = snap.entries.get(&server.id)
                    && entry_drifted_from_registry(
                        server,
                        &native.server,
                        &snap.target.backend,
                        snap.target.is_wsl,
                    )
                {
                    drifted.push(snap.target.id.clone());
                }
            }
            let has_wsl_override = server
                .stdio
                .as_ref()
                .and_then(|s| s.wsl_command.as_deref())
                .is_some_and(|s| !s.trim().is_empty());

            let mut row = Map::new();
            row.insert("id".into(), json!(server.id));
            row.insert("transport".into(), json!(server.transport.as_str()));
            row.insert("enabled".into(), Value::Object(enabled_map));
            row.insert("driftedInstances".into(), json!(drifted));
            row.insert(
                "requiresWslOverride".into(),
                json!(requires_wsl_override(server)),
            );
            row.insert("hasWslOverride".into(), json!(has_wsl_override));

            if !redact_sensitive {
                row.insert("targetPreview".into(), json!(format_target_preview(server)));
                row.insert("updatedAt".into(), json!(server.updated_at));
                match server.transport {
                    McpTransport::Stdio => {
                        if let Some(stdio) = &server.stdio {
                            row.insert("command".into(), json!(stdio.command));
                            row.insert("args".into(), json!(stdio.args));
                            row.insert("env".into(), json!(stdio.env));
                            if let Some(cwd) = &stdio.cwd {
                                row.insert("cwd".into(), json!(cwd));
                            }
                            if let Some(wsl_cmd) = &stdio.wsl_command {
                                row.insert("wslCommand".into(), json!(wsl_cmd));
                            }
                            if let Some(wsl_args) = &stdio.wsl_args {
                                row.insert("wslArgs".into(), json!(wsl_args));
                            }
                        }
                    }
                    McpTransport::Http | McpTransport::Sse => {
                        if let Some(remote) = &server.remote {
                            row.insert("url".into(), json!(remote.url));
                            row.insert("headers".into(), json!(remote.headers));
                        }
                    }
                }
            }
            Value::Object(row)
        })
        .collect();

    // 3. 未纳管与差异发现列表（仅本机桌面端下发，远程端始终为空数组）
    let discovered_json = if redact_sensitive {
        Vec::new()
    } else {
        build_discovered_candidates(registry, snapshots)
    };

    json!({
        "ok": true,
        "registryRevision": registry_revision,
        "desktopManagement": desktop_management,
        "remoteMasked": redact_sensitive,
        "readOnly": read_only,
        "instances": instances_json,
        "servers": servers_json,
        "discovered": discovered_json,
    })
}

fn build_discovered_candidates(
    registry: &RegistryDocument,
    snapshots: &[NativeInstanceSnapshot],
) -> Vec<Value> {
    struct CandidateAcc<'a> {
        id: String,
        primary_instance_id: String,
        primary_server: &'a McpServer,
        primary_is_local: bool,
        primary_enabled: bool,
        sources: Vec<String>,
        enabled_in: Vec<String>,
        conflict: bool,
        conflict_note: String,
    }

    let mut acc_map: BTreeMap<String, CandidateAcc<'_>> = BTreeMap::new();

    for snap in snapshots {
        if !snap.available {
            continue;
        }
        for (id, entry) in &snap.entries {
            // 与 import 共享同一规范校验标准，避免发现列表展示无法批量导入的非法原生条目。
            if validate_server(&entry.server).is_err() {
                continue;
            }
            if let Some(managed) = registry.servers.get(id) {
                // 已纳管项：仅当原生处于开启态且实质内容存在差异时列出，便于用户按需以实例配置覆盖更新仓库。
                if !entry.enabled
                    || !entry_drifted_from_registry(
                        managed,
                        &entry.server,
                        &snap.target.backend,
                        snap.target.is_wsl,
                    )
                {
                    continue;
                }
                acc_map
                    .entry(id.clone())
                    .and_modify(|acc| {
                        if !acc.sources.contains(&snap.target.id) {
                            acc.sources.push(snap.target.id.clone());
                        }
                        if entry.enabled && !acc.enabled_in.contains(&snap.target.id) {
                            acc.enabled_in.push(snap.target.id.clone());
                        }
                    })
                    .or_insert_with(|| CandidateAcc {
                        id: id.clone(),
                        primary_instance_id: snap.target.id.clone(),
                        primary_server: &entry.server,
                        primary_is_local: !snap.target.is_wsl,
                        primary_enabled: entry.enabled,
                        sources: vec![snap.target.id.clone()],
                        enabled_in: if entry.enabled {
                            vec![snap.target.id.clone()]
                        } else {
                            Vec::new()
                        },
                        conflict: true,
                        conflict_note: format!(
                            "Elves 仓库已有同名项，勾选后将以 {} 中的最新原生配置更新。",
                            snap.target.label
                        ),
                    });
            } else {
                // 尚未纳管项：按名称归并各实例来源，优先选本机 + 已开启的条目作为主定义。
                acc_map
                    .entry(id.clone())
                    .and_modify(|acc| {
                        if !acc.sources.contains(&snap.target.id) {
                            acc.sources.push(snap.target.id.clone());
                        }
                        if entry.enabled && !acc.enabled_in.contains(&snap.target.id) {
                            acc.enabled_in.push(snap.target.id.clone());
                        }
                        let prefer_new = (!acc.primary_enabled && entry.enabled)
                            || (acc.primary_enabled == entry.enabled
                                && !acc.primary_is_local
                                && !snap.target.is_wsl);
                        if prefer_new {
                            acc.primary_instance_id = snap.target.id.clone();
                            acc.primary_server = &entry.server;
                            acc.primary_is_local = !snap.target.is_wsl;
                            acc.primary_enabled = entry.enabled;
                        }
                    })
                    .or_insert_with(|| CandidateAcc {
                        id: id.clone(),
                        primary_instance_id: snap.target.id.clone(),
                        primary_server: &entry.server,
                        primary_is_local: !snap.target.is_wsl,
                        primary_enabled: entry.enabled,
                        sources: vec![snap.target.id.clone()],
                        enabled_in: if entry.enabled {
                            vec![snap.target.id.clone()]
                        } else {
                            Vec::new()
                        },
                        conflict: false,
                        conflict_note: String::new(),
                    });
            }
        }
    }

    let mut list: Vec<CandidateAcc<'_>> = acc_map.into_values().collect();
    list.sort_by(|a, b| {
        a.conflict
            .cmp(&b.conflict)
            .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
    });

    list.into_iter()
        .map(|acc| {
            json!({
                "id": acc.id,
                "sourceInstanceId": acc.primary_instance_id,
                "transport": acc.primary_server.transport.as_str(),
                "targetPreview": format_target_preview(acc.primary_server),
                "sources": acc.sources,
                "enabledIn": acc.enabled_in,
                "conflict": acc.conflict,
                "conflictNote": acc.conflict_note,
            })
        })
        .collect()
}
