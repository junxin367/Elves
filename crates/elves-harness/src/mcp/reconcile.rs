//! 统一 MCP 矩阵对账、未纳管发现、多来源差异标注与远程硬脱敏投影（纯函数，零 I/O）。
use std::collections::{BTreeMap, BTreeSet, HashSet};

use serde_json::{Map, Value, json};

use crate::extension_store::http::{check_instance_revision_conflict, offline_skip_item};

use super::driver::{project_stdio_for_target, project_stdio_spec};
use super::model::{
    McpError, McpServer, McpTransport, NativeInstanceSnapshot, RegistryDocument,
    canonical_windows_portable_command, mask_url_preview, validate_server,
    windows_drive_path_to_wsl, wsl_mnt_path_to_windows,
};

/// Codex App 每次启动自动改写的动态命名管道环境变量：仅在比对 `node_repl` 漂移时跳过，不改动实际落盘内容。
const CODEX_DYNAMIC_ENV_KEYS: &[&str] = &["SKY_CUA_NATIVE_PIPE_DIRECTORY"];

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

fn filter_env_for_compare(
    env: &BTreeMap<String, String>,
    backend: &str,
    server_id: &str,
) -> BTreeMap<String, String> {
    if backend != "codex" || server_id != "node_repl" {
        return env.clone();
    }
    env.iter()
        .filter(|(k, _)| !CODEX_DYNAMIC_ENV_KEYS.contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

fn diff_map_keys(a: &BTreeMap<String, String>, b: &BTreeMap<String, String>) -> Vec<String> {
    let mut keys: BTreeSet<&str> = BTreeSet::new();
    for k in a.keys() {
        keys.insert(k.as_str());
    }
    for k in b.keys() {
        keys.insert(k.as_str());
    }
    keys.into_iter()
        .filter(|k| a.get(*k) != b.get(*k))
        .map(ToOwned::to_owned)
        .collect()
}

fn format_diff_keys(prefix: &str, keys: &[String]) -> String {
    if keys.is_empty() {
        return prefix.to_owned();
    }
    let shown: Vec<&str> = keys.iter().take(3).map(String::as_str).collect();
    if keys.len() > 3 {
        format!("{prefix}（{} 等 {} 项）", shown.join("、"), keys.len())
    } else {
        format!("{prefix}（{}）", shown.join("、"))
    }
}

/// 比较规范配置与目标实例原生配置的实质性差异，返回可读摘要列表（空表示等价一致）。
///
/// 用户要求（2026-12-09）：
/// - 实际数据相同、仅配置写法不同（如 Windows `cmd /c npx` vs `npx`、Windows↔WSL 自动投影、
///   Codex App 动态刷新的 `node_repl` 管道变量）不判为差异；
/// - 摘要仅包含字段类别与键名，绝不暴露任何环境变量、请求头或 URL 凭据明文。
pub(crate) fn describe_entry_diffs(
    managed: &McpServer,
    native: &McpServer,
    backend: &str,
    is_wsl: bool,
) -> Vec<String> {
    if managed.transport != native.transport {
        // Codex / Antigravity 原生不区分 sse/http 的 type 键；Claude 原生严格区分 type="http"/"sse"，不得忽略差异。
        let both_remote = backend != "claude"
            && matches!(managed.transport, McpTransport::Http | McpTransport::Sse)
            && matches!(native.transport, McpTransport::Http | McpTransport::Sse);
        if !both_remote {
            return vec!["传输协议不同".into()];
        }
    }
    let mut diffs = Vec::new();
    match managed.transport {
        McpTransport::Stdio => {
            let Ok(projected) = project_stdio_spec(managed, is_wsl) else {
                return vec!["启动命令不兼容".into()];
            };
            let Some(native_stdio) = &native.stdio else {
                return vec!["缺少 stdio 启动命令".into()];
            };
            let (proj_cmd, proj_args, nat_cmd, nat_args) = if is_wsl {
                (
                    projected.command,
                    projected.args,
                    native_stdio.command.clone(),
                    native_stdio.args.clone(),
                )
            } else {
                let (pc, pa) =
                    canonical_windows_portable_command(&projected.command, &projected.args);
                let (nc, na) =
                    canonical_windows_portable_command(&native_stdio.command, &native_stdio.args);
                (pc, pa, nc, na)
            };
            if proj_cmd != nat_cmd || proj_args != nat_args {
                diffs.push("启动命令或参数不同".into());
            }
            let proj_env = filter_env_for_compare(&projected.env, backend, &managed.id);
            let nat_env = filter_env_for_compare(&native_stdio.env, backend, &managed.id);
            let env_diff_keys = diff_map_keys(&proj_env, &nat_env);
            if !env_diff_keys.is_empty() {
                diffs.push(format_diff_keys("环境变量不同", &env_diff_keys));
            }
            if projected.cwd != native_stdio.cwd {
                diffs.push("工作目录不同".into());
            }
        }
        McpTransport::Http | McpTransport::Sse => {
            let Some(managed_remote) = &managed.remote else {
                return vec!["缺少远程服务地址".into()];
            };
            let Some(native_remote) = &native.remote else {
                return vec!["缺少远程服务地址".into()];
            };
            if managed_remote.url != native_remote.url {
                let base_a = managed_remote.url.split('?').next().unwrap_or("");
                let base_b = native_remote.url.split('?').next().unwrap_or("");
                if !base_a.is_empty() && base_a == base_b {
                    diffs.push("服务地址参数不同".into());
                } else {
                    diffs.push("服务地址不同".into());
                }
            }
            let header_diff_keys = diff_map_keys(&managed_remote.headers, &native_remote.headers);
            if !header_diff_keys.is_empty() {
                diffs.push(format_diff_keys("请求头不同", &header_diff_keys));
            }
        }
    }
    diffs
}

/// 判定目标实例原生条目是否与统一仓库规范存在实质性漂移（忽略跨平台投影与等价包装差异）。
pub(crate) fn entry_drifted_from_registry(
    managed: &McpServer,
    native: &McpServer,
    backend: &str,
    is_wsl: bool,
) -> bool {
    !describe_entry_diffs(managed, native, backend, is_wsl).is_empty()
}

/// 对单个 MCP 目标实例快照执行统一写前预检：
/// 1. 离线实例记入 `skipped_offline`（提供 `seen_offline` 时跨服务去重）并返回 `Ok(false)`；
/// 2. 在线实例由 `should_include` 判定是否纳入同步目标（不满足返回 `Ok(false)`）；
/// 3. 按 `action_label` 校验实例配置修订号 CAS 冲突，并在 WSL `stdio` 场景预检跨系统命令投影兼容性。
pub(crate) fn preflight_mcp_target_snapshot(
    snap: &NativeInstanceSnapshot,
    server: &McpServer,
    expected_instance_revs: &BTreeMap<String, String>,
    action_label: &str,
    skipped_offline: &mut Vec<Value>,
    seen_offline: Option<&mut HashSet<String>>,
    should_include: impl FnOnce(&NativeInstanceSnapshot) -> bool,
) -> Result<bool, McpError> {
    if !snap.available {
        let should_record = match seen_offline {
            Some(seen) => seen.insert(snap.target.id.clone()),
            None => true,
        };
        if should_record {
            skipped_offline.push(offline_skip_item(
                &snap.target.id,
                &snap.target.label,
                snap.error.as_deref(),
            ));
        }
        return Ok(false);
    }
    if !should_include(snap) {
        return Ok(false);
    }
    check_instance_revision_conflict::<McpError>(
        &snap.target.id,
        &snap.target.label,
        &snap.revision,
        expected_instance_revs,
        "配置文件",
        action_label,
    )?;
    if snap.target.is_wsl && server.transport == McpTransport::Stdio {
        let _ = project_stdio_for_target(server, true)?;
    }
    Ok(true)
}

/// 比较两个未纳管来源实例上的同名原生配置是否等价：
/// - 若一边为本机 Windows、另一边为 WSL，将 Windows 侧作为规范投影至 WSL 再比对，避免把自动可适配的写法误判成冲突；
/// - 若两端环境相同，直接按该环境的等价比对规则比较（自动兼容 Windows `cmd /c <portable>` 与 Codex 动态管道）。
fn describe_unmanaged_pair_diffs(
    primary_server: &McpServer,
    primary_backend: &str,
    primary_is_wsl: bool,
    other_server: &McpServer,
    other_backend: &str,
    other_is_wsl: bool,
) -> Vec<String> {
    let effective_backend = if primary_backend == "claude" || other_backend == "claude" {
        "claude"
    } else if primary_backend == "codex" || other_backend == "codex" {
        "codex"
    } else {
        other_backend
    };
    if !primary_is_wsl && other_is_wsl {
        return describe_entry_diffs(primary_server, other_server, effective_backend, true);
    }
    if primary_is_wsl && !other_is_wsl {
        return describe_entry_diffs(other_server, primary_server, effective_backend, true);
    }
    describe_entry_diffs(
        primary_server,
        other_server,
        effective_backend,
        other_is_wsl,
    )
}

/// 用于在多个来源预览文本相同但内部凭据/参数值不同时做分组编号（绝不暴露明文，仅在内存内相等分组）。
fn source_secret_signature(server: &McpServer, backend: &str, is_wsl: bool) -> String {
    match server.transport {
        McpTransport::Stdio => {
            let Some(stdio) = &server.stdio else {
                return String::new();
            };
            let normalized_env = if is_wsl {
                project_stdio_spec(server, false)
                    .map(|p| p.env)
                    .unwrap_or_else(|_| stdio.env.clone())
            } else {
                stdio.env.clone()
            };
            let env = filter_env_for_compare(&normalized_env, backend, &server.id);
            let normalized_cwd = stdio
                .cwd
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|c| {
                    if is_wsl {
                        wsl_mnt_path_to_windows(c).unwrap_or_else(|| c.to_owned())
                    } else if let Some(wsl) = windows_drive_path_to_wsl(c) {
                        wsl_mnt_path_to_windows(&wsl).unwrap_or(wsl)
                    } else {
                        c.to_owned()
                    }
                });
            serde_json::to_string(&(env, normalized_cwd)).unwrap_or_default()
        }
        McpTransport::Http | McpTransport::Sse => {
            let Some(remote) = &server.remote else {
                return String::new();
            };
            serde_json::to_string(&(&remote.url, &remote.headers)).unwrap_or_default()
        }
    }
}

fn variant_label_for_index(idx: usize) -> String {
    if idx < 26 {
        let ch = (b'A' + idx as u8) as char;
        format!("凭据版本 {ch}")
    } else {
        format!("凭据版本 {}", idx + 1)
    }
}

/// 合并统一仓库与全部实例的实时快照，生成最终接口响应。
///
/// 安全红线（见 docs/product-standards/core/instances.md#mcp-管理）：当 `redact_sensitive == true`（远程网页 / PWA / Android）时，
/// 严格剥离 `command`、`args`、`env`、`cwd`、`url`、`headers`、`configPath`、`targetPreview`、
/// `instanceDiffs` 与 `discovered`，确保任何凭据或命令原文绝不下发到网络端。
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
            let mut instance_diffs = Vec::new();
            for snap in snapshots {
                let is_on = snap.available
                    && snap
                        .entries
                        .get(&server.id)
                        .is_some_and(|entry| entry.enabled);
                enabled_map.insert(snap.target.id.clone(), json!(is_on));
                if is_on && let Some(native) = snap.entries.get(&server.id) {
                    let diffs = describe_entry_diffs(
                        server,
                        &native.server,
                        &snap.target.backend,
                        snap.target.is_wsl,
                    );
                    if !diffs.is_empty() {
                        drifted.push(snap.target.id.clone());
                        if !redact_sensitive {
                            instance_diffs.push(json!({
                                "instanceId": snap.target.id,
                                "summary": diffs,
                                "targetPreview": format_target_preview(&native.server),
                            }));
                        }
                    }
                }
            }
            let mut row = Map::new();
            row.insert("id".into(), json!(server.id));
            row.insert("transport".into(), json!(server.transport.as_str()));
            row.insert("enabled".into(), Value::Object(enabled_map));
            row.insert("driftedInstances".into(), json!(drifted));

            if !redact_sensitive {
                row.insert("targetPreview".into(), json!(format_target_preview(server)));
                row.insert("updatedAt".into(), json!(server.updated_at));
                if !instance_diffs.is_empty() {
                    row.insert("instanceDiffs".into(), Value::Array(instance_diffs));
                }
                match server.transport {
                    McpTransport::Stdio => {
                        if let Some(stdio) = &server.stdio {
                            row.insert("command".into(), json!(stdio.command));
                            row.insert("args".into(), json!(stdio.args));
                            row.insert("env".into(), json!(stdio.env));
                            if let Some(cwd) = &stdio.cwd {
                                row.insert("cwd".into(), json!(cwd));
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

    // 3. 未纳管发现列表（仅本机桌面端下发，远程端始终为空数组）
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
    struct SourceItem<'a> {
        instance_id: String,
        backend: String,
        is_wsl: bool,
        enabled: bool,
        server: &'a McpServer,
    }

    struct CandidateAcc<'a> {
        id: String,
        primary_index: usize,
        items: Vec<SourceItem<'a>>,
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
            // 用户要求（2026-12-09）：
            // 「从实例导入」角标、底栏与弹窗仅发现尚未纳管的新 MCP；
            // 已纳管项的跨端差异不再常驻主界面打扰，仅在主动打开「编辑 / 查看原生配置映射」时展示并同步统一。
            if registry.servers.contains_key(id) {
                continue;
            }
            let item = SourceItem {
                instance_id: snap.target.id.clone(),
                backend: snap.target.backend.clone(),
                is_wsl: snap.target.is_wsl,
                enabled: entry.enabled,
                server: &entry.server,
            };
            match acc_map.entry(id.clone()) {
                std::collections::btree_map::Entry::Occupied(mut occupied) => {
                    let acc = occupied.get_mut();
                    let new_idx = acc.items.len();
                    let cur = &acc.items[acc.primary_index];
                    let prefer_new = (!cur.enabled && item.enabled)
                        || (cur.enabled == item.enabled && cur.is_wsl && !item.is_wsl);
                    acc.items.push(item);
                    if prefer_new {
                        acc.primary_index = new_idx;
                    }
                }
                std::collections::btree_map::Entry::Vacant(vacant) => {
                    vacant.insert(CandidateAcc {
                        id: id.clone(),
                        primary_index: 0,
                        items: vec![item],
                    });
                }
            }
        }
    }

    let mut list: Vec<CandidateAcc<'_>> = acc_map.into_values().collect();
    list.sort_by(|a, b| {
        a.id.to_ascii_lowercase()
            .cmp(&b.id.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });

    list.into_iter()
        .map(|acc| {
            let primary = &acc.items[acc.primary_index];
            let sources: Vec<String> = acc.items.iter().map(|i| i.instance_id.clone()).collect();
            let enabled_in: Vec<String> = acc
                .items
                .iter()
                .filter(|i| i.enabled)
                .map(|i| i.instance_id.clone())
                .collect();

            let mut all_diff_reasons: Vec<String> = Vec::new();
            let mut per_item_diffs: Vec<Vec<String>> = Vec::with_capacity(acc.items.len());
            let mut has_source_diff = false;
            for (idx, item) in acc.items.iter().enumerate() {
                if idx == acc.primary_index {
                    per_item_diffs.push(Vec::new());
                    continue;
                }
                let diffs = describe_unmanaged_pair_diffs(
                    primary.server,
                    &primary.backend,
                    primary.is_wsl,
                    item.server,
                    &item.backend,
                    item.is_wsl,
                );
                if !diffs.is_empty() {
                    has_source_diff = true;
                    for d in &diffs {
                        if !all_diff_reasons.contains(d) {
                            all_diff_reasons.push(d.clone());
                        }
                    }
                }
                per_item_diffs.push(diffs);
            }

            // 当存在不同凭据/隐含参数值（仅靠 targetPreview 无法区分）时，按内容签名生成脱敏版本标签（凭据版本 A / B）。
            let mut secret_variants: Vec<String> = Vec::new();
            let mut item_variant_idx: Vec<usize> = Vec::with_capacity(acc.items.len());
            for item in &acc.items {
                let sig = source_secret_signature(item.server, &item.backend, item.is_wsl);
                let pos = match secret_variants.iter().position(|s| s == &sig) {
                    Some(p) => p,
                    None => {
                        secret_variants.push(sig);
                        secret_variants.len() - 1
                    }
                };
                item_variant_idx.push(pos);
            }
            let show_variant_labels = has_source_diff && secret_variants.len() > 1;

            let source_options: Vec<Value> = acc
                .items
                .iter()
                .enumerate()
                .map(|(idx, item)| {
                    json!({
                        "instanceId": item.instance_id,
                        "transport": item.server.transport.as_str(),
                        "targetPreview": format_target_preview(item.server),
                        "enabled": item.enabled,
                        "diffSummary": per_item_diffs[idx],
                        "variantLabel": if show_variant_labels {
                            variant_label_for_index(item_variant_idx[idx])
                        } else {
                            String::new()
                        },
                    })
                })
                .collect();

            let source_diff_note = if has_source_diff {
                format!(
                    "多实例配置存在差异（{}），请单选其中一个实例作为唯一配置导入；导入后将自动同步至其他已开启该 MCP 的在线实例。",
                    all_diff_reasons.join("、")
                )
            } else {
                String::new()
            };

            json!({
                "id": acc.id,
                "sourceInstanceId": primary.instance_id,
                "transport": primary.server.transport.as_str(),
                "targetPreview": format_target_preview(primary.server),
                "sources": sources,
                "enabledIn": enabled_in,
                "conflict": false,
                "conflictNote": "",
                "hasSourceDiff": has_source_diff,
                "sourceDiffNote": source_diff_note,
                "sourceOptions": source_options,
            })
        })
        .collect()
}
