//! OPT-020 三实例统一审批视图与后端安全白名单构建模块。
//!
//! 用户定稿规范（2026-12-24 效果稿确认）：
//! - 三实例（Codex / Claude / Antigravity）统一归为 4 类卡片：`command`（终端）、`file`（文件修改）、`network`（互联网访问）、`mcp`（MCP 工具）；
//! - 标题去实例名、零工具参数、不展示工作目录/授权目录/目标地址/MCP 服务等独立元信息灰框；
//! - 副标题槽位仅放原生业务说明或拦截/升级原因，绝不硬写解释按钮的元描述；
//! - 后端为每条原生可选决策分配稳定 `optionId`，将原生回复载荷存于顶层私有键 `_elvesApprovalPayloads`
//!   （由 `public_sanitize::sanitize_public_request` 自动剥离，前端仅回传 `optionId`，防止越权构造策略/写盘载荷）。

use serde_json::{Map, Value, json};

/// 挂起请求顶层私有键：保存 `optionId -> 原生响应载荷`，对外公开前由 `public_sanitize` 自动剥离。
pub(crate) const PRIVATE_OPTION_PAYLOADS_KEY: &str = "_elvesApprovalPayloads";

/// 统一公开审批选项（透传至 `request.params.approvalOptions`）。
#[derive(Clone, Debug)]
pub(crate) struct PublicApprovalOption {
    pub option_id: String,
    pub track: &'static str, // "allow" | "deny"
    pub scope: &'static str, // "once" | "session" | "persist" | "cancel"
    pub primary: bool,
    pub danger: bool,
    pub label: String,
    pub description: Option<String>,
    pub payload: Value,
}

impl PublicApprovalOption {
    fn to_public_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("optionId".into(), json!(self.option_id));
        obj.insert("track".into(), json!(self.track));
        obj.insert("scope".into(), json!(self.scope));
        if self.primary {
            obj.insert("primary".into(), json!(true));
        }
        if self.danger {
            obj.insert("danger".into(), json!(true));
        }
        obj.insert("label".into(), json!(self.label));
        if let Some(desc) = self
            .description
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert("description".into(), json!(desc));
        }
        Value::Object(obj)
    }
}

/// 统一文件变更条目（透传至 `request.params.approvalFiles`）。
#[derive(Clone, Debug)]
pub(crate) struct ApprovalFileItem {
    pub path: String,
    pub added: Option<u64>,
    pub deleted: Option<u64>,
}

impl ApprovalFileItem {
    fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("path".into(), json!(self.path));
        if let Some(added) = self.added {
            obj.insert("added".into(), json!(added));
        }
        if let Some(deleted) = self.deleted {
            obj.insert("deleted".into(), json!(deleted));
        }
        Value::Object(obj)
    }
}

/// 统一审批视图构建产物，由各实例投影写入 `request.params` 与顶层私有白名单。
#[derive(Clone, Debug)]
pub(crate) struct ApprovalViewSpec {
    pub category: &'static str, // "command" | "file" | "network" | "mcp"
    pub title: String,
    pub description: Option<String>,
    pub risk_level: &'static str, // "normal" | "high"
    pub default_to_no: bool,
    pub command: Option<String>,
    pub files: Vec<ApprovalFileItem>,
    pub options: Vec<PublicApprovalOption>,
}

impl ApprovalViewSpec {
    /// 将统一公开字段写入 `request["params"]`，并将私有 `optionId -> payload` 白名单写入请求顶层。
    pub(crate) fn apply_to_request(&self, request: &mut Value) {
        if !request["params"].is_object() {
            request["params"] = json!({});
        }
        if let Some(params) = request["params"].as_object_mut() {
            params.insert("approvalCategory".into(), json!(self.category));
            params.insert("approvalTitle".into(), json!(self.title));
            if let Some(desc) = self
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != self.title.trim())
            {
                params.insert("approvalDescription".into(), json!(desc));
            } else {
                params.remove("approvalDescription");
            }
            params.insert("riskLevel".into(), json!(self.risk_level));
            if self.default_to_no {
                params.insert("defaultToNo".into(), json!(true));
            }
            if let Some(cmd) = self
                .command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                params.insert("approvalCommand".into(), json!(cmd));
            } else {
                params.remove("approvalCommand");
            }
            if !self.files.is_empty() {
                params.insert(
                    "approvalFiles".into(),
                    Value::Array(self.files.iter().map(ApprovalFileItem::to_json).collect()),
                );
            } else {
                params.remove("approvalFiles");
            }
            params.insert(
                "approvalOptions".into(),
                Value::Array(
                    self.options
                        .iter()
                        .map(PublicApprovalOption::to_public_json)
                        .collect(),
                ),
            );
        }

        let mut payloads = Map::new();
        for opt in &self.options {
            payloads.insert(opt.option_id.clone(), opt.payload.clone());
        }
        if let Some(root) = request.as_object_mut() {
            root.insert(
                PRIVATE_OPTION_PAYLOADS_KEY.to_owned(),
                Value::Object(payloads),
            );
        }
    }
}

/// 从后端挂起请求内存白名单解析 `optionId` 对应的原生回复载荷。
pub(crate) fn resolve_private_option_payload<'a>(
    request: &'a Value,
    option_id: &str,
) -> Option<&'a Value> {
    let trimmed = option_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    request
        .get(PRIVATE_OPTION_PAYLOADS_KEY)
        .and_then(Value::as_object)
        .and_then(|map| map.get(trimmed))
}

