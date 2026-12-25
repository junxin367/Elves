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
    /// 可选完整未截断悬停提示（仅当 `label` 被截断或含更多规则明细时序列化为 `title`）。
    pub title: Option<String>,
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
        if let Some(title) = self
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != self.label.trim())
        {
            obj.insert("title".into(), json!(title));
        }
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
    /// 用户定稿（2026-12-25）：顶部身份行（如“终端 / 文件修改”）同行内联原因提示，不单独占副标题行。
    pub header_hint: Option<String>,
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
            if let Some(hint) = self
                .header_hint
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                params.insert("approvalHeaderHint".into(), json!(hint));
            } else {
                params.remove("approvalHeaderHint");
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

/// Codex 审批卡顶栏内联原因提示的会话权限上下文（供 `enrich_codex_approval_request_with_context` 与实时刷新复用）。
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct CodexPermissionRequestContext<'a> {
    /// 当前活跃轮次启动时实际生效的权限模式（如 `"auto"` / `"read-only"` / `"full-access"` / `"configured"` / `"guardian-approvals"`）。
    pub active_turn_mode: Option<&'a str>,
    /// 用户当前已保存的会话目标权限模式（下轮生效）。
    pub target_mode: Option<&'a str>,
}

/// 为 Codex 挂起审批请求补全统一公开审批视图与私有 `optionId -> 原生响应` 白名单（无权限上下文的默认兼容入口）。
///
/// 覆盖 4 种原生审批 method：
/// - `item/commandExecution/requestApproval`（终端命令 + 互联网访问策略）
/// - `item/fileChange/requestApproval`（关联前序 `fileChange` item 的文件列表与 diff 统计）
/// - `item/permissions/requestApproval`（本轮 / 本会话授予，含文件系统路径与网络摘要提取）
/// - `mcpServer/elicitation/request`（合法的 `mcp_tool_call` 与 `browser`/`browser-use` origin 表单审批；动态表单与 `unsupported` 保持原样）
pub(crate) fn enrich_codex_approval_request(
    frame: &mut Value,
    cached_file_changes: Option<&Value>,
) {
    enrich_codex_approval_request_with_context(
        frame,
        cached_file_changes,
        CodexPermissionRequestContext::default(),
    );
}

/// 携带当前 Codex 会话活跃轮次与目标权限上下文构造统一审批视图与顶栏内联原因 `approvalHeaderHint`。
pub(crate) fn enrich_codex_approval_request_with_context(
    frame: &mut Value,
    cached_file_changes: Option<&Value>,
    ctx: CodexPermissionRequestContext<'_>,
) {
    let method = frame["method"].as_str().unwrap_or("").to_owned();
    let params = frame["params"].clone();
    let mut is_browser_origin = false;
    let mut spec = match method.as_str() {
        "item/commandExecution/requestApproval" => build_codex_command_or_network_view(&params),
        "item/fileChange/requestApproval" => {
            build_codex_file_change_view(&params, cached_file_changes)
        }
        "item/permissions/requestApproval" => build_codex_permissions_view(&params),
        "mcpServer/elicitation/request" => match build_codex_mcp_tool_view(&params) {
            Some((view, browser_origin)) => {
                is_browser_origin = browser_origin;
                view
            }
            None => return,
        },
        _ => return,
    };
    let first_file_path = spec.files.first().map(|f| f.path.as_str());
    let header_hint = resolve_codex_approval_header_hint(
        &method,
        &params,
        ctx,
        is_browser_origin,
        first_file_path,
    );
    if let Some(hint) = header_hint {
        // 用户定稿规范：顶栏原因与正文副标题同源重复时清空副标题，避免双行重复。
        if spec.description.as_deref().map(str::trim) == Some(hint.trim()) {
            spec.description = None;
        }
        spec.header_hint = Some(hint);
    }
    spec.apply_to_request(frame);
}

/// AC-R2-08：目标权限更新时无损重算挂起 Codex 审批卡的 `approvalHeaderHint`，
/// 不破坏既有 `approvalFiles`、`approvalOptions` 与私有白名单，仅在可见字段变化时返回 `true`。
pub(crate) fn refresh_codex_approval_header_hint(
    frame: &mut Value,
    ctx: CodexPermissionRequestContext<'_>,
) -> bool {
    let method = frame["method"].as_str().unwrap_or("").to_owned();
    if !matches!(
        method.as_str(),
        "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "item/permissions/requestApproval"
            | "mcpServer/elicitation/request"
    ) {
        return false;
    }
    // 仅刷新已通过白名单富化出审批选项的卡片，跳过普通动态表单、executionBound 或问答请求。
    if !frame["params"]["approvalOptions"].is_array() {
        return false;
    }
    let is_browser_origin = method == "mcpServer/elicitation/request"
        && is_codex_browser_origin_approval(&frame["params"]);
    let first_file_path = frame["params"]["approvalFiles"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|item| item["path"].as_str())
        .map(str::to_owned);
    let next_hint = resolve_codex_approval_header_hint(
        &method,
        &frame["params"],
        ctx,
        is_browser_origin,
        first_file_path.as_deref(),
    );
    let Some(params) = frame["params"].as_object_mut() else {
        return false;
    };
    let prev_hint = params
        .get("approvalHeaderHint")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let prev_desc = params
        .get("approvalDescription")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let title_trimmed = params
        .get("approvalTitle")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let raw_reason = params
        .get("reason")
        .and_then(non_empty_str)
        .map(str::to_owned);

    match next_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(hint) => {
            params.insert("approvalHeaderHint".into(), json!(hint));
            if params
                .get("approvalDescription")
                .and_then(Value::as_str)
                .map(str::trim)
                == Some(hint)
            {
                params.remove("approvalDescription");
            }
        }
        None => {
            params.remove("approvalHeaderHint");
            if !params.contains_key("approvalDescription")
                && let Some(reason) = raw_reason
                && reason.trim() != title_trimmed
            {
                params.insert("approvalDescription".into(), json!(reason));
            }
        }
    }

    let new_hint = params
        .get("approvalHeaderHint")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let new_desc = params
        .get("approvalDescription")
        .and_then(Value::as_str)
        .map(str::to_owned);
    prev_hint != new_hint || prev_desc != new_desc
}

/// 解析 Codex 审批卡顶部同行内联原因提示（`approvalHeaderHint`）。
///
/// 用户定稿规范：
/// - 严禁携带 `完全访问：` 等任何权限模式前缀，仅输出纯原因短句；
/// - 场景 A：当前轮次按非 `full-access` 启动，运行中已将目标权限切换为 `full-access`（下轮生效）；
/// - 场景 B：当前轮次本身已按 `full-access` 启动，但仍触发 MCP 工具 / 浏览器站点 / 沙盒边界审批。
pub(crate) fn resolve_codex_approval_header_hint(
    method: &str,
    params: &Value,
    ctx: CodexPermissionRequestContext<'_>,
    is_browser_origin: bool,
    first_file_path: Option<&str>,
) -> Option<String> {
    let active_mode = ctx
        .active_turn_mode
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_mode = ctx.target_mode.map(str::trim).filter(|s| !s.is_empty());

    // 场景 A：当前轮次按非 full-access 启动，运行中目标权限已切为 full-access（下一轮自动生效）。
    if target_mode == Some("full-access") && active_mode != Some("full-access") {
        return Some("当前轮次仍按原权限执行，下一轮自动生效".to_owned());
    }

    // 场景 B：当前轮次已按 full-access 启动，但仍命中需额外确认的安全边界。
    if active_mode == Some("full-access") {
        return Some(match method {
            "mcpServer/elicitation/request" => {
                if is_browser_origin {
                    "外部站点访问需额外确认".to_owned()
                } else {
                    "MCP 外部工具调用需额外确认".to_owned()
                }
            }
            "item/permissions/requestApproval" => {
                "超出当前工作区沙盒边界，需单次或会话授权".to_owned()
            }
            "item/commandExecution/requestApproval" => {
                if params
                    .get("networkApprovalContext")
                    .is_some_and(Value::is_object)
                {
                    "外部网络访问受策略保护，需额外确认".to_owned()
                } else {
                    "命中命令安全规则或执行策略保护，需额外确认".to_owned()
                }
            }
            "item/fileChange/requestApproval" => {
                if let Some(p) = first_file_path.map(str::trim).filter(|s| !s.is_empty())
                    && is_sensitive_protected_path(p, false)
                {
                    "命中受保护路径安全边界，需额外确认".to_owned()
                } else {
                    "超出当前工作区沙盒边界，需单次或会话授权".to_owned()
                }
            }
            _ => "命中原生安全保护规则，需额外确认".to_owned(),
        });
    }

    None
}

