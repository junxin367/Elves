//! 统一 API 错误域模型：在编译期与类型层强制隔离「Elves 设备/密钥/本机授权 401」与「下游 CLI 未登录 424」。
//!
//! 关键不变量：
//! 1. `ApiError.code` 与 `ApiError.kind` 均仅在本模块内部可构造与修改，兄弟模块无法使用结构体字面量绕过构造器，也无法事后篡改状态码；
//! 2. 全仓唯一能产出 `ApiErrorKind::DeviceAuth` 与对外 HTTP/WS `401` 的入口是 `ApiError::device_unauthorized`；
//! 3. 任何非授权构造器（包括动态传入 `401` 的 `ApiError::new(code, msg)`，以及组合 `ApiError` 的 `McpError`/`SkillError`）
//!    遇到 `401` 均自动收敛为 `ApiErrorKind::BackendAuth`（`424` + `backendAuthRequired: true`）；
//! 4. 所有协议出口统一经 `status_code()` 与 `error_payload()` 输出，保证 HTTP / Read-Over-WS / 回执单源一致。

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use elves_protocol_types::ElvesErrorKind;
use serde_json::{Value, json};

use crate::RejectReason;

/// 下游模型 CLI / 上游账号未登录或上游返回 401 时的对外专用 HTTP/WS 状态码（424 Failed Dependency）。
/// 严禁复用 401：401 专用于 Elves 自身设备/密钥/本机授权失效，防止手机端、网页与桌面端误将下游 CLI 未登录当成本设备授权过期而自动退出。
pub(crate) const BACKEND_AUTH_REQUIRED_STATUS: u16 = 424;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApiErrorKind {
    /// 常规业务、参数、资源缺失或上游非鉴权错误（严禁对外输出 401）。
    General,
    /// Elves 自身设备、访问密钥或本机客户端授权失效（唯一允许对外输出 HTTP/WS 401 的错误域）。
    DeviceAuth,
    /// 下游模型 CLI（Antigravity / Claude / Codex）未登录或上游返回 401（统一输出 424 + backendAuthRequired）。
    BackendAuth,
}

#[derive(Debug, Clone)]
pub(crate) struct ApiError {
    code: u16,
    kind: ApiErrorKind,
    error_kind: ElvesErrorKind,
    pub(crate) message: String,
    pub(crate) outcome_unknown: bool,
    error_code: Option<&'static str>,
    extra: Option<serde_json::Map<String, Value>>,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    /// 构造非 Elves 设备授权错误；若误传 `401`（如动态透传上游 HTTP 状态码），
    /// 自动隔离为 `BackendAuth`（`424`）而非设备授权 `401`。
    pub(crate) fn new(code: u16, message: impl Into<String>) -> Self {
        if code == 401 || code == BACKEND_AUTH_REQUIRED_STATUS {
            return Self::backend_auth_required(message);
        }
        Self {
            code,
            kind: ApiErrorKind::General,
            error_kind: ElvesErrorKind::Unknown,
            message: message.into(),
            outcome_unknown: false,
            error_code: None,
            extra: None,
        }
    }

    /// 唯一合法构造 Elves 设备/访问密钥/本机授权 `401` 的入口（仅限 Elves 自身鉴权边界调用）。
    pub(crate) fn device_unauthorized(message: impl Into<String>) -> Self {
        Self {
            code: 401,
            kind: ApiErrorKind::DeviceAuth,
            error_kind: ElvesErrorKind::DeviceAuthRequired,
            message: message.into(),
            outcome_unknown: false,
            error_code: None,
            extra: None,
        }
    }

    /// 构造下游模型 CLI（Antigravity / Claude / Codex）未登录或上游返回 401 错误。
    pub(crate) fn backend_auth_required(message: impl Into<String>) -> Self {
        Self {
            code: BACKEND_AUTH_REQUIRED_STATUS,
            kind: ApiErrorKind::BackendAuth,
            error_kind: ElvesErrorKind::BackendAuthRequired,
            message: message.into(),
            outcome_unknown: false,
            error_code: None,
            extra: None,
        }
    }