pub(crate) fn truncate_inline(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_owned();
    }
    let keep = max_chars.saturating_sub(1);
    let prefix: String = trimmed.chars().take(keep).collect();
    format!("{prefix}…")
}

/// 拆分 MCP 工具名为 `(server, tool)`，覆盖 `mcp__server__tool`、`server__tool`、`MCP Tool server__tool`。
pub(crate) fn split_mcp_server_tool(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let cleaned = trimmed
        .strip_prefix("MCP Tool ")
        .or_else(|| trimmed.strip_prefix("mcp__"))
        .unwrap_or(trimmed)
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    if let Some((server, tool)) = cleaned.split_once("__") {
        let s = server.trim();
        let t = tool.trim();
        if !s.is_empty() && !t.is_empty() {
            return Some((s.to_owned(), t.to_owned()));
        }
    }
    if let Some((server, tool)) = cleaned.split_once('/') {
        let s = server.trim();
        let t = tool.trim();
        if !s.is_empty() && !t.is_empty() {
            return Some((s.to_owned(), t.to_owned()));
        }
    }
    None
}

/// 统一 MCP 审批标题：`允许调用 <server> / <tool>？`。
pub(crate) fn format_mcp_approval_title(
    server: Option<&str>,
    tool: Option<&str>,
    fallback: &str,
) -> String {
    let s = server.map(str::trim).filter(|v| !v.is_empty());
    let t = tool.map(str::trim).filter(|v| !v.is_empty());
    match (s, t) {
        (Some(srv), Some(tl)) => format!("允许调用 {srv} / {tl}？"),
        (None, Some(tl)) => {
            if let Some((srv, name)) = split_mcp_server_tool(tl) {
                format!("允许调用 {srv} / {name}？")
            } else {
                format!("允许调用 {tl}？")
            }
        }
        (Some(srv), None) => format!("允许调用 {srv}？"),
        (None, None) => {
            if let Some((srv, name)) = split_mcp_server_tool(fallback) {
                format!("允许调用 {srv} / {name}？")
            } else {
                let fb = fallback.trim();
                if fb.is_empty() {
                    "允许调用此 MCP 工具？".to_owned()
                } else {
                    format!("允许调用 {fb}？")
                }
            }
        }
    }
}

/// 从统一 diff 或新旧文本估算 `(added, deleted)` 行数；无实际内容时返回 `None`（绝不虚造 `0`）。
pub(crate) fn compute_diff_line_stats(
    change_kind: Option<&str>,
    diff: Option<&str>,
    old_text: Option<&str>,
    new_text: Option<&str>,
) -> Option<(u64, u64)> {
    if let Some(raw_diff) = diff.filter(|s| !s.is_empty()) {
        let mut added = 0u64;
        let mut deleted = 0u64;
        let mut saw_hunk_markers = false;
        for line in raw_diff.lines() {
            if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
                saw_hunk_markers = true;
                continue;
            }
            if line.starts_with('+') {
                saw_hunk_markers = true;
                added += 1;
            } else if line.starts_with('-') {
                saw_hunk_markers = true;
                deleted += 1;
            }
        }
        if saw_hunk_markers {
            return Some((added, deleted));
        }
        let line_count = raw_diff.lines().count() as u64;
        if line_count > 0 {
            return match change_kind {
                Some("delete") => Some((0, line_count)),
                _ => Some((line_count, 0)),
            };
        }
    }
    if old_text.is_some() || new_text.is_some() {
        let old_lines = old_text.map(|s| s.lines().count() as u64).unwrap_or(0);
        let new_lines = new_text.map(|s| s.lines().count() as u64).unwrap_or(0);
        if old_lines > 0 || new_lines > 0 {
            return Some((new_lines, old_lines));
        }
    }
    None
}