fn codex_decision_option(
    option_id: &str,
    track: &'static str,
    scope: &'static str,
    primary: bool,
    danger: bool,
    label: impl Into<String>,
    description: impl Into<String>,
    decision: &str,
) -> PublicApprovalOption {
    PublicApprovalOption {
        option_id: option_id.into(),
        track,
        scope,
        primary,
        danger,
        label: label.into(),
        title: None,
        description: Some(description.into()),
        payload: json!({ "decision": decision }),
    }
}

fn accept_once_option() -> PublicApprovalOption {
    codex_decision_option(
        "accept",
        "allow",
        "once",
        true,
        false,
        "允许一次",
        "仅本次生效",
        "accept",
    )
}

fn accept_session_option(
    label: impl Into<String>,
    description: impl Into<String>,
) -> PublicApprovalOption {
    codex_decision_option(
        "accept_session",
        "allow",
        "session",
        false,
        false,
        label,
        description,
        "acceptForSession",
    )
}

fn decline_option() -> PublicApprovalOption {
    codex_decision_option(
        "decline",
        "deny",
        "once",
        true,
        false,
        "拒绝",
        "仅拒绝本次，继续当前轮次",
        "decline",
    )
}

fn cancel_option() -> PublicApprovalOption {
    codex_decision_option(
        "cancel",
        "deny",
        "cancel",
        false,
        true,
        "取消本轮",
        "中止当前轮次",
        "cancel",
    )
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
                        options.push(accept_once_option());
                    }
                    "acceptForSession" if !has_session => {
                        has_session = true;
                        let (label, desc) = if network.is_some() && !host_for_label.is_empty() {
                            (format!("允许访问 {host_for_label}"), "后续不再询问")
                        } else {
                            ("允许同类命令".to_owned(), "后续匹配命令不再询问")
                        };
                        options.push(accept_session_option(label, desc));
                    }
                    "decline" if !has_decline => {
                        has_decline = true;
                        options.push(decline_option());
                    }
                    "cancel" if !has_cancel => {
                        has_cancel = true;
                        options.push(cancel_option());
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
                    let trimmed_prefix = prefix.trim();
                    let (label, opt_title) = if trimmed_prefix.is_empty() {
                        ("始终允许同类命令".to_owned(), None)
                    } else {
                        let short = truncate_inline(trimmed_prefix, 64);
                        let label = format!("始终允许 {short}");
                        let full = format!("始终允许 {trimmed_prefix}");
                        let opt_title = (full != label).then_some(full);
                        (label, opt_title)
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
                        title: opt_title,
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
                            title: None,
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
                            title: None,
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
        options.push(accept_once_option());
        options.push(accept_session_option(
            if network.is_some() && !host_for_label.is_empty() {
                format!("允许访问 {host_for_label}")
            } else {
                "允许同类命令".to_owned()
            },
            if network.is_some() {
                "后续不再询问"
            } else {
                "后续匹配命令不再询问"
            },
        ));
        options.push(decline_option());
        options.push(cancel_option());
    }

    // 2026-12-24 实测修正（codex-cli 0.174.0）：commandExecution 的 availableDecisions 常仅列
    // ["accept", {execpolicy}, "cancel"] 而省略 "decline"，但服务端与 Codex App 均支持直接回传 "decline"；
    // 只要存在任意有效决策，始终确保提供主按钮「拒绝」，避免用户被迫只能取消整轮。
    if !has_decline && (has_accept || has_session || has_cancel || !options.is_empty()) {
        options.push(decline_option());
    }

    ApprovalViewSpec {
        category,
        title,
        description,
        header_hint: None,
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
        options.push(accept_once_option());
    }
    if allow_decision("acceptForSession") {
        options.push(accept_session_option(
            "允许后续文件修改",
            "不再逐次询问文件变更",
        ));
    }
    // 始终保留主按钮「拒绝」，防止部分请求省略 "decline" 导致只能取消整轮。
    options.push(decline_option());
    if allow_decision("cancel") {
        options.push(cancel_option());
    }

    ApprovalViewSpec {
        category: "file",
        title: "允许修改以下文件？".to_owned(),
        description,
        header_hint: None,
        risk_level: "normal",
        default_to_no: false,
        command: None,
        files,
        options,
    }
}

fn push_unique_non_empty_strings(
    value: Option<&Value>,
    out: &mut Vec<String>,
    seen: &mut std::collections::BTreeSet<String>,
) {
    match value {
        Some(Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = non_empty_str(item)
                    && seen.insert(s.to_owned())
                {
                    out.push(s.to_owned());
                }
            }
        }
        Some(Value::String(_)) => {
            if let Some(s) = value.and_then(non_empty_str)
                && seen.insert(s.to_owned())
            {
                out.push(s.to_owned());
            }
        }
        _ => {}
    }
}

/// 从 Codex `item/permissions/requestApproval` 的 `permissions` 字段提取文件系统路径与中文摘要，
/// 消除 `reason` 为空时的空白盲批卡片。
fn extract_codex_permissions_details(
    permissions: &Value,
) -> (Vec<ApprovalFileItem>, Option<String>) {
    let mut write_paths = Vec::new();
    let mut write_seen = std::collections::BTreeSet::new();
    let mut read_paths = Vec::new();
    let mut read_seen = std::collections::BTreeSet::new();

    if let Some(fs) = permissions
        .get("fileSystem")
        .or_else(|| permissions.get("file_system"))
        .filter(|v| v.is_object())
    {
        push_unique_non_empty_strings(fs.get("write"), &mut write_paths, &mut write_seen);
        push_unique_non_empty_strings(fs.get("read"), &mut read_paths, &mut read_seen);
    }

    // 按先 write 后 read 的顺序去重保序，填入审批卡文件列表。
    let mut files = Vec::new();
    let mut file_seen = std::collections::BTreeSet::new();
    for path in write_paths.iter().chain(read_paths.iter()) {
        if file_seen.insert(path.clone()) {
            files.push(ApprovalFileItem {
                path: path.clone(),
                added: None,
                deleted: None,
            });
        }
    }

    let mut network_enabled = false;
    let mut network_domains = Vec::new();
    let mut domain_seen = std::collections::BTreeSet::new();
    match permissions.get("network") {
        Some(Value::Bool(true)) => {
            network_enabled = true;
        }
        Some(Value::Object(obj)) => {
            for key in ["allowedDomains", "allowed_domains", "domains", "hosts"] {
                push_unique_non_empty_strings(obj.get(key), &mut network_domains, &mut domain_seen);
            }
            let explicit_enabled = obj.get("enabled").and_then(Value::as_bool);
            if !network_domains.is_empty()
                || explicit_enabled == Some(true)
                || (explicit_enabled != Some(false) && !obj.is_empty())
            {
                network_enabled = true;
            }
        }
        Some(Value::Array(_)) => {
            push_unique_non_empty_strings(
                permissions.get("network"),
                &mut network_domains,
                &mut domain_seen,
            );
            if !network_domains.is_empty() {
                network_enabled = true;
            }
        }
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let lower = trimmed.to_ascii_lowercase();
            if !trimmed.is_empty()
                && !matches!(lower.as_str(), "none" | "disabled" | "false" | "off")
            {
                network_enabled = true;
                if !matches!(
                    lower.as_str(),
                    "true" | "enabled" | "on" | "allow" | "allowed" | "full" | "restricted"
                ) && domain_seen.insert(trimmed.to_owned())
                {
                    network_domains.push(trimmed.to_owned());
                }
            }
        }
        _ => {}
    }

    let mut summary_parts = Vec::new();
    match (write_paths.is_empty(), read_paths.is_empty()) {
        (false, false) => summary_parts.push(format!(
            "请求 {} 个路径的写入与 {} 个路径的读取权限",
            write_paths.len(),
            read_paths.len()
        )),
        (false, true) => summary_parts.push(if write_paths.len() == 1 {
            "请求目录写入权限".to_owned()
        } else {
            format!("请求 {} 个路径的写入权限", write_paths.len())
        }),
        (true, false) => summary_parts.push(if read_paths.len() == 1 {
            "请求目录读取权限".to_owned()
        } else {
            format!("请求 {} 个路径的读取权限", read_paths.len())
        }),
        (true, true) => {}
    }

    if network_enabled {
        if !network_domains.is_empty() {
            let preview = network_domains
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join("、");
            if network_domains.len() > 3 {
                summary_parts.push(format!(
                    "请求网络访问（{preview} 等 {} 个域名）",
                    network_domains.len()
                ));
            } else {
                summary_parts.push(format!("请求网络访问（{preview}）"));
            }
        } else {
            summary_parts.push("请求网络访问权限".to_owned());
        }
    }

    if let Some(obj) = permissions.as_object() {
        let extra_keys: Vec<&str> = obj
            .iter()
            .filter(|(k, v)| {
                !matches!(k.as_str(), "fileSystem" | "file_system" | "network")
                    && !v.is_null()
                    && v.as_bool() != Some(false)
                    && !v.as_object().is_some_and(Map::is_empty)
                    && !v.as_array().is_some_and(Vec::is_empty)
            })
            .map(|(k, _)| k.as_str())
            .collect();
        if !extra_keys.is_empty() {
            summary_parts.push(format!("请求额外权限（{}）", extra_keys.join("、")));
        }
    }

    let summary = if summary_parts.is_empty() {
        Some("请求扩展当前轮次的权限范围".to_owned())
    } else {
        Some(summary_parts.join("；"))
    };
    (files, summary)
}