    /// 在错误产生处绑定结构化 [`ElvesErrorKind`]，供调用方按强类型枚举分发而非扫描错误文本。
    pub(crate) fn with_error_kind(mut self, error_kind: ElvesErrorKind) -> Self {
        self.error_kind = error_kind;
        self
    }

    /// 返回当前错误携带的结构化种类（未显式设置时为 [`ElvesErrorKind::Unknown`]）。
    pub(crate) fn error_kind(&self) -> ElvesErrorKind {
        self.error_kind
    }

    pub(crate) fn with_outcome_unknown(mut self, unknown: bool) -> Self {
        self.outcome_unknown = unknown;
        self
    }

    /// 附加固定业务错误码（输出为对外载荷中的 `errorCode` 字段），便于前端按明确类型呈现针对性恢复入口。
    pub(crate) fn with_error_code(mut self, error_code: &'static str) -> Self {
        self.error_code = Some(error_code);
        self
    }

    /// 返回当前错误携带的固定业务错误码（未显式设置时为 `None`）。
    pub(crate) fn error_code(&self) -> Option<&'static str> {
        self.error_code
    }

    /// 附加结构化错误扩展字段（绝不覆盖核心协议键），使 HTTP / WS / 回执单源透传恢复上下文。
    pub(crate) fn with_extra_field(mut self, key: impl Into<String>, value: Value) -> Self {
        self.extra
            .get_or_insert_with(serde_json::Map::new)
            .insert(key.into(), value);
        self
    }

    /// 保留原有错误域（`DeviceAuth` / `BackendAuth` / `General`）与状态码，仅替换展示文案。
    /// 避免包装层用 `ApiError::new(err.status_code(), ...)` 重造错误时把合法 `DeviceAuth (401)` 误降级为 `424`。
    pub(crate) fn with_message(&self, message: impl Into<String>) -> Self {
        Self {
            code: self.code,
            kind: self.kind,
            error_kind: self.error_kind,
            message: message.into(),
            outcome_unknown: self.outcome_unknown,
            error_code: self.error_code,
            extra: self.extra.clone(),
        }
    }

    pub(crate) fn is_device_auth(&self) -> bool {
        self.kind == ApiErrorKind::DeviceAuth
    }

    pub(crate) fn is_backend_auth_required(&self) -> bool {
        self.kind == ApiErrorKind::BackendAuth
    }

    /// 对外 HTTP / Read-Over-WS / 回执唯一权威状态码（只读，无法被兄弟模块修改）。
    pub(crate) fn status_code(&self) -> u16 {
        match self.kind {
            ApiErrorKind::DeviceAuth => 401,
            ApiErrorKind::BackendAuth => BACKEND_AUTH_REQUIRED_STATUS,
            ApiErrorKind::General => {
                debug_assert_ne!(self.code, 401);
                if self.code == 401 {
                    BACKEND_AUTH_REQUIRED_STATUS
                } else {
                    self.code
                }
            }
        }
    }

    /// 统一构造对外 HTTP、Read-Over-WS 与 `/api/action/*` 回执共享的错误载荷，
    /// 避免三处分别拼装时遗漏 `backendAuthRequired` / `outcomeUnknown` / `notSent` 字段。
    pub(crate) fn error_payload(&self, include_code: bool) -> Value {
        let mut payload = json!({"ok": false, "message": self.message});
        if include_code {
            payload["code"] = json!(self.status_code());
        }
        if self.is_backend_auth_required() {
            payload["backendAuthRequired"] = json!(true);
        }
        if self.outcome_unknown {
            payload["outcomeUnknown"] = json!(true);
        } else {
            // 用户要求明确未执行时不显示回执确认；与 execute 的 ApiError 判定保持一致，
            // 503 等服务拒绝也携带未派发证据，不能让前端仅凭 HTTP 码误判为结果未知。
            payload["notSent"] = json!(true);
        }
        if let Some(error_code) = self.error_code {
            payload["errorCode"] = json!(error_code);
        }
        if let Some(extra) = &self.extra
            && let Some(obj) = payload.as_object_mut()
        {
            for (key, value) in extra {
                if matches!(
                    key.as_str(),
                    "ok" | "message"
                        | "code"
                        | "backendAuthRequired"
                        | "outcomeUnknown"
                        | "notSent"
                        | "errorCode"
                ) {
                    continue;
                }
                obj.insert(key.clone(), value.clone());
            }
        }
        payload
    }

    pub(crate) fn after_admission(mut self) -> Self {
        self.outcome_unknown = true;
        self.message =
            "访问授权已失效，无法确认原操作结果。请勿重复发送，重新连接后请查看会话确认。".into();
        self
    }
}