/// 提取 Codex 命令审批的可读命令正文（优先 `commandActions[].command`，去除 Windows `pwsh.exe -Command` 外壳）。
pub(crate) fn extract_codex_clean_command(params: &Value) -> Option<String> {
    if let Some(actions) = params["commandActions"].as_array() {
        let parts: Vec<&str> = actions
            .iter()
            .filter_map(|item| item["command"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    if let Some(cmd) = params["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(cmd.to_owned());
    }
    if let Some(parts) = params["proposedExecpolicyAmendment"].as_array() {
        let tokens: Vec<&str> = parts
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !tokens.is_empty() {
            return Some(tokens.join(" "));
        }
    }
    None
}

fn non_empty_str(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn format_network_destination(network: &Value) -> (String, String) {
    let host = non_empty_str(&network["host"]).unwrap_or("");
    let port = network["port"].as_u64();
    let protocol = non_empty_str(&network["protocol"]).unwrap_or("");
    let authority = match port {
        Some(p) if !host.is_empty() => format!("{host}:{p}"),
        _ => host.to_owned(),
    };
    let destination = if matches!(protocol, "http" | "https") && !authority.is_empty() {
        format!("{protocol}://{authority}")
    } else {
        authority
    };
    (host.to_owned(), destination)
}

/// 为 Codex 挂起审批请求补全统一公开审批视图与私有 `optionId -> 原生响应` 白名单。
///
/// 覆盖 4 种原生审批 method：
/// - `item/commandExecution/requestApproval`（终端命令 + 互联网访问策略）
/// - `item/fileChange/requestApproval`（关联前序 `fileChange` item 的文件列表与 diff 统计）
/// - `item/permissions/requestApproval`（本轮 / 本会话授予）
/// - `mcpServer/elicitation/request`（仅限合法的 `mcp_tool_call`；普通动态表单与 `unsupported` 保持原样）
pub(crate) fn enrich_codex_approval_request(
    frame: &mut Value,
    cached_file_changes: Option<&Value>,
) {
    let method = frame["method"].as_str().unwrap_or("").to_owned();
    let params = frame["params"].clone();
    let spec = match method.as_str() {
        "item/commandExecution/requestApproval" => build_codex_command_or_network_view(&params),
        "item/fileChange/requestApproval" => {
            build_codex_file_change_view(&params, cached_file_changes)
        }
        "item/permissions/requestApproval" => build_codex_permissions_view(&params),
        "mcpServer/elicitation/request" => match build_codex_mcp_tool_view(&params) {
            Some(view) => view,
            None => return,
        },
        _ => return,
    };
    spec.apply_to_request(frame);
}

fn build_codex_command_or_network_view(params: &Value) -> ApprovalViewSpec {
    let network = params
        .get("networkApprovalContext")
        .filter(|v| v.is_object());
    let (category, title, description, command) = if let Some(net) = network {
        let (host, destination) = format_network_destination(net);
        let title = if destination.is_empty() {
            "允许发起网络连接？".to_owned()
        } else {
            format!("允许访问 {destination}？")
        };
        let desc = non_empty_str(&params["reason"])
            .map(str::to_owned)
            .or_else(|| {
                if host.is_empty() {
                    None
                } else {
                    Some("该域名不在当前网络允许列表中".to_owned())
                }
            });
        ("network", title, desc, None)
    } else {
        let desc = non_empty_str(&params["reason"]).map(str::to_owned);
        let cmd = extract_codex_clean_command(params);
        ("command", "允许运行此命令？".to_owned(), desc, cmd)
    };

    let host_for_label = network
        .and_then(|n| non_empty_str(&n["host"]))
        .unwrap_or("");
    let available = params["availableDecisions"].as_array();
    let mut options = Vec::new();
    let mut has_accept = false;
    let mut has_session = false;
    let mut has_decline = false;
    let mut has_cancel = false;
    let mut exec_idx = 0usize;
    let mut net_allow_idx = 0usize;
    let mut net_deny_idx = 0usize;

    if let Some(decisions) = available {
        for entry in decisions {
            if let Some(s) = entry.as_str() {
                match s {
                    "accept" if !has_accept => {
                        has_accept = true;
                        options.push(PublicApprovalOption {
                            option_id: "accept".into(),
                            track: "allow",
                            scope: "once",
                            primary: true,
                            danger: false,
                            label: "允许一次".into(),
                            description: Some("仅本次生效".into()),
                            payload: json!({ "decision": "accept" }),
                        });
                    }
                    "acceptForSession" if !has_session => {
                        has_session = true;
                        let (label, desc) = if network.is_some() && !host_for_label.is_empty() {
                            (format!("允许访问 {host_for_label}"), "后续不再询问")
                        } else {
                            ("允许同类命令".to_owned(), "后续匹配命令不再询问")
                        };
                        options.push(PublicApprovalOption {
                            option_id: "accept_session".into(),
                            track: "allow",
                            scope: "session",
                            primary: false,
                            danger: false,
                            label,
                            description: Some(desc.into()),
                            payload: json!({ "decision": "acceptForSession" }),
                        });
                    }
                    "decline" if !has_decline => {
                        has_decline = true;
                        options.push(PublicApprovalOption {
                            option_id: "decline".into(),
                            track: "deny",
                            scope: "once",
                            primary: true,
                            danger: false,
                            label: "拒绝".into(),
                            description: Some("仅拒绝本次，继续当前轮次".into()),
                            payload: json!({ "decision": "decline" }),
                        });
                    }
                    "cancel" if !has_cancel => {
                        has_cancel = true;
                        options.push(PublicApprovalOption {
                            option_id: "cancel".into(),
                            track: "deny",
                            scope: "cancel",
                            primary: false,
                            danger: true,
                            label: "取消本轮".into(),
                            description: Some("中止当前轮次".into()),
                            payload: json!({ "decision": "cancel" }),
                        });
                    }
                    _ => {}
                }
            } else if let Some(obj) = entry.as_object() {
                if let Some(exec) = obj.get("acceptWithExecpolicyAmendment") {
                    let prefix = exec["execpolicy_amendment"]
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default();
                    let label = if prefix.trim().is_empty() {
                        "始终允许同类命令".to_owned()
                    } else {
                        format!("始终允许 {}", truncate_inline(&prefix, 64))
                    };
                    let option_id = format!("execpolicy_{exec_idx}");
                    exec_idx += 1;
                    options.push(PublicApprovalOption {
                        option_id,
                        track: "allow",
                        scope: "persist",
                        primary: false,
                        danger: false,
                        label,
                        description: Some("写入持久命令放行规则".into()),
                        payload: json!({ "decision": entry.clone() }),
                    });
                } else if let Some(net_policy) = obj.get("applyNetworkPolicyAmendment") {
                    let amendment = &net_policy["network_policy_amendment"];
                    let host = non_empty_str(&amendment["host"]).unwrap_or(host_for_label);
                    let action = non_empty_str(&amendment["action"]).unwrap_or("");
                    if action == "allow" {
                        let option_id = format!("net_allow_{net_allow_idx}");
                        net_allow_idx += 1;
                        let label = if host.is_empty() {
                            "始终允许此域名".to_owned()
                        } else {
                            format!("始终允许 {host}")
                        };
                        options.push(PublicApprovalOption {
                            option_id,
                            track: "allow",
                            scope: "persist",
                            primary: false,
                            danger: false,
                            label,
                            description: Some("加入网络允许列表".into()),
                            payload: json!({ "decision": entry.clone() }),
                        });
                    } else if action == "deny" {
                        let option_id = format!("net_deny_{net_deny_idx}");
                        net_deny_idx += 1;
                        let label = if host.is_empty() {
                            "始终拒绝此域名".to_owned()
                        } else {
                            format!("始终拒绝 {host}")
                        };
                        options.push(PublicApprovalOption {
                            option_id,
                            track: "deny",
                            scope: "persist",
                            primary: false,
                            danger: true,
                            label,
                            description: Some("加入网络拒绝列表".into()),
                            payload: json!({ "decision": entry.clone() }),
                        });
                    }
                }
            }
        }
    } else {
        // 协议未显式提供 availableDecisions 时回退标准 4 项。
        has_accept = true;
        has_session = true;
        has_decline = true;
        has_cancel = true;
        options.push(PublicApprovalOption {
            option_id: "accept".into(),
            track: "allow",
            scope: "once",
            primary: true,
            danger: false,
            label: "允许一次".into(),
            description: Some("仅本次生效".into()),
            payload: json!({ "decision": "accept" }),
        });
        options.push(PublicApprovalOption {
            option_id: "accept_session".into(),
            track: "allow",
            scope: "session",
            primary: false,
            danger: false,
            label: if network.is_some() && !host_for_label.is_empty() {
                format!("允许访问 {host_for_label}")
            } else {
                "允许同类命令".to_owned()
            },
            description: Some(
                if network.is_some() {
                    "后续不再询问"
                } else {
                    "后续匹配命令不再询问"
                }
                .into(),
            ),
            payload: json!({ "decision": "acceptForSession" }),
        });
        options.push(PublicApprovalOption {
            option_id: "decline".into(),
            track: "deny",
            scope: "once",
            primary: true,
            danger: false,
            label: "拒绝".into(),
            description: Some("仅拒绝本次，继续当前轮次".into()),
            payload: json!({ "decision": "decline" }),
        });
        options.push(PublicApprovalOption {
            option_id: "cancel".into(),
            track: "deny",
            scope: "cancel",
            primary: false,
            danger: true,
            label: "取消本轮".into(),
            description: Some("中止当前轮次".into()),
            payload: json!({ "decision": "cancel" }),
        });
    }

    // 2026-12-24 实测修正（codex-cli 0.174.0）：commandExecution 的 availableDecisions 常仅列
    // ["accept", {execpolicy}, "cancel"] 而省略 "decline"，但服务端与 Codex App 均支持直接回传 "decline"；
    // 只要存在任意有效决策，始终确保提供主按钮「拒绝」，避免用户被迫只能取消整轮。
    if !has_decline && (has_accept || has_session || has_cancel || !options.is_empty()) {
        options.push(PublicApprovalOption {
            option_id: "decline".into(),
            track: "deny",
            scope: "once",
            primary: true,
            danger: false,
            label: "拒绝".into(),
            description: Some("仅拒绝本次，继续当前轮次".into()),
            payload: json!({ "decision": "decline" }),
        });
    }

    ApprovalViewSpec {
        category,
        title,
        description,
        risk_level: "normal",
        default_to_no: false,
        command,
        files: Vec::new(),
        options,
    }
}

fn collect_codex_file_items(
    params: &Value,
    cached_file_changes: Option<&Value>,
) -> Vec<ApprovalFileItem> {
    let source = params
        .get("changes")
        .and_then(Value::as_array)
        .or_else(|| cached_file_changes.and_then(Value::as_array));
    let mut files = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    if let Some(changes) = source {
        for item in changes {
            let path = non_empty_str(&item["path"])
                .or_else(|| non_empty_str(&item["filePath"]))
                .or_else(|| item.as_str().map(str::trim).filter(|s| !s.is_empty()));
            let Some(path) = path else {
                continue;
            };
            if !seen.insert(path.to_owned()) {
                continue;
            }
            let kind = item["kind"]["type"]
                .as_str()
                .or_else(|| item["kind"].as_str());
            let stats = compute_diff_line_stats(kind, item["diff"].as_str(), None, None);
            files.push(ApprovalFileItem {
                path: path.to_owned(),
                added: stats.map(|(a, _)| a),
                deleted: stats.map(|(_, d)| d),
            });
        }
    } else if let Some(path) = non_empty_str(&params["path"]) {
        files.push(ApprovalFileItem {
            path: path.to_owned(),
            added: None,
            deleted: None,
        });
    }
    files
}

fn build_codex_file_change_view(
    params: &Value,
    cached_file_changes: Option<&Value>,
) -> ApprovalViewSpec {
    let files = collect_codex_file_items(params, cached_file_changes);
    let description = non_empty_str(&params["reason"]).map(str::to_owned);
    let available = params["availableDecisions"].as_array();
    let allow_decision = |name: &str| {
        available.is_none_or(|arr| arr.iter().any(|entry| entry.as_str() == Some(name)))
    };

    let mut options = Vec::new();
    if allow_decision("accept") {
        options.push(PublicApprovalOption {
            option_id: "accept".into(),
            track: "allow",
            scope: "once",
            primary: true,
            danger: false,
            label: "允许一次".into(),
            description: Some("仅本次生效".into()),
            payload: json!({ "decision": "accept" }),
        });
    }
    if allow_decision("acceptForSession") {
        options.push(PublicApprovalOption {
            option_id: "accept_session".into(),
            track: "allow",
            scope: "session",
            primary: false,
            danger: false,
            label: "允许后续文件修改".into(),
            description: Some("不再逐次询问文件变更".into()),
            payload: json!({ "decision": "acceptForSession" }),
        });
    }
    // 始终保留主按钮「拒绝」，防止部分请求省略 "decline" 导致只能取消整轮。
    options.push(PublicApprovalOption {
        option_id: "decline".into(),
        track: "deny",
        scope: "once",
        primary: true,
        danger: false,
        label: "拒绝".into(),
        description: Some("仅拒绝本次，继续当前轮次".into()),
        payload: json!({ "decision": "decline" }),
    });
    if allow_decision("cancel") {
        options.push(PublicApprovalOption {
            option_id: "cancel".into(),
            track: "deny",
            scope: "cancel",
            primary: false,
            danger: true,
            label: "取消本轮".into(),
            description: Some("中止当前轮次".into()),
            payload: json!({ "decision": "cancel" }),
        });
    }

    ApprovalViewSpec {
        category: "file",
        title: "允许修改以下文件？".to_owned(),
        description,
        risk_level: "normal",
        default_to_no: false,
        command: None,
        files,
        options,
    }
}

fn build_codex_permissions_view(params: &Value) -> ApprovalViewSpec {
    let permissions = params
        .get("permissions")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let description = non_empty_str(&params["reason"]).map(str::to_owned);
    let options = vec![
        PublicApprovalOption {
            option_id: "grant_turn".into(),
            track: "allow",
            scope: "once",
            primary: true,
            danger: false,
            label: "允许一次".into(),
            description: Some("仅本轮授予所请求的权限".into()),
            payload: json!({ "scope": "turn", "permissions": permissions }),
        },
        PublicApprovalOption {
            option_id: "grant_session".into(),
            track: "allow",
            scope: "session",
            primary: false,
            danger: false,
            label: "本会话授予".into(),
            description: Some("当前会话内自动授予该权限".into()),
            payload: json!({ "scope": "session", "permissions": params.get("permissions").cloned().unwrap_or_else(|| json!({})) }),
        },
        PublicApprovalOption {
            option_id: "decline".into(),
            track: "deny",
            scope: "once",
            primary: true,
            danger: false,
            label: "拒绝".into(),
            description: Some("仅拒绝本次，继续当前轮次".into()),
            payload: json!({ "scope": "turn", "permissions": {} }),
        },
    ];
    ApprovalViewSpec {
        category: "mcp",
        title: "允许授予请求的权限？".to_owned(),
        description,
        risk_level: "normal",
        default_to_no: false,
        command: None,
        files: Vec::new(),
        options,
    }
}

fn build_codex_mcp_tool_view(params: &Value) -> Option<ApprovalViewSpec> {
    if params["mode"].as_str() != Some("form") {
        return None;
    }
    let meta = params.get("_meta")?.as_object()?;
    let kind = meta
        .get("codex_approval_kind")
        .and_then(Value::as_str)
        .unwrap_or("");
    if kind != "mcp_tool_call" {
        return None;
    }
    let server_name = non_empty_str(&params["serverName"])
        .or_else(|| meta.get("connector_name").and_then(non_empty_str))
        .or_else(|| meta.get("connector_id").and_then(non_empty_str));
    let tool_name = meta
        .get("tool_name")
        .and_then(non_empty_str)
        .or_else(|| meta.get("tool_title").and_then(non_empty_str));
    let title = format_mcp_approval_title(
        server_name,
        tool_name,
        non_empty_str(&params["message"]).unwrap_or(""),
    );
    let description = meta
        .get("subtitle")
        .and_then(non_empty_str)
        .or_else(|| non_empty_str(&params["message"]))
        .map(str::to_owned);
    let risk_level = if meta.get("riskLevel").and_then(Value::as_str) == Some("high") {
        "high"
    } else {
        "normal"
    };

    let persist: Vec<&str> = match meta.get("persist") {
        Some(Value::String(s)) => vec![s.as_str()],
        Some(Value::Array(arr)) => arr.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };

    let tool_display = match (server_name, tool_name) {
        (Some(s), Some(t)) => format!("{s} / {t}"),
        (None, Some(t)) => t.to_owned(),
        (Some(s), None) => s.to_owned(),
        (None, None) => "该工具".to_owned(),
    };

    let mut options = vec![PublicApprovalOption {
        option_id: "accept".into(),
        track: "allow",
        scope: "once",
        primary: true,
        danger: false,
        label: "允许一次".into(),
        description: Some("仅本次生效".into()),
        payload: json!({ "action": "accept", "content": {}, "_meta": Value::Null }),
    }];
    if persist.contains(&"session") {
        options.push(PublicApprovalOption {
            option_id: "accept_session".into(),
            track: "allow",
            scope: "session",
            primary: false,
            danger: false,
            label: format!("允许调用 {tool_display}"),
            description: Some("后续不再询问".into()),
            payload: json!({ "action": "accept", "content": {}, "_meta": { "persist": "session" } }),
        });
    }
    if persist.contains(&"always") {
        options.push(PublicApprovalOption {
            option_id: "accept_always".into(),
            track: "allow",
            scope: "persist",
            primary: false,
            danger: false,
            label: format!("始终允许 {tool_display}"),
            description: Some("写入持久放行规则".into()),
            payload: json!({ "action": "accept", "content": {}, "_meta": { "persist": "always" } }),
        });
    }
    options.push(PublicApprovalOption {
        option_id: "decline".into(),
        track: "deny",
        scope: "once",
        primary: true,
        danger: false,
        label: "拒绝".into(),
        description: Some("仅拒绝本次，继续当前轮次".into()),
        payload: json!({ "action": "decline", "content": Value::Null, "_meta": Value::Null }),
    });
    options.push(PublicApprovalOption {
        option_id: "cancel".into(),
        track: "deny",
        scope: "cancel",
        primary: false,
        danger: true,
        label: "取消本轮".into(),
        description: Some("中止当前轮次".into()),
        payload: json!({ "action": "cancel", "content": Value::Null, "_meta": Value::Null }),
    });

    Some(ApprovalViewSpec {
        category: "mcp",
        title,
        description,
        risk_level,
        default_to_no: false,
        command: None,
        files: Vec::new(),
        options,
    })
}

/// 为 Claude `can_use_tool` 构造三实例统一审批视图与白名单载荷。
pub(crate) fn build_claude_tool_approval_view(request: &Value) -> ApprovalViewSpec {
    let tool_name = request["tool_name"].as_str().unwrap_or("").trim();
    let input = &request["input"];
    let decision_reason = non_empty_str(&request["decision_reason"]);
    let raw_desc =
        non_empty_str(&request["description"]).or_else(|| non_empty_str(&input["description"]));
    let default_to_no = request["defaultToNo"] == true || request["default_to_no"] == true;
    let suppress_always =
        request["suppressAlwaysAllowRule"] == true || request["suppress_always_allow_rule"] == true;

    let (category, title, description, command, files) = if tool_name == "Bash" {
        let cmd = non_empty_str(&input["command"]).map(str::to_owned);
        let desc = decision_reason.or(raw_desc).map(str::to_owned);
        (
            "command",
            "允许运行此命令？".to_owned(),
            desc,
            cmd,
            Vec::new(),
        )
    } else if matches!(
        tool_name,
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" | "Read"
    ) {
        let path = non_empty_str(&input["file_path"])
            .or_else(|| non_empty_str(&input["notebook_path"]))
            .or_else(|| non_empty_str(&input["path"]))
            .or_else(|| non_empty_str(&request["blocked_path"]));
        let files = path
            .map(|p| {
                vec![ApprovalFileItem {
                    path: p.to_owned(),
                    added: None,
                    deleted: None,
                }]
            })
            .unwrap_or_default();
        let title = if tool_name == "Read" {
            match path {
                Some(p) => format!("允许读取 {p}？"),
                None => "允许读取文件？".to_owned(),
            }
        } else {
            "允许修改以下文件？".to_owned()
        };
        // 2026-12-24 实测修正：Read 审批的 description 等于路径本身，须优先展示 decision_reason 并避免路径重复。
        let desc = decision_reason
            .or_else(|| raw_desc.filter(|d| path.is_none_or(|p| *d != p)))
            .map(str::to_owned);
        ("file", title, desc, None, files)
    } else if tool_name == "WebFetch" {
        let url = non_empty_str(&input["url"]).or_else(|| non_empty_str(&request["blocked_path"]));
        let title = match url {
            Some(u) => format!("允许访问 {u}？"),
            None => "允许发起网络访问？".to_owned(),
        };
        let desc = decision_reason
            .or_else(|| raw_desc.filter(|d| url.is_none_or(|u| *d != u)))
            .map(str::to_owned);
        ("network", title, desc, None, Vec::new())
    } else if tool_name.starts_with("mcp__") {
        let title = format_mcp_approval_title(None, Some(tool_name), tool_name);
        let desc = decision_reason.or(raw_desc).map(str::to_owned);
        ("mcp", title, desc, None, Vec::new())
    } else {
        let display = non_empty_str(&request["display_name"]).unwrap_or(tool_name);
        let title = if display.is_empty() {
            "允许调用此工具？".to_owned()
        } else {
            format!("允许调用 {display}？")
        };
        let desc = decision_reason.or(raw_desc).map(str::to_owned);
        ("mcp", title, desc, None, Vec::new())
    };

    let mut options = vec![PublicApprovalOption {
        option_id: "allow_once".into(),
        track: "allow",
        scope: "once",
        primary: true,
        danger: false,
        label: "允许一次".into(),
        description: Some("仅本次生效".into()),
        payload: json!({ "behavior": "allow" }),
    }];

    if let Some(suggestions) = request["permission_suggestions"].as_array() {
        for (idx, suggestion) in suggestions.iter().enumerate() {
            let Some((scope, label, desc)) =
                describe_claude_suggestion(suggestion, suppress_always)
            else {
                continue;
            };
            options.push(PublicApprovalOption {
                option_id: format!("suggestion_{idx}"),
                track: "allow",
                scope,
                primary: false,
                danger: false,
                label,
                description: Some(desc),
                payload: json!({
                    "behavior": "allow",
                    "updatedPermissions": [suggestion.clone()]
                }),
            });
        }
    }

    options.push(PublicApprovalOption {
        option_id: "deny".into(),
        track: "deny",
        scope: "once",
        primary: true,
        danger: false,
        label: "拒绝".into(),
        description: Some("仅拒绝本次，继续当前轮次".into()),
        payload: json!({
            "behavior": "deny",
            "message": "用户拒绝本次操作",
            "interrupt": false
        }),
    });
    options.push(PublicApprovalOption {
        option_id: "cancel".into(),
        track: "deny",
        scope: "cancel",
        primary: false,
        danger: true,
        label: "取消本轮".into(),
        description: Some("中止当前轮次".into()),
        payload: json!({
            "behavior": "deny",
            "message": "用户拒绝本次操作",
            "interrupt": true
        }),
    });

    ApprovalViewSpec {
        category,
        title,
        description,
        risk_level: if default_to_no { "high" } else { "normal" },
        default_to_no,
        command,
        files,
        options,
    }
}

fn describe_claude_suggestion(
    suggestion: &Value,
    suppress_always: bool,
) -> Option<(&'static str, String, String)> {
    let dest = suggestion["destination"].as_str().unwrap_or("session");
    let is_persist = matches!(dest, "localSettings" | "projectSettings" | "userSettings");
    if is_persist && suppress_always {
        return None;
    }
    let scope: &'static str = if is_persist { "persist" } else { "session" };
    let persist_copy = match dest {
        "localSettings" => Some((
            "写入项目本地设置",
            ".claude/settings.local.json（仅当前仓库）",
        )),
        "projectSettings" => Some(("写入仓库共享设置", ".claude/settings.json（随项目共享）")),
        "userSettings" => Some((
            "写入用户全局设置",
            "~/.claude/settings.json（当前实例所有项目）",
        )),
        _ => None,
    };

    match suggestion["type"].as_str().unwrap_or("") {
        "addRules" => {
            if let Some((label, desc)) = persist_copy {
                return Some((scope, label.to_owned(), desc.to_owned()));
            }
            let first_rule = suggestion["rules"].as_array().and_then(|arr| arr.first());
            let rule_tool = first_rule
                .and_then(|r| non_empty_str(&r["toolName"]))
                .unwrap_or("");
            let rule_content = first_rule
                .and_then(|r| non_empty_str(&r["ruleContent"]))
                .unwrap_or("");
            let label = if !rule_content.is_empty() {
                if rule_tool == "Bash" {
                    format!("允许同类命令（{}）", truncate_inline(rule_content, 44))
                } else if !rule_tool.is_empty() {
                    format!("允许 {rule_tool}（{}）", truncate_inline(rule_content, 40))
                } else {
                    format!("允许 {}", truncate_inline(rule_content, 48))
                }
            } else if !rule_tool.is_empty() {
                format!("允许 {rule_tool}")
            } else {
                "允许同类操作".to_owned()
            };
            Some((scope, label, "后续匹配规则不再询问".to_owned()))
        }
        "addDirectories" => {
            let dirs: Vec<&str> = suggestion["directories"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(non_empty_str)
                .collect();
            let dir_summary = if dirs.is_empty() {
                "所选目录".to_owned()
            } else {
                truncate_inline(&dirs.join(", "), 48)
            };
            if let Some((label, desc)) = persist_copy {
                return Some((scope, format!("{label}（{dir_summary}）"), desc.to_owned()));
            }
            Some((
                scope,
                format!("允许访问目录 {dir_summary}"),
                "后续不再询问".to_owned(),
            ))
        }
        "setMode" => {
            let mode = suggestion["mode"].as_str().unwrap_or("");
            let (label, desc) = match mode {
                "acceptEdits" => (
                    "切换为自动接受编辑".to_owned(),
                    "后续文件编辑不再询问".to_owned(),
                ),
                "bypassPermissions" => ("切换为自动放行".to_owned(), "后续操作不再询问".to_owned()),
                other if !other.is_empty() => (
                    format!("切换权限模式（{other}）"),
                    "后续按新模式执行".to_owned(),
                ),
                _ => return None,
            };
            if let Some((_, pdesc)) = persist_copy {
                Some((scope, label, pdesc.to_owned()))
            } else {
                Some((scope, label, desc))
            }
        }
        _ => None,
    }
}

/// 将 Antigravity `_meta.antigravity.autoReview` 实测结构映射为中文升级原因与风险等级。
///
/// 实测结构（`agy 1.6.3`，2026-12-24）：
/// `{"decision":"escalated","mode":"auto","trigger":{"type":"default_grant","detail":"write_file(/)"}}`
pub(crate) fn format_agy_auto_review_reason(params: &Value) -> Option<(String, bool)> {
    let review = params
        .pointer("/_meta/antigravity/autoReview")
        .or_else(|| params.pointer("/toolCall/_meta/antigravity/autoReview"))
        .filter(|v| v.is_object())?;
    let decision = review["decision"].as_str().unwrap_or("");
    if decision != "escalated" {
        return None;
    }
    let trigger = &review["trigger"];
    let trigger_type = non_empty_str(&trigger["type"]).unwrap_or("");
    let detail = non_empty_str(&trigger["detail"])
        .or_else(|| non_empty_str(&review["reason"]))
        .unwrap_or("");
    let reason = match (trigger_type, detail) {
        ("default_grant", d) if !d.is_empty() => {
            format!("超出自动模式默认授权范围（{d}）")
        }
        ("default_grant", _) => "超出自动模式默认授权范围".to_owned(),
        ("destructive" | "irreversible", d) if !d.is_empty() => {
            format!("涉及高风险或不可逆操作（{d}）")
        }
        ("destructive" | "irreversible", _) => "涉及高风险或不可逆操作".to_owned(),
        (_, d) if !d.is_empty() => format!("自动模式升级人工确认（{d}）"),
        _ => "自动模式升级人工确认".to_owned(),
    };
    Some((reason, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_command_view_preserves_decline_even_when_available_decisions_omits_it() {
        // 对齐 2026-12-24 本机 codex-cli 0.174.0 实测原始帧：
        // availableDecisions 仅列 ["accept", {acceptWithExecpolicyAmendment}, "cancel"]，仍必须保留主拒绝按钮。
        let mut frame = json!({
            "id": 1,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": "t1",
                "command": "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command 'echo hi'",
                "commandActions": [{ "type": "unknown", "command": "echo hi" }],
                "availableDecisions": [
                    "accept",
                    { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": ["echo", "hi"] } },
                    "cancel"
                ]
            }
        });
        enrich_codex_approval_request(&mut frame, None);
        assert_eq!(frame["params"]["approvalCategory"], "command");
        assert_eq!(frame["params"]["approvalTitle"], "允许运行此命令？");
        assert_eq!(frame["params"]["approvalCommand"], "echo hi");
        let opts = frame["params"]["approvalOptions"].as_array().unwrap();
        assert!(
            opts.iter()
                .any(|o| o["optionId"] == "accept" && o["scope"] == "once")
        );
        assert!(
            opts.iter()
                .any(|o| o["optionId"] == "execpolicy_0" && o["scope"] == "persist")
        );
        assert!(
            opts.iter().any(|o| o["optionId"] == "decline"
                && o["track"] == "deny"
                && o["primary"] == true)
        );
        assert!(
            opts.iter()
                .any(|o| o["optionId"] == "cancel" && o["scope"] == "cancel")
        );
        assert_eq!(
            resolve_private_option_payload(&frame, "execpolicy_0").unwrap()["decision"]["acceptWithExecpolicyAmendment"]
                ["execpolicy_amendment"],
            json!(["echo", "hi"])
        );
        // 私有白名单必须被公开净化器自动剥离，公开字段完整保留。
        let mut public_frame = frame.clone();
        crate::public_sanitize::sanitize_public_request(&mut public_frame);
        assert!(public_frame.get(PRIVATE_OPTION_PAYLOADS_KEY).is_none());
        assert!(public_frame["params"]["approvalOptions"].is_array());
    }

    #[test]
    fn codex_file_change_links_cached_changes_and_defaults_four_decisions() {
        let mut frame = json!({
            "id": 2,
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": "t1",
                "turnId": "turn-1",
                "itemId": "item-1",
                "reason": null,
                "grantRoot": "E:\\code\\shared"
            }
        });
        let cached = json!([
            { "path": "E:\\code\\shared\\a.ts", "kind": { "type": "add" }, "diff": "line1\nline2\n" }
        ]);
        enrich_codex_approval_request(&mut frame, Some(&cached));
        assert_eq!(frame["params"]["approvalCategory"], "file");
        assert_eq!(frame["params"]["approvalTitle"], "允许修改以下文件？");
        let files = frame["params"]["approvalFiles"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["path"], "E:\\code\\shared\\a.ts");
        assert_eq!(files[0]["added"], 2);
        assert_eq!(files[0]["deleted"], 0);
        let opts = frame["params"]["approvalOptions"].as_array().unwrap();
        assert_eq!(opts.len(), 4);
    }

    #[test]
    fn claude_view_covers_read_dedup_and_all_suggestion_types() {
        let req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Read",
            "input": { "file_path": "/tmp/a.txt" },
            "description": "/tmp/a.txt",
            "decision_reason": "Path is outside allowed working directories",
            "permission_suggestions": [
                { "type": "addRules", "rules": [{ "toolName": "Read", "ruleContent": "//tmp/**" }], "behavior": "allow", "destination": "session" },
                { "type": "addDirectories", "directories": ["/tmp"], "destination": "session" },
                { "type": "setMode", "mode": "acceptEdits", "destination": "session" },
                { "type": "addRules", "rules": [{ "toolName": "Read", "ruleContent": "//tmp/**" }], "behavior": "allow", "destination": "projectSettings" }
            ]
        });
        let view = build_claude_tool_approval_view(&req);
        assert_eq!(view.category, "file");
        assert_eq!(view.title, "允许读取 /tmp/a.txt？");
        assert_eq!(
            view.description.as_deref(),
            Some("Path is outside allowed working directories")
        );
        assert!(view.options.iter().any(|o| o.label.contains("允许 Read")));
        assert!(
            view.options
                .iter()
                .any(|o| o.label.contains("允许访问目录 /tmp"))
        );
        assert!(view.options.iter().any(|o| o.label == "切换为自动接受编辑"));
        assert!(
            view.options
                .iter()
                .any(|o| o.scope == "persist" && o.label == "写入仓库共享设置")
        );
    }

    #[test]
    fn agy_auto_review_formats_structured_trigger() {
        let params = json!({
            "_meta": {
                "antigravity": {
                    "autoReview": {
                        "decision": "escalated",
                        "mode": "auto",
                        "trigger": { "type": "default_grant", "detail": "write_file(/)" }
                    }
                }
            }
        });
        let (reason, high_risk) = format_agy_auto_review_reason(&params).unwrap();
        assert!(high_risk);
        assert_eq!(reason, "超出自动模式默认授权范围（write_file(/)）");
    }
}