fn build_codex_permissions_view(params: &Value) -> ApprovalViewSpec {
    let permissions = params
        .get("permissions")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let (files, generated_summary) = extract_codex_permissions_details(&permissions);
    let description = non_empty_str(&params["reason"])
        .map(str::to_owned)
        .or(generated_summary);
    let options = vec![
        PublicApprovalOption {
            option_id: "grant_turn".into(),
            track: "allow",
            scope: "once",
            primary: true,
            danger: false,
            label: "允许一次".into(),
            title: None,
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
            title: None,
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
            title: None,
            description: Some("仅拒绝本次，继续当前轮次".into()),
            payload: json!({ "scope": "turn", "permissions": {} }),
        },
    ];
    ApprovalViewSpec {
        category: "permission",
        title: "允许授予请求的权限？".to_owned(),
        description,
        header_hint: None,
        risk_level: "normal",
        default_to_no: false,
        command: None,
        files,
        options,
    }
}

/// 判定 Codex MCP 工具审批是否属于执行绑定（`executionBound`），此类请求严禁远程一键放行，须在对应原生客户端处理。
pub(crate) fn is_codex_mcp_execution_bound(params: &Value) -> bool {
    params["serverName"].as_str() == Some("codex_apps")
        && params["_meta"]["connector_id"].as_str()
            == Some("connector_20205bf7d4e99a89d7154bb849718324")
}

fn parse_mcp_persist(value: Option<&Value>, required: bool) -> Option<Vec<&str>> {
    match value {
        None if !required => Some(Vec::new()),
        None => None,
        Some(Value::String(s)) if matches!(s.as_str(), "session" | "always") => {
            Some(vec![s.as_str()])
        }
        Some(Value::Array(arr))
            if (1..=2).contains(&arr.len())
                && arr
                    .iter()
                    .all(|v| matches!(v.as_str(), Some("session" | "always"))) =>
        {
            let mut result = Vec::new();
            for item in arr.iter().filter_map(Value::as_str) {
                if !result.contains(&item) {
                    result.push(item);
                }
            }
            (!result.is_empty()).then_some(result)
        }
        _ => None,
    }
}

/// 严格对齐前端 `approval-state.ts` 的 `browser` / `browser-use` origin 表单审批判定条件：
/// 仅当 `mode == "form"`、`serverName` 为 `browser`/`browser-use`、`requestedSchema.properties` 为空对象 `{}`、
/// `_meta.persist` 存在且合法、`_meta.origin` 非空时才下发白名单一键审批选项。
fn parse_codex_browser_origin_approval<'a>(
    params: &'a Value,
) -> Option<(&'a Map<String, Value>, &'a str, Vec<&'a str>)> {
    if params["mode"].as_str() != Some("form") {
        return None;
    }
    if !matches!(
        params["serverName"].as_str(),
        Some("browser" | "browser-use")
    ) {
        return None;
    }
    let props = params
        .pointer("/requestedSchema/properties")
        .and_then(Value::as_object)?;
    if !props.is_empty() {
        return None;
    }
    let meta = params.get("_meta")?.as_object()?;
    if meta
        .get("codex_approval_kind")
        .and_then(Value::as_str)
        .is_some_and(|kind| kind == "mcp_tool_call")
    {
        return None;
    }
    let persist = parse_mcp_persist(meta.get("persist"), true)?;
    let origin = meta.get("origin").and_then(non_empty_str)?;
    Some((meta, origin, persist))
}

fn is_codex_browser_origin_approval(params: &Value) -> bool {
    parse_codex_browser_origin_approval(params).is_some()
}

fn build_mcp_elicitation_options(
    persist: &[&str],
    session_label: String,
    session_title: Option<String>,
    always_label: String,
    always_title: Option<String>,
) -> Vec<PublicApprovalOption> {
    let mut options = vec![PublicApprovalOption {
        option_id: "accept".into(),
        track: "allow",
        scope: "once",
        primary: true,
        danger: false,
        label: "允许一次".into(),
        title: None,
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
            label: session_label,
            title: session_title,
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
            label: always_label,
            title: always_title,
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
        title: None,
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
        title: None,
        description: Some("中止当前轮次".into()),
        payload: json!({ "action": "cancel", "content": Value::Null, "_meta": Value::Null }),
    });
    options
}

fn build_codex_mcp_tool_view(params: &Value) -> Option<(ApprovalViewSpec, bool)> {
    if params["mode"].as_str() != Some("form") {
        return None;
    }
    let meta = params.get("_meta")?.as_object()?;
    let kind = meta
        .get("codex_approval_kind")
        .and_then(Value::as_str)
        .unwrap_or("");
    if kind == "mcp_tool_call" {
        // OPT-020 安全边界：与前端 `mcpToolApprovalPresentation` 保持一致的严格结构校验；
        // 凡 executionBound 或缺少 connector_id / tool_params / persist 非法的 unsupported 请求，绝不下发白名单选项。
        if is_codex_mcp_execution_bound(params) {
            return None;
        }
        if !meta.get("connector_id").is_some_and(Value::is_string)
            || !meta.get("tool_params").is_some_and(Value::is_object)
        {
            return None;
        }
        if ["connector_name", "tool_name", "tool_title"]
            .iter()
            .any(|key| meta.get(*key).is_some_and(|v| !v.is_string()))
        {
            return None;
        }
        if meta
            .get("codex_request_type")
            .is_some_and(|v| v.as_str() != Some("approval_request"))
        {
            return None;
        }
        let persist = parse_mcp_persist(meta.get("persist"), false)?;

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

        let tool_display = match (server_name, tool_name) {
            (Some(s), Some(t)) => format!("{s} / {t}"),
            (None, Some(t)) => t.to_owned(),
            (Some(s), None) => s.to_owned(),
            (None, None) => "该工具".to_owned(),
        };
        let options = build_mcp_elicitation_options(
            &persist,
            format!("允许调用 {tool_display}"),
            None,
            format!("始终允许 {tool_display}"),
            None,
        );

        return Some((
            ApprovalViewSpec {
                category: "mcp",
                title,
                description,
                header_hint: None,
                risk_level,
                default_to_no: false,
                command: None,
                files: Vec::new(),
                options,
            },
            false,
        ));
    }

    if let Some((browser_meta, origin, persist)) = parse_codex_browser_origin_approval(params) {
        let title = format!("允许访问 {origin}？");
        let description = browser_meta
            .get("subtitle")
            .and_then(non_empty_str)
            .or_else(|| non_empty_str(&params["message"]))
            .map(str::to_owned);
        let risk_level = if browser_meta.get("riskLevel").and_then(Value::as_str) == Some("high") {
            "high"
        } else {
            "normal"
        };
        let short_origin = truncate_inline(origin, 64);
        let session_label = format!("允许访问 {short_origin}");
        let session_title = (short_origin != origin).then(|| format!("允许访问 {origin}"));
        let always_label = format!("始终允许 {short_origin}");
        let always_title = (short_origin != origin).then(|| format!("始终允许 {origin}"));
        let options = build_mcp_elicitation_options(
            &persist,
            session_label,
            session_title,
            always_label,
            always_title,
        );
        return Some((
            ApprovalViewSpec {
                category: "mcp",
                title,
                description,
                header_hint: None,
                risk_level,
                default_to_no: false,
                command: None,
                files: Vec::new(),
                options,
            },
            true,
        ));
    }

    None
}