/// 下游模型 CLI 统一出口防线：放行 `HarnessAuthorization` 合法产出的 `DeviceAuth (401)`，
/// 仅拦截降级非 `DeviceAuth` 却携带 `401` 的异常，确保既不误登出正常设备，也不吞掉已撤销设备的真实 401。
pub(crate) fn sanitize_backend_api_error(failure: anyhow::Error) -> anyhow::Error {
    if let Some(existing) = failure.downcast_ref::<ApiError>()
        && !existing.is_device_auth()
        && existing.status_code() == 401
    {
        let mut sanitized = ApiError::backend_auth_required(existing.message.clone())
            .with_outcome_unknown(existing.outcome_unknown);
        sanitized.error_code = existing.error_code;
        sanitized.extra = existing.extra.clone();
        return sanitized.into();
    }
    failure
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let payload = self.error_payload(false);
        let mut response = (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST),
            Json(payload),
        )
            .into_response();
        response.extensions_mut().insert(RejectReason(self.message));
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_error_enforces_device_vs_backend_auth_domain_boundary() {
        // 1) ApiError::new(401, ...) 绝不能产出设备 401，必须自动隔离为 BackendAuth(424)
        let dynamic_401 = ApiError::new(401, "Authentication required");
        assert!(!dynamic_401.is_device_auth());
        assert!(dynamic_401.is_backend_auth_required());
        assert_eq!(dynamic_401.status_code(), BACKEND_AUTH_REQUIRED_STATUS);
        let payload = dynamic_401.error_payload(true);
        assert_eq!(payload["code"], BACKEND_AUTH_REQUIRED_STATUS);
        assert_eq!(payload["backendAuthRequired"], true);
        assert_eq!(
            dynamic_401.into_response().status(),
            StatusCode::FAILED_DEPENDENCY
        );

        // 2) 只有 device_unauthorized 能产出 DeviceAuth 与 HTTP 401，且不含 backendAuthRequired
        let device_401 = ApiError::device_unauthorized("设备授权已撤销或过期");
        assert!(device_401.is_device_auth());
        assert!(!device_401.is_backend_auth_required());
        assert_eq!(device_401.status_code(), 401);
        let dev_payload = device_401.error_payload(true);
        assert_eq!(dev_payload["code"], 401);
        assert!(dev_payload.get("backendAuthRequired").is_none());
        assert_eq!(
            device_401.into_response().status(),
            StatusCode::UNAUTHORIZED
        );

        // 3) sanitize_backend_api_error 放行合法 DeviceAuth (401)，并保证内部不变量稳固
        let real_device_401 = sanitize_backend_api_error(
            ApiError::device_unauthorized("设备授权已撤销或过期")
                .with_outcome_unknown(true)
                .into(),
        );
        let kept_device = real_device_401.downcast_ref::<ApiError>().unwrap();
        assert!(kept_device.is_device_auth());
        assert!(!kept_device.is_backend_auth_required());
        assert_eq!(kept_device.status_code(), 401);
        assert!(kept_device.outcome_unknown);

        // 4) with_message 包装必须保留原错误域（DeviceAuth 不会降级为 424）
        let wrapped_device =
            ApiError::device_unauthorized("原授权失效").with_message("包装后授权失效");
        assert!(wrapped_device.is_device_auth());
        assert_eq!(wrapped_device.status_code(), 401);
        assert_eq!(wrapped_device.message, "包装后授权失效");
    }

    /// 跳过 Rust 词法单元中的注释、常规/原始字符串与字符字面量，返回消费后的新偏移；
    /// 若当前位置不是上述词法单元，返回 `None`。
    fn skip_rust_non_code(bytes: &[u8], start: usize) -> Option<usize> {
        let n = bytes.len();
        if start >= n {
            return None;
        }
        // 1) 行注释 // ...
        if start + 1 < n && bytes[start] == b'/' && bytes[start + 1] == b'/' {
            let mut i = start + 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            return Some(i);
        }
        // 2) 嵌套块注释 /* ... */
        if start + 1 < n && bytes[start] == b'/' && bytes[start + 1] == b'*' {
            let mut i = start + 2;
            let mut depth = 1usize;
            while i + 1 < n && depth > 0 {
                if bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            return Some(if depth == 0 { i } else { n });
        }
        // 3) 原始字符串 r"..." / r#"..."# / br#"..."# / cr#"..."#
        let raw_prefix = if bytes[start] == b'r' {
            Some(start + 1)
        } else if start + 1 < n && matches!(bytes[start], b'b' | b'c') && bytes[start + 1] == b'r' {
            Some(start + 2)
        } else {
            None
        };
        if let Some(mut j) = raw_prefix {
            // 仅当前面不是标识符字符时才可能是原始字符串前缀
            let preceded_by_ident =
                start > 0 && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_');
            if !preceded_by_ident {
                let mut hashes = 0usize;
                while j < n && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < n && bytes[j] == b'"' {
                    j += 1;
                    while j < n {
                        if bytes[j] == b'"' {
                            let mut matched = 0usize;
                            while matched < hashes
                                && j + 1 + matched < n
                                && bytes[j + 1 + matched] == b'#'
                            {
                                matched += 1;
                            }
                            if matched == hashes {
                                return Some(j + 1 + hashes);
                            }
                        }
                        j += 1;
                    }
                    return Some(n);
                }
            }
        }
        // 4) 常规字符串 "..." / b"..." / c"..."
        let str_quote = if bytes[start] == b'"' {
            Some(start)
        } else if start + 1 < n
            && matches!(bytes[start], b'b' | b'c')
            && bytes[start + 1] == b'"'
            && !(start > 0
                && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_'))
        {
            Some(start + 1)
        } else {
            None
        };
        if let Some(q) = str_quote {
            let mut i = q + 1;
            while i < n {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    return Some(i + 1);
                }
                i += 1;
            }
            return Some(n);
        }
        // 5) 字符/字节字面量 'a' / '\n' / '\'' / '\x7f' / '\u{...}' / b'{'（精确排除生命周期 'a / 'static）
        let char_quote = if bytes[start] == b'\'' {
            Some(start)
        } else if start + 1 < n
            && bytes[start] == b'b'
            && bytes[start + 1] == b'\''
            && !(start > 0
                && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_'))
        {
            Some(start + 1)
        } else {
            None
        };
        if let Some(q) = char_quote {
            if q + 2 < n && bytes[q + 1] == b'\\' {
                let mut i = q + 3;
                while i < n && bytes[i] != b'\'' && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < n && bytes[i] == b'\'' {
                    return Some(i + 1);
                }
            } else if q + 2 < n && bytes[q + 1] != b'\'' && bytes[q + 1] != b'\n' {
                // 单 UTF-8 字符后紧跟闭合单引号才是字符字面量，否则是生命周期
                if let Some(ch) = std::str::from_utf8(&bytes[q + 1..])
                    .ok()
                    .and_then(|s| s.chars().next())
                {
                    let end_q = q + 1 + ch.len_utf8();
                    if end_q < n && bytes[end_q] == b'\'' {
                        return Some(end_q + 1);
                    }
                }
            }
        }
        None
    }

    /// 词法级清除注释/字符串并将 `#[cfg(test)]` 修饰的单个语法项（字段、常量、`mod`、`fn`）精准剔除，
    /// 正确处理尖括号泛型 `<...>`、原始字符串、字符字面量 `'{'` 及嵌套块注释。
    fn strip_non_code_and_cfg_test(source: &str) -> String {
        let bytes = source.as_bytes();
        let n = bytes.len();
        let mut out = String::with_capacity(n);
        let mut i = 0usize;
        while i < n {
            if let Some(next) = skip_rust_non_code(bytes, i) {
                out.push(' ');
                i = next;
                continue;
            }
            if source[i..].starts_with("#[cfg(test)]") {
                i += "#[cfg(test)]".len();
                // 跳过后续连续属性、注释与空白
                loop {
                    while i < n {
                        if bytes[i].is_ascii_whitespace() {
                            i += 1;
                        } else if let Some(next) = skip_rust_non_code(bytes, i) {
                            i = next;
                        } else {
                            break;
                        }
                    }
                    if i < n && source[i..].starts_with("#[") {
                        let mut bd = 1usize;
                        i += 2;
                        while i < n && bd > 0 {
                            if let Some(next) = skip_rust_non_code(bytes, i) {
                                i = next;
                                continue;
                            }
                            match bytes[i] {
                                b'[' => bd += 1,
                                b']' => bd -= 1,
                                _ => {}
                            }
                            i += 1;
                        }
                        continue;
                    }
                    break;
                }
                // 找到该 #[cfg(test)] 修饰项的终止点（块 `{ ... }`、分号 `;` 或结构体字段逗号 `,`）
                let mut paren_depth: i32 = 0;
                let mut bracket_depth: i32 = 0;
                let mut angle_depth: i32 = 0;
                while i < n {
                    if let Some(next) = skip_rust_non_code(bytes, i) {
                        i = next;
                        continue;
                    }
                    // 跳过 `->` / `=>` 中的 `>`，避免误减尖括号深度
                    if i + 1 < n && matches!(bytes[i], b'-' | b'=') && bytes[i + 1] == b'>' {
                        i += 2;
                        continue;
                    }
                    match bytes[i] {
                        b'(' => paren_depth += 1,
                        b')' => paren_depth = (paren_depth - 1).max(0),
                        b'[' => bracket_depth += 1,
                        b']' => bracket_depth = (bracket_depth - 1).max(0),
                        b'<' => angle_depth += 1,
                        b'>' => angle_depth = (angle_depth - 1).max(0),
                        b'{' if paren_depth == 0 && bracket_depth == 0 && angle_depth == 0 => {
                            let mut brace_depth = 1i32;
                            i += 1;
                            while i < n && brace_depth > 0 {
                                if let Some(next) = skip_rust_non_code(bytes, i) {
                                    i = next;
                                    continue;
                                }
                                match bytes[i] {
                                    b'{' => brace_depth += 1,
                                    b'}' => brace_depth -= 1,
                                    _ => {}
                                }
                                i += 1;
                            }
                            break;
                        }
                        b';' | b','
                            if paren_depth == 0 && bracket_depth == 0 && angle_depth == 0 =>
                        {
                            i += 1;
                            break;
                        }
                        _ => {}
                    }
                    i += 1;
                }
                out.push(' ');
                continue;
            }
            let ch = source[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    }

    fn has_raw_401_constructor(prod: &str) -> bool {
        let matches_401_arg = |rest: &str| {
            let rest = rest.trim_start();
            if !rest.starts_with('(') {
                return false;
            }
            let inner = rest[1..].trim_start();
            if !inner.starts_with("401") {
                return false;
            }
            let after = &inner[3..];
            after.is_empty()
                || after.starts_with(',')
                || after.starts_with('u')
                || after.starts_with('_')
                || after.as_bytes()[0].is_ascii_whitespace()
        };
        for needle in [
            "ApiError::new",
            "McpError::new",
            "SkillError::new",
            "ExtensionError::new",
        ] {
            if prod
                .match_indices(needle)
                .any(|(idx, _)| matches_401_arg(&prod[idx + needle.len()..]))
            {
                return true;
            }
        }
        // 覆盖 error(401, ...)、super::error(401, ...)、self::error(401, ...)、crate::xxx::error(401, ...)
        for (idx, _) in prod.match_indices("error") {
            let prev = prod[..idx].chars().next_back();
            // 排除标识符后缀（如 `my_error(`）与方法调用（如 `.error(`），但保留 `::error(` 与独立 `error(`
            if prev.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
                continue;
            }
            let prefix = prod[..idx].trim_end();
            if prefix.ends_with("fn")
                && prefix[..prefix.len() - 2]
                    .chars()
                    .next_back()
                    .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
            {
                continue;
            }
            if matches_401_arg(&prod[idx + "error".len()..]) {
                return true;
            }
        }
        false
    }

    #[test]
    fn static_scanner_handles_comments_strings_generics_and_qualified_paths() {
        let sample = r###"
            // #[cfg(test)] 注释里的标记不得截断后续生产代码
            const NOTE: &str = "#[cfg(test)]";
            #[cfg(test)]
            fn generic_test<A, B>(x: A, y: B) -> Result<(), ()> {
                let _c = '{';
                let _s = r#"}"#;
                // { 注释里的左花括号不得错位
                let _ = ApiError::new(401, "test only");
                Ok(())
            }
            pub fn prod_ok() {
                let _ = ApiError::new(503, "ok");
            }
        "###;
        let stripped = strip_non_code_and_cfg_test(sample);
        assert!(stripped.contains("prod_ok"));
        assert!(!has_raw_401_constructor(&stripped));
        assert!(has_raw_401_constructor("self::error(401, \"x\")"));
        assert!(has_raw_401_constructor(
            "crate::antigravity::error(401u16, \"x\")"
        ));
        assert!(has_raw_401_constructor("McpError::new(401, \"x\")"));
        assert!(has_raw_401_constructor("SkillError::new(401, \"x\")"));
        assert!(has_raw_401_constructor("ExtensionError::new(401, \"x\")"));
        assert!(!has_raw_401_constructor("logger.error(401, \"x\")"));
    }

    #[test]
    fn static_policy_forbids_401_construction_outside_auth_whitelist() {
        let src_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let allowed_device_auth = [
            "api_error.rs",
            "auth_runtime.rs",
            "controller_dispatch.rs",
            "desktop.rs",
            "http_api.rs",
            "lib.rs",
            "local_proof.rs",
        ];
        fn visit(
            root: &std::path::Path,
            dir: &std::path::Path,
            allowed_device_auth: &[&str],
            violations: &mut Vec<String>,
        ) {
            for entry in std::fs::read_dir(dir).expect("读取 crates/elves-harness/src 失败") {
                let path = entry.expect("目录项读取失败").path();
                if path.is_dir() {
                    visit(root, &path, allowed_device_auth, violations);
                    continue;
                }
                if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                    continue;
                }
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                if rel == "api_error.rs" || rel.ends_with("/tests.rs") || rel == "tests.rs" {
                    continue;
                }
                let content = std::fs::read_to_string(&path).expect("读取源码失败");
                let prod_slice = strip_non_code_and_cfg_test(&content);
                // 1) 禁止生产代码使用 ApiError::new(401) / McpError::new(401) / SkillError::new(401) / *::error(401)
                if has_raw_401_constructor(&prod_slice) {
                    violations.push(format!(
                        "{rel}: 禁止调用裸 401 构造器，请按错误域改用 ApiError::device_unauthorized 或 ApiError::backend_auth_required"
                    ));
                }
                // 2) 仅白名单鉴权文件允许调用 ApiError::device_unauthorized
                if prod_slice.contains("ApiError::device_unauthorized")
                    && !allowed_device_auth.contains(&rel.as_str())
                {
                    violations.push(format!(
                        "{rel}: 非鉴权白名单模块禁止调用 ApiError::device_unauthorized（下游 CLI 未登录请用 ApiError::backend_auth_required）"
                    ));
                }
            }
        }
        let mut violations = Vec::new();
        visit(&src_root, &src_root, &allowed_device_auth, &mut violations);
        assert!(
            violations.is_empty(),
            "发现违反 ApiError 401 错误域隔离策略的代码：\n{}",
            violations.join("\n")
        );
    }
}