/// 为 Claude `can_use_tool` 构造三实例统一审批视图与白名单载荷（单测无上下文默认入口）。
#[cfg(test)]
pub(crate) fn build_claude_tool_approval_view(request: &Value) -> ApprovalViewSpec {
    build_claude_tool_approval_view_with_context(request, ClaudePermissionRequestContext::default())
}

/// 携带当前 Claude 会话权限上下文构造审批视图，在无限制已启用或切入待生效期间填充顶部同行 `approvalHeaderHint`。
pub(crate) fn build_claude_tool_approval_view_with_context(
    request: &Value,
    ctx: ClaudePermissionRequestContext<'_>,
) -> ApprovalViewSpec {
    let tool_name = request["tool_name"].as_str().unwrap_or("").trim();
    let input = &request["input"];
    let decision_reason = non_empty_str(&request["decision_reason"]);
    let raw_desc =
        non_empty_str(&request["description"]).or_else(|| non_empty_str(&input["description"]));
    let default_to_no = request["defaultToNo"] == true || request["default_to_no"] == true;
    let suppress_always =
        request["suppressAlwaysAllowRule"] == true || request["suppress_always_allow_rule"] == true;

    let (category, title, mut description, command, files) = if tool_name == "Bash" {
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
        // OPT-020 去重边界：Read 有文件列表时标题统一为「允许读取以下文件？」，路径仅在下方文件列表展示，避免与标题重复。
        let title = if tool_name == "Read" {
            if files.is_empty() {
                "允许读取文件？".to_owned()
            } else {
                "允许读取以下文件？".to_owned()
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
        title: None,
        description: Some("仅本次生效".into()),
        payload: json!({ "behavior": "allow" }),
    }];

    if let Some(suggestions) = request["permission_suggestions"].as_array() {
        let mut persist_add_rule_counts = std::collections::BTreeMap::<&str, usize>::new();
        for suggestion in suggestions {
            if suggestion["type"].as_str() == Some("addRules")
                && suggestion["behavior"].as_str().is_none_or(|b| b == "allow")
            {
                let dest = suggestion["destination"].as_str().unwrap_or("session");
                if matches!(dest, "localSettings" | "projectSettings" | "userSettings") {
                    *persist_add_rule_counts.entry(dest).or_insert(0) += 1;
                }
            }
        }
        for (idx, suggestion) in suggestions.iter().enumerate() {
            let dest = suggestion["destination"].as_str().unwrap_or("session");
            let duplicate_persist_dest =
                persist_add_rule_counts.get(dest).copied().unwrap_or(0) > 1;
            let Some((scope, label, opt_title, desc)) =
                describe_claude_suggestion(suggestion, suppress_always, duplicate_persist_dest)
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
                title: opt_title,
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
        title: None,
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
        title: None,
        description: Some("中止当前轮次".into()),
        payload: json!({
            "behavior": "deny",
            "message": "用户拒绝本次操作",
            "interrupt": true
        }),
    });

    let first_file_path = files
        .first()
        .map(|f| f.path.as_str())
        .or_else(|| non_empty_str(&request["blocked_path"]));
    let header_hint = resolve_claude_approval_header_hint(request, ctx, first_file_path);
    // 顶部同行 header_hint 已承载原因时，若正文 description 仅是同源 decision_reason，不再重复渲染第二行副标题（保持零增高）。
    if header_hint.is_some()
        && description.as_deref() == decision_reason
        && raw_desc.filter(|d| Some(*d) != decision_reason).is_none()
    {
        description = None;
    }

    ApprovalViewSpec {
        category,
        title,
        description,
        header_hint,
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
    disambiguate_persist_rule: bool,
) -> Option<(&'static str, String, Option<String>, String)> {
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
            // 安全边界：仅投影 allow 行为的规则到允许轨道，防止 behavior: "deny" 误入允许菜单。
            if suggestion["behavior"]
                .as_str()
                .is_some_and(|b| b != "allow")
            {
                return None;
            }
            let first_rule = suggestion["rules"].as_array().and_then(|arr| arr.first());
            let rule_tool = first_rule
                .and_then(|r| non_empty_str(&r["toolName"]))
                .unwrap_or("");
            let rule_content = first_rule
                .and_then(|r| non_empty_str(&r["ruleContent"]))
                .unwrap_or("");
            if let Some((base_label, desc)) = persist_copy {
                let (label, opt_title) = if !rule_content.is_empty() {
                    let full = format!("{base_label}（{rule_content}）");
                    if disambiguate_persist_rule {
                        let short =
                            format!("{base_label}（{}）", truncate_inline(rule_content, 36));
                        let title = (full != short).then_some(full);
                        (short, title)
                    } else {
                        (base_label.to_owned(), Some(full))
                    }
                } else {
                    (base_label.to_owned(), None)
                };
                return Some((scope, label, opt_title, desc.to_owned()));
            }
            let (label, opt_title) = if !rule_content.is_empty() {
                if rule_tool == "Bash" {
                    let short = format!("允许同类命令（{}）", truncate_inline(rule_content, 44));
                    let full = format!("允许同类命令（{rule_content}）");
                    let title = (full != short).then_some(full);
                    (short, title)
                } else if !rule_tool.is_empty() {
                    let short =
                        format!("允许 {rule_tool}（{}）", truncate_inline(rule_content, 40));
                    let full = format!("允许 {rule_tool}（{rule_content}）");
                    let title = (full != short).then_some(full);
                    (short, title)
                } else {
                    let short = format!("允许 {}", truncate_inline(rule_content, 48));
                    let full = format!("允许 {rule_content}");
                    let title = (full != short).then_some(full);
                    (short, title)
                }
            } else if !rule_tool.is_empty() {
                (format!("允许 {rule_tool}"), None)
            } else {
                ("允许同类操作".to_owned(), None)
            };
            Some((scope, label, opt_title, "后续匹配规则不再询问".to_owned()))
        }
        "addDirectories" => {
            let dirs: Vec<&str> = suggestion["directories"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(non_empty_str)
                .collect();
            let full_dirs = dirs.join(", ");
            let dir_summary = if dirs.is_empty() {
                "所选目录".to_owned()
            } else {
                truncate_inline(&full_dirs, 48)
            };
            if let Some((label, desc)) = persist_copy {
                let short = format!("{label}（{dir_summary}）");
                let full = if dirs.is_empty() {
                    short.clone()
                } else {
                    format!("{label}（{full_dirs}）")
                };
                let title = (full != short).then_some(full);
                return Some((scope, short, title, desc.to_owned()));
            }
            let short = format!("允许访问目录 {dir_summary}");
            let full = if dirs.is_empty() {
                short.clone()
            } else {
                format!("允许访问目录 {full_dirs}")
            };
            let title = (full != short).then_some(full);
            Some((scope, short, title, "后续不再询问".to_owned()))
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
                Some((scope, label, None, pdesc.to_owned()))
            } else {
                Some((scope, label, None, desc))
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

/// Antigravity 权限模式中文短名映射（供待生效原因提示与审批卡内联原因共用）。
pub(crate) fn agy_permission_short_label(mode: &str) -> &'static str {
    match mode.trim() {
        "accept-edits" => "自动编辑",
        "auto" => "自动执行",
        "bypassPermissions" => "无限制",
        _ => "询问确认",
    }
}

fn detect_agy_meta_force_ask_hint(params: &Value) -> Option<String> {
    let mut has_hook = false;
    let mut has_admin = false;
    let mut has_ask_rule = false;

    for meta in [
        params.pointer("/_meta/antigravity"),
        params.pointer("/toolCall/_meta/antigravity"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_object)
    {
        if let Some(admin_val) = meta.get("adminControls") {
            let active_admin = match admin_val {
                Value::Bool(b) => *b,
                Value::Object(obj) => !obj.is_empty(),
                Value::String(s) => !s.trim().is_empty(),
                _ => false,
            };
            if active_admin {
                has_admin = true;
            }
        }
        for key in [
            "hook",
            "hookName",
            "permissionReason",
            "reason",
            "policy",
            "rule",
        ] {
            let Some(val) = meta.get(key).and_then(non_empty_str) else {
                continue;
            };
            let lower = val.to_ascii_lowercase();
            let is_free_text_reason = key == "reason";
            if matches!(key, "hook" | "hookName")
                || lower.contains("force_ask")
                || lower.contains("pretooluse")
                || (!is_free_text_reason && lower.contains("hook"))
            {
                has_hook = true;
            } else if lower.contains("admincontrols")
                || (!is_free_text_reason && lower.contains("admin"))
            {
                has_admin = true;
            } else if !is_free_text_reason && (lower.contains("ask") || lower.contains("rule")) {
                has_ask_rule = true;
            }
        }
    }

    if has_hook {
        Some("命中本地 PreToolUse 钩子强制询问（force_ask），需单次确认".to_owned())
    } else if has_admin {
        Some("受组织管理员权限上限（AdminControls）约束，需确认".to_owned())
    } else if has_ask_rule {
        Some("命中本地 Ask 规则保护，需单次确认".to_owned())
    } else {
        None
    }
}

fn is_sensitive_protected_path(path: &str, include_claude: bool) -> bool {
    let normalized = path.trim().replace('\\', "/").to_ascii_lowercase();
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() {
        return false;
    }
    if include_claude
        && (normalized.contains("/.claude/")
            || normalized.starts_with(".claude/")
            || normalized.starts_with("~/.claude/")
            || trimmed == ".claude"
            || trimmed.ends_with("/.claude"))
    {
        return true;
    }
    const SEGMENTS: &[&str] = &["/.gemini/", "/.vscode/", "/.git/", "/.agents/", "/.elves/"];
    const EXACT_OR_SUFFIX_DIRS: &[&str] = &[
        ".gemini",
        ".gemini/config",
        ".vscode",
        ".git",
        ".agents",
        ".elves",
    ];
    const PREFIXES: &[&str] = &[
        ".gemini/",
        "~/.gemini/",
        ".vscode/",
        ".git/",
        ".agents/",
        ".elves/",
    ];
    SEGMENTS.iter().any(|seg| normalized.contains(seg))
        || PREFIXES.iter().any(|prefix| normalized.starts_with(prefix))
        || EXACT_OR_SUFFIX_DIRS
            .iter()
            .any(|dir| trimmed == *dir || trimmed.ends_with(&format!("/{dir}")))
}

pub(crate) fn is_agy_sensitive_protected_path(path: &str) -> bool {
    is_sensitive_protected_path(path, false)
}

pub(crate) fn is_claude_sensitive_protected_path(path: &str) -> bool {
    is_sensitive_protected_path(path, true)
}

/// Claude 权限模式中文短名映射（对齐前端 `PERMISSION_MODES_BY_BACKEND.claude` 按钮文案）。
pub(crate) fn claude_permission_short_label(mode: &str) -> &'static str {
    match mode.trim() {
        "acceptEdits" => "接受编辑",
        "plan" => "计划",
        "auto" => "自动",
        "bypassPermissions" => "绕过权限",
        _ => "手动",
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct ClaudePermissionRequestContext<'a> {
    pub requested_mode: Option<&'a str>,
    pub native_effective_mode: Option<&'a str>,
    pub permission_pending: bool,
}

/// 解析 Claude 审批卡顶部同行内联原因提示（`approvalHeaderHint`）。
///
/// 与 Antigravity P2 规范保持一致：内联于顶部身份行、不含权限模式前缀、不增加卡片高度；
/// 覆盖“切入绕过权限待生效期间”与“绕过权限已生效但仍命中钩子/敏感路径/规则强制询问”两类场景。
pub(crate) fn resolve_claude_approval_header_hint(
    request: &Value,
    ctx: ClaudePermissionRequestContext<'_>,
    first_file_path: Option<&str>,
) -> Option<String> {
    let req_mode = ctx.requested_mode.map(str::trim).filter(|s| !s.is_empty());
    let eff_mode = ctx
        .native_effective_mode
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_pending_bypass = req_mode == Some("bypassPermissions")
        && (ctx.permission_pending || eff_mode.is_some_and(|eff| eff != "bypassPermissions"));
    if is_pending_bypass {
        let eff_label = claude_permission_short_label(eff_mode.unwrap_or("default"));
        return Some(format!(
            "当前仍按“{eff_label}”执行，待原生可安全切换时自动生效"
        ));
    }

    let is_bypass_active =
        eff_mode == Some("bypassPermissions") || req_mode == Some("bypassPermissions");
    if !is_bypass_active {
        return None;
    }

    let reason_type = non_empty_str(&request["decision_reason_type"]).unwrap_or("");
    let decision_reason = non_empty_str(&request["decision_reason"]).unwrap_or("");
    let lower_reason = decision_reason.to_ascii_lowercase();

    if reason_type.eq_ignore_ascii_case("hook")
        || lower_reason.contains("pretooluse")
        || lower_reason.contains("hook")
    {
        return Some("命中本地 PreToolUse 钩子强制询问，需单次确认".to_owned());
    }
    if let Some(p) = first_file_path.map(str::trim).filter(|s| !s.is_empty())
        && is_claude_sensitive_protected_path(p)
    {
        return Some(format!("命中敏感路径或本地规则保护（{p}），需单次确认"));
    }
    let blocked_path = non_empty_str(&request["blocked_path"]);
    if reason_type.eq_ignore_ascii_case("rule")
        || blocked_path.is_some()
        || lower_reason.contains("outside allowed")
        || lower_reason.contains("ask")
    {
        if let Some(bp) = blocked_path {
            return Some(format!(
                "命中目录边界或本地 Ask 规则保护（{bp}），需单次确认"
            ));
        }
        return Some("命中本地 Ask 规则或目录边界保护，需单次确认".to_owned());
    }
    Some("命中原生安全保护规则，需单次确认".to_owned())
}

/// 解析 Antigravity 审批卡顶部同行内联原因提示（`approvalHeaderHint`）。
///
/// 用户定稿要求（2026-12-25）：
/// - 原因提示内联在审批卡顶部身份行（如“终端 / 文件修改”同行），不单独占用副标题行；
/// - 严禁包含 `无限制模式：`、`无限制 · 待生效：` 等权限模式前缀；
/// - 仅在“待下轮生效切入无限制”或“无限制模式已启用但仍触发强制询问”两类场景下返回提示，普通模式返回 `None`。
pub(crate) fn resolve_agy_approval_header_hint(
    params: &Value,
    requested_mode: Option<&str>,
    runtime_skip_permissions: bool,
    runtime_effective_mode: Option<&str>,
    has_allow_always: bool,
    first_file_path: Option<&str>,
) -> Option<String> {
    if !runtime_skip_permissions && requested_mode == Some("bypassPermissions") {
        let eff = runtime_effective_mode
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        let eff_label = agy_permission_short_label(eff);
        return Some(format!("当前轮次仍按“{eff_label}”执行，本轮结束后自动生效"));
    }

    if runtime_skip_permissions {
        if let Some((reason, _)) = format_agy_auto_review_reason(params) {
            return Some(reason);
        }
        if let Some(meta_hint) = detect_agy_meta_force_ask_hint(params) {
            return Some(meta_hint);
        }
        if let Some(p) = first_file_path.map(str::trim).filter(|s| !s.is_empty())
            && is_agy_sensitive_protected_path(p)
        {
            return Some(format!(
                "命中敏感路径或本地 Ask 规则保护（{p}），需单次确认"
            ));
        }
        if !has_allow_always {
            return Some("命中本地 PreToolUse 钩子、Ask 规则或权限上限，需单次确认".to_owned());
        }
        return Some("命中原生安全保护规则，需人工确认".to_owned());
    }

    None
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
        assert_eq!(view.title, "允许读取以下文件？");
        assert_eq!(view.files.len(), 1);
        assert_eq!(view.files[0].path, "/tmp/a.txt");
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
    fn codex_mcp_unsupported_and_permissions_and_long_title_guards() {
        // 1) executionBound MCP 请求绝不下发白名单选项，防止绕过原生客户端核对边界。
        let mut exec_bound = json!({
            "id": 10,
            "method": "mcpServer/elicitation/request",
            "params": {
                "threadId": "t1",
                "mode": "form",
                "serverName": "codex_apps",
                "_meta": {
                    "codex_approval_kind": "mcp_tool_call",
                    "connector_id": "connector_20205bf7d4e99a89d7154bb849718324",
                    "tool_params": {},
                    "persist": ["session"]
                }
            }
        });
        enrich_codex_approval_request(&mut exec_bound, None);
        assert!(exec_bound["params"].get("approvalOptions").is_none());
        assert!(resolve_private_option_payload(&exec_bound, "accept").is_none());

        // 2) item/permissions/requestApproval 归类为 permission，不得误归类为 mcp。
        let mut perm = json!({
            "id": 11,
            "method": "item/permissions/requestApproval",
            "params": { "threadId": "t1", "permissions": { "network": true } }
        });
        enrich_codex_approval_request(&mut perm, None);
        assert_eq!(perm["params"]["approvalCategory"], "permission");

        // 3) 超长 execpolicy 命令截断 label 但完整保留未截断 title 供悬停查看。
        let long_prefix = vec![
            "npm",
            "--prefix",
            "apps/elves-management",
            "run",
            "build:manager",
            "--",
            "--mode",
            "production",
            "--outDir",
            "dist/manager/release",
        ];
        let mut long_cmd = json!({
            "id": 12,
            "method": "item/commandExecution/requestApproval",
            "params": {
                "threadId": "t1",
                "command": long_prefix.join(" "),
                "availableDecisions": [
                    "accept",
                    { "acceptWithExecpolicyAmendment": { "execpolicy_amendment": long_prefix } },
                    "cancel"
                ]
            }
        });
        enrich_codex_approval_request(&mut long_cmd, None);
        let exec_opt = long_cmd["params"]["approvalOptions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["optionId"] == "execpolicy_0")
            .unwrap();
        assert!(exec_opt["label"].as_str().unwrap().ends_with('…'));
        assert_eq!(
            exec_opt["title"].as_str().unwrap(),
            format!("始终允许 {}", long_prefix.join(" "))
        );
    }

    #[test]
    fn claude_suggestions_reject_deny_rules_and_disambiguate_same_destination() {
        let req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "input": { "command": "npm test" },
            "permission_suggestions": [
                { "type": "addRules", "behavior": "deny", "destination": "session", "rules": [{ "toolName": "Bash", "ruleContent": "rm:*" }] },
                { "type": "addRules", "behavior": "allow", "destination": "localSettings", "rules": [{ "toolName": "Bash", "ruleContent": "npm test:*" }] },
                { "type": "addRules", "behavior": "allow", "destination": "localSettings", "rules": [{ "toolName": "Bash", "ruleContent": "npm run build:*" }] }
            ]
        });
        let view = build_claude_tool_approval_view(&req);
        assert!(
            !view.options.iter().any(|o| o.option_id == "suggestion_0"),
            "behavior=deny 规则不得混入允许菜单"
        );
        let persist_labels: Vec<&str> = view
            .options
            .iter()
            .filter(|o| o.scope == "persist")
            .map(|o| o.label.as_str())
            .collect();
        assert_eq!(persist_labels.len(), 2);
        assert_ne!(
            persist_labels[0], persist_labels[1],
            "同目标多条持久规则必须自动消歧"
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

    #[test]
    fn agy_approval_header_hint_covers_pending_and_bypass_force_ask_without_mode_prefix() {
        let assert_no_mode_prefix = |hint: &str| {
            assert!(
                !hint.starts_with("无限制模式") && !hint.starts_with("无限制 ·"),
                "顶部同行提示严禁带权限模式前缀：{hint}"
            );
        };

        // 1) 待下轮生效切入无限制：返回不含前缀的待生效说明。
        let pending_hint = resolve_agy_approval_header_hint(
            &json!({}),
            Some("bypassPermissions"),
            false,
            Some("auto"),
            true,
            None,
        )
        .expect("待切入无限制必须输出顶部原因提示");
        assert_eq!(
            pending_hint,
            "当前轮次仍按“自动执行”执行，本轮结束后自动生效"
        );
        assert_no_mode_prefix(&pending_hint);

        // 2) 无限制模式已启用 + autoReview escalated：直接复用结构化升级原因。
        let auto_review_params = json!({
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
        let escalated_hint = resolve_agy_approval_header_hint(
            &auto_review_params,
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            None,
        )
        .unwrap();
        assert_eq!(escalated_hint, "超出自动模式默认授权范围（write_file(/)）");
        assert_no_mode_prefix(&escalated_hint);

        // 3) 无限制模式已启用 + force_ask / PreToolUse 钩子元数据。
        let hook_hint = resolve_agy_approval_header_hint(
            &json!({ "_meta": { "antigravity": { "permissionReason": "force_ask" } } }),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            hook_hint,
            "命中本地 PreToolUse 钩子强制询问（force_ask），需单次确认"
        );
        assert_no_mode_prefix(&hook_hint);

        // 4) 无限制模式已启用 + AdminControls 元数据。
        let admin_hint = resolve_agy_approval_header_hint(
            &json!({ "toolCall": { "_meta": { "antigravity": { "adminControls": true } } } }),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            true,
            None,
        )
        .unwrap();
        assert_eq!(
            admin_hint,
            "受组织管理员权限上限（AdminControls）约束，需确认"
        );
        assert_no_mode_prefix(&admin_hint);

        // 5) 无限制模式已启用 + Ask 规则元数据。
        let ask_hint = resolve_agy_approval_header_hint(
            &json!({ "_meta": { "antigravity": { "policy": "ask" } } }),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            None,
        )
        .unwrap();
        assert_eq!(ask_hint, "命中本地 Ask 规则保护，需单次确认");
        assert_no_mode_prefix(&ask_hint);

        // 6) 无限制模式已启用 + 敏感配置路径。
        let path_hint = resolve_agy_approval_header_hint(
            &json!({}),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            Some(r"E:\repo\.gemini\config\settings.json"),
        )
        .unwrap();
        assert_eq!(
            path_hint,
            r"命中敏感路径或本地 Ask 规则保护（E:\repo\.gemini\config\settings.json），需单次确认"
        );
        assert_no_mode_prefix(&path_hint);

        // 7) 无限制模式已启用 + 默认诚实兜底（单次确认 vs 含 allow_always）。
        let fallback_once = resolve_agy_approval_header_hint(
            &json!({}),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            fallback_once,
            "命中本地 PreToolUse 钩子、Ask 规则或权限上限，需单次确认"
        );
        assert_no_mode_prefix(&fallback_once);

        let fallback_always = resolve_agy_approval_header_hint(
            &json!({}),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            true,
            None,
        )
        .unwrap();
        assert_eq!(fallback_always, "命中原生安全保护规则，需人工确认");
        assert_no_mode_prefix(&fallback_always);

        // 8) 常规模式（非无限制且未请求切入无限制）返回 None。
        assert!(
            resolve_agy_approval_header_hint(
                &auto_review_params,
                Some("auto"),
                false,
                Some("auto"),
                true,
                Some(".gemini/config/settings.json"),
            )
            .is_none()
        );

        // 9) 边界加固：自然语言 reason 中的普通词（asked / admin_panel.ts / hookup）不得误报为结构化钩子或 AdminControls。
        let natural_reason_hint = resolve_agy_approval_header_hint(
            &json!({ "_meta": { "antigravity": { "reason": "User asked to confirm admin_panel.ts" } } }),
            Some("bypassPermissions"),
            true,
            Some("bypassPermissions"),
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            natural_reason_hint,
            "命中本地 PreToolUse 钩子、Ask 规则或权限上限，需单次确认"
        );
        assert!(is_agy_sensitive_protected_path(r"E:\repo\.git"));
        assert!(is_agy_sensitive_protected_path("~/.gemini/GEMINI.md"));
        assert!(!is_agy_sensitive_protected_path(".gitignore"));
        assert!(!is_agy_sensitive_protected_path(".github/workflows/ci.yml"));
    }

    #[test]
    fn claude_approval_header_hint_covers_pending_and_bypass_force_ask_without_mode_prefix() {
        let assert_no_prefix = |text: &str| {
            assert!(
                !text.contains("绕过权限：") && !text.contains("无限制模式："),
                "Claude 顶栏原因不得包含权限模式前缀: {text}"
            );
        };

        // 1) 运行中切入 bypassPermissions 待生效期间（当前原生仍为 acceptEdits）
        let pending_req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "input": { "command": "git status" },
            "decision_reason": "Command requires approval"
        });
        let pending_view = build_claude_tool_approval_view_with_context(
            &pending_req,
            ClaudePermissionRequestContext {
                requested_mode: Some("bypassPermissions"),
                native_effective_mode: Some("acceptEdits"),
                permission_pending: true,
            },
        );
        let pending_hint = pending_view.header_hint.as_deref().unwrap();
        assert_eq!(
            pending_hint,
            "当前仍按“接受编辑”执行，待原生可安全切换时自动生效"
        );
        assert_no_prefix(pending_hint);
        assert!(
            pending_view.description.is_none(),
            "顶栏已承载原因且无独立 description 时不得重复输出正文副标题"
        );

        // 2) bypassPermissions 已生效但命中 PreToolUse 钩子
        let hook_req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Bash",
            "input": { "command": "rm -rf dist" },
            "decision_reason_type": "hook",
            "decision_reason": "PreToolUse hook returned ask"
        });
        let hook_view = build_claude_tool_approval_view_with_context(
            &hook_req,
            ClaudePermissionRequestContext {
                requested_mode: Some("bypassPermissions"),
                native_effective_mode: Some("bypassPermissions"),
                permission_pending: false,
            },
        );
        let hook_hint = hook_view.header_hint.as_deref().unwrap();
        assert_eq!(hook_hint, "命中本地 PreToolUse 钩子强制询问，需单次确认");
        assert_no_prefix(hook_hint);
        assert!(hook_view.description.is_none());

        // 3) bypassPermissions 已生效但编辑 .claude 敏感保护路径
        let sensitive_req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Edit",
            "input": { "file_path": ".claude/settings.json" },
            "decision_reason": "Protected configuration file"
        });
        let sensitive_view = build_claude_tool_approval_view_with_context(
            &sensitive_req,
            ClaudePermissionRequestContext {
                requested_mode: Some("bypassPermissions"),
                native_effective_mode: Some("bypassPermissions"),
                permission_pending: false,
            },
        );
        assert_eq!(
            sensitive_view.header_hint.as_deref(),
            Some("命中敏感路径或本地规则保护（.claude/settings.json），需单次确认")
        );

        // 4) bypassPermissions 已生效但命中目录越界 / Ask 规则（含 blocked_path）
        let rule_req = json!({
            "subtype": "can_use_tool",
            "tool_name": "Read",
            "input": { "file_path": "/etc/passwd" },
            "blocked_path": "/etc",
            "decision_reason_type": "rule",
            "decision_reason": "Path is outside allowed working directories"
        });
        let rule_view = build_claude_tool_approval_view_with_context(
            &rule_req,
            ClaudePermissionRequestContext {
                requested_mode: Some("bypassPermissions"),
                native_effective_mode: Some("bypassPermissions"),
                permission_pending: false,
            },
        );
        assert_eq!(
            rule_view.header_hint.as_deref(),
            Some("命中目录边界或本地 Ask 规则保护（/etc），需单次确认")
        );

        // 5) 常规非无限制模式保持 header_hint 为 None 且保留原正文 decision_reason
        let normal_view = build_claude_tool_approval_view_with_context(
            &rule_req,
            ClaudePermissionRequestContext {
                requested_mode: Some("default"),
                native_effective_mode: Some("default"),
                permission_pending: false,
            },
        );
        assert!(normal_view.header_hint.is_none());
        assert_eq!(
            normal_view.description.as_deref(),
            Some("Path is outside allowed working directories")
        );
    }

    #[test]
    fn codex_permissions_view_extracts_filesystem_paths_and_network_summary() {
        // 1) 无 reason 时自动提取 fileSystem.write/read（去重保序）与 network 域名摘要，消除空白盲批卡片。
        let mut frame = json!({
            "id": 21,
            "method": "item/permissions/requestApproval",
            "params": {
                "threadId": "t1",
                "permissions": {
                    "fileSystem": {
                        "write": ["E:\\repo\\out", "E:\\repo\\out", "E:\\repo\\cache"],
                        "read": ["E:\\repo\\cache", "E:\\shared\\config"]
                    },
                    "network": {
                        "enabled": true,
                        "allowedDomains": ["api.github.com", "registry.npmjs.org"]
                    }
                }
            }
        });
        enrich_codex_approval_request(&mut frame, None);
        assert_eq!(frame["params"]["approvalCategory"], "permission");
        let files = frame["params"]["approvalFiles"].as_array().unwrap();
        assert_eq!(files.len(), 3);
        assert_eq!(files[0]["path"], "E:\\repo\\out");
        assert_eq!(files[1]["path"], "E:\\repo\\cache");
        assert_eq!(files[2]["path"], "E:\\shared\\config");
        let desc = frame["params"]["approvalDescription"].as_str().unwrap();
        assert!(desc.contains("写入"), "desc={desc}");
        assert!(desc.contains("读取"), "desc={desc}");
        assert!(desc.contains("api.github.com"), "desc={desc}");
        assert!(desc.contains("registry.npmjs.org"), "desc={desc}");
        // 原有 3 项白名单选项与原生载荷完全保持兼容。
        let opts = frame["params"]["approvalOptions"].as_array().unwrap();
        let ids: Vec<&str> = opts.iter().filter_map(|o| o["optionId"].as_str()).collect();
        assert_eq!(ids, vec!["grant_turn", "grant_session", "decline"]);
        assert_eq!(
            resolve_private_option_payload(&frame, "grant_turn").unwrap()["scope"],
            "turn"
        );
        assert_eq!(
            resolve_private_option_payload(&frame, "grant_session").unwrap()["scope"],
            "session"
        );
        assert_eq!(
            resolve_private_option_payload(&frame, "decline").unwrap()["permissions"],
            json!({})
        );

        // 2) 原生 reason 非空时优先保留 reason，同时继续填充 approvalFiles。
        let mut with_reason = json!({
            "id": 22,
            "method": "item/permissions/requestApproval",
            "params": {
                "threadId": "t1",
                "reason": "构建产物需要写入外部输出目录",
                "permissions": {
                    "file_system": { "write": ["/tmp/build"] },
                    "network": true
                }
            }
        });
        enrich_codex_approval_request(&mut with_reason, None);
        assert_eq!(
            with_reason["params"]["approvalDescription"],
            "构建产物需要写入外部输出目录"
        );
        assert_eq!(
            with_reason["params"]["approvalFiles"][0]["path"],
            "/tmp/build"
        );
    }

    #[test]
    fn codex_mcp_browser_origin_approval_builds_whitelist_and_rejects_invalid_forms() {
        // 1) browser + persist 数组 ["session", "always"] 生成完整 5 项白名单。
        let mut browser_frame = json!({
            "id": 31,
            "method": "mcpServer/elicitation/request",
            "params": {
                "threadId": "t1",
                "mode": "form",
                "serverName": "browser",
                "message": "Allow browser access to origin",
                "requestedSchema": { "type": "object", "properties": {} },
                "_meta": {
                    "origin": "https://example.com",
                    "persist": ["session", "always"]
                }
            }
        });
        enrich_codex_approval_request(&mut browser_frame, None);
        assert_eq!(browser_frame["params"]["approvalCategory"], "mcp");
        assert_eq!(
            browser_frame["params"]["approvalTitle"],
            "允许访问 https://example.com？"
        );
        let opts = browser_frame["params"]["approvalOptions"]
            .as_array()
            .unwrap();
        let ids: Vec<&str> = opts.iter().filter_map(|o| o["optionId"].as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "accept",
                "accept_session",
                "accept_always",
                "decline",
                "cancel"
            ]
        );
        assert_eq!(
            resolve_private_option_payload(&browser_frame, "accept").unwrap(),
            &json!({ "action": "accept", "content": {}, "_meta": Value::Null })
        );
        assert_eq!(
            resolve_private_option_payload(&browser_frame, "accept_session").unwrap(),
            &json!({ "action": "accept", "content": {}, "_meta": { "persist": "session" } })
        );
        assert_eq!(
            resolve_private_option_payload(&browser_frame, "accept_always").unwrap(),
            &json!({ "action": "accept", "content": {}, "_meta": { "persist": "always" } })
        );
        assert_eq!(
            resolve_private_option_payload(&browser_frame, "decline").unwrap(),
            &json!({ "action": "decline", "content": Value::Null, "_meta": Value::Null })
        );
        assert_eq!(
            resolve_private_option_payload(&browser_frame, "cancel").unwrap(),
            &json!({ "action": "cancel", "content": Value::Null, "_meta": Value::Null })
        );

        // 2) browser-use + 单字符串 persist: "session" 生成 4 项白名单（不含 accept_always）。
        let mut browser_use_frame = json!({
            "id": 32,
            "method": "mcpServer/elicitation/request",
            "params": {
                "threadId": "t1",
                "mode": "form",
                "serverName": "browser-use",
                "requestedSchema": { "properties": {} },
                "_meta": {
                    "origin": "https://docs.rs",
                    "persist": "session"
                }
            }
        });
        enrich_codex_approval_request(&mut browser_use_frame, None);
        let ids: Vec<&str> = browser_use_frame["params"]["approvalOptions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|o| o["optionId"].as_str())
            .collect();
        assert_eq!(ids, vec!["accept", "accept_session", "decline", "cancel"]);

        // 3) 非空表单字段、缺少 persist/origin 或非法 persist 均不得生成一键放行白名单。
        let invalid_cases = [
            json!({
                "id": 33,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": "t1",
                    "mode": "form",
                    "serverName": "browser",
                    "requestedSchema": { "properties": { "token": { "type": "string" } } },
                    "_meta": { "origin": "https://example.com", "persist": ["session"] }
                }
            }),
            json!({
                "id": 34,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": "t1",
                    "mode": "form",
                    "serverName": "browser",
                    "requestedSchema": { "properties": {} },
                    "_meta": { "origin": "https://example.com" }
                }
            }),
            json!({
                "id": 35,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": "t1",
                    "mode": "form",
                    "serverName": "browser-use",
                    "requestedSchema": { "properties": {} },
                    "_meta": { "origin": "   ", "persist": ["session"] }
                }
            }),
            json!({
                "id": 36,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": "t1",
                    "mode": "form",
                    "serverName": "browser",
                    "requestedSchema": { "properties": {} },
                    "_meta": { "origin": "https://example.com", "persist": ["forever"] }
                }
            }),
            json!({
                "id": 37,
                "method": "mcpServer/elicitation/request",
                "params": {
                    "threadId": "t1",
                    "mode": "form",
                    "serverName": "other-mcp",
                    "requestedSchema": { "properties": {} },
                    "_meta": { "origin": "https://example.com", "persist": ["session"] }
                }
            }),
        ];
        for mut case in invalid_cases {
            enrich_codex_approval_request(&mut case, None);
            assert!(
                case["params"].get("approvalOptions").is_none(),
                "非法表单不得下发白名单: {case}"
            );
            assert!(resolve_private_option_payload(&case, "accept").is_none());
        }
    }

    #[test]
    fn codex_approval_header_hint_covers_pending_full_access_active_full_access_and_clear() {
        let assert_no_mode_prefix = |hint: &str| {
            assert!(
                !hint.starts_with("完全访问：") && !hint.starts_with("完全访问 ·"),
                "Codex 顶栏原因不得包含权限模式前缀: {hint}"
            );
        };

        // 1) 场景 A：本轮按 auto 启动，运行中目标权限切为 full-access，并验证切回后无损清除且保留 approvalFiles。
        let mut file_frame = json!({
            "id": 41,
            "method": "item/fileChange/requestApproval",
            "params": {
                "threadId": "t1",
                "reason": "当前轮次仍按原权限执行，下一轮自动生效"
            }
        });
        let cached = json!([
            { "path": "E:\\repo\\src\\main.rs", "kind": { "type": "update" }, "diff": "+let x = 1;\n" }
        ]);
        enrich_codex_approval_request_with_context(
            &mut file_frame,
            Some(&cached),
            CodexPermissionRequestContext {
                active_turn_mode: Some("auto"),
                target_mode: Some("full-access"),
            },
        );
        let pending_hint = file_frame["params"]["approvalHeaderHint"].as_str().unwrap();
        assert_eq!(pending_hint, "当前轮次仍按原权限执行，下一轮自动生效");
        assert_no_mode_prefix(pending_hint);
        assert!(
            file_frame["params"].get("approvalDescription").is_none(),
            "与顶栏提示同源重复时须清空正文副标题避免双行重复"
        );
        assert_eq!(
            file_frame["params"]["approvalFiles"][0]["path"],
            "E:\\repo\\src\\main.rs"
        );

        // 中途切回原权限 auto：清除 approvalHeaderHint 且不丢失既有 approvalFiles 与白名单载荷。
        let changed = refresh_codex_approval_header_hint(
            &mut file_frame,
            CodexPermissionRequestContext {
                active_turn_mode: Some("auto"),
                target_mode: Some("auto"),
            },
        );
        assert!(changed);
        assert!(file_frame["params"].get("approvalHeaderHint").is_none());
        assert_eq!(
            file_frame["params"]["approvalFiles"][0]["path"],
            "E:\\repo\\src\\main.rs"
        );
        assert!(resolve_private_option_payload(&file_frame, "accept").is_some());

        // 2) 场景 B：本轮已按 full-access 启动，仍触发 MCP 工具 / browser-use / permissions 审批。
        let full_ctx = CodexPermissionRequestContext {
            active_turn_mode: Some("full-access"),
            target_mode: Some("full-access"),
        };

        let mut mcp_frame = json!({
            "id": 42,
            "method": "mcpServer/elicitation/request",
            "params": {
                "threadId": "t1",
                "mode": "form",
                "serverName": "github",
                "_meta": {
                    "codex_approval_kind": "mcp_tool_call",
                    "connector_id": "github-conn",
                    "tool_name": "create_issue",
                    "tool_params": {}
                }
            }
        });
        enrich_codex_approval_request_with_context(&mut mcp_frame, None, full_ctx);
        let mcp_hint = mcp_frame["params"]["approvalHeaderHint"].as_str().unwrap();
        assert_eq!(mcp_hint, "MCP 外部工具调用需额外确认");
        assert_no_mode_prefix(mcp_hint);

        let mut browser_frame = json!({
            "id": 43,
            "method": "mcpServer/elicitation/request",
            "params": {
                "threadId": "t1",
                "mode": "form",
                "serverName": "browser-use",
                "requestedSchema": { "properties": {} },
                "_meta": {
                    "origin": "https://example.org",
                    "persist": ["session"]
                }
            }
        });
        enrich_codex_approval_request_with_context(&mut browser_frame, None, full_ctx);
        let browser_hint = browser_frame["params"]["approvalHeaderHint"]
            .as_str()
            .unwrap();
        assert_eq!(browser_hint, "外部站点访问需额外确认");
        assert_no_mode_prefix(browser_hint);

        let mut perm_frame = json!({
            "id": 44,
            "method": "item/permissions/requestApproval",
            "params": {
                "threadId": "t1",
                "permissions": { "fileSystem": { "write": ["/etc/hosts"] } }
            }
        });
        enrich_codex_approval_request_with_context(&mut perm_frame, None, full_ctx);
        let perm_hint = perm_frame["params"]["approvalHeaderHint"].as_str().unwrap();
        assert_eq!(perm_hint, "超出当前工作区沙盒边界，需单次或会话授权");
        assert_no_mode_prefix(perm_hint);

        // 3) 常规模式（非 full-access 且未切入 full-access）不输出 approvalHeaderHint。
        let mut normal_cmd = json!({
            "id": 45,
            "method": "item/commandExecution/requestApproval",
            "params": { "threadId": "t1", "command": "cargo test" }
        });
        enrich_codex_approval_request_with_context(
            &mut normal_cmd,
            None,
            CodexPermissionRequestContext {
                active_turn_mode: Some("auto"),
                target_mode: Some("auto"),
            },
        );
        assert!(normal_cmd["params"].get("approvalHeaderHint").is_none());
    }
}
