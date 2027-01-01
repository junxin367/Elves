//! 全仓命令调用统一性静态策略门禁。
//!
//! 用户要求把命令行/子进程调用统一封装为工具，避免其他地方单独调用绕过无窗口启动规范。
//! 本测试与根目录 `clippy.toml` 共同构成双层防线：
//! 1. Rust 代码（含测试）禁止在 `crates/elves-core/src/process.rs` 之外裸用 `Command::new`、
//!    `.creation_flags(...)`、`CommandExt` 或在 `windows_integration.rs` 之外硬编码 `0x08000000`；
//! 2. 显式可见交互入口、ConPTY 伪终端、Win32 ShellExecute/CreateProcess 仅允许出现在经审计白名单；
//! 3. `scripts/` 下的 Node 脚本必须复用 `scripts/hidden-process.mjs`，PowerShell `Start-Process`
//!    必须显式指定 `-WindowStyle Hidden`。

use std::fs;
use std::path::{Path, PathBuf};

const PROCESS_TOOL_FILE: &str = "crates/elves-core/src/process.rs";
const WINDOWS_INTEGRATION_FILE: &str = "crates/elves-core/src/windows_integration.rs";

/// 仅允许统一桌面可见唤醒引擎与核心命令封装调用可见交互命令构造器，禁止各业务入口分散绕过前台激活逻辑。
const VISIBLE_COMMAND_ALLOWLIST: &[&str] = &[
    PROCESS_TOOL_FILE,
    "crates/elves-core/src/desktop_launch/start.rs",
];

/// 仅允许经 ConPTY（无窗口伪终端）验证过的后台 TUI 模块调用 `portable_pty::CommandBuilder::new`。
const CONPTY_COMMAND_BUILDER_ALLOWLIST: &[&str] =
    &["crates/elves-harness/src/antigravity/quota_tui.rs"];

/// 仅允许统一桌面可见唤醒引擎与核心受控进程封装文件直接调用 Win32 ShellExecute / CreateProcess。
/// `PROCESS_TOOL_FILE` 同时受反向静态审计断言约束：出现 `CreateProcessW` 时必须具备
/// `CREATE_NO_WINDOW` 与 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`，且不得对外暴露裸 `creation_flags: u32`。
const WIN32_SHELL_EXEC_ALLOWLIST: &[&str] = &[
    PROCESS_TOOL_FILE,
    "crates/elves-core/src/desktop_launch/start.rs",
];

const NODE_HIDDEN_PROCESS_HELPER: &str = "scripts/hidden-process.mjs";

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crates/elves-core should sit two levels under repo root")
        .to_path_buf()
}

fn collect_files(dir: &Path, extension: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if matches!(
            name.as_ref(),
            "target" | "node_modules" | "dist" | ".git" | "__pycache__"
        ) {
            continue;
        }
        if path.is_dir() {
            collect_files(&path, extension, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some(extension) {
            out.push(path);
        }
    }
}

fn rel_posix(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// 剥离 Rust 注释、字符串字面量与字符字面量，保留换行以便输出准确行号。
fn strip_rust_comments_and_strings(source: &str) -> String {
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        // 行注释 // ...
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // 可嵌套块注释 /* ... */
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            i += 2;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            out.push(' ');
            continue;
        }

        // 原始字符串 r"..." / r#"..."# / br#"..."# / cr#"..."#
        let prev_is_ident = i > 0 && is_ident_byte(bytes[i - 1]);
        if !prev_is_ident {
            let raw_start = if bytes[i] == b'r' {
                Some(i + 1)
            } else if i + 1 < len && matches!(bytes[i], b'b' | b'c') && bytes[i + 1] == b'r' {
                Some(i + 2)
            } else {
                None
            };
            if let Some(mut j) = raw_start {
                let mut hashes = 0usize;
                while j < len && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < len && bytes[j] == b'"' {
                    i = j + 1;
                    out.push(' ');
                    while i < len {
                        if bytes[i] == b'"' {
                            let mut matched = 0usize;
                            while matched < hashes
                                && i + 1 + matched < len
                                && bytes[i + 1 + matched] == b'#'
                            {
                                matched += 1;
                            }
                            if matched == hashes {
                                i += 1 + hashes;
                                break;
                            }
                        }
                        if bytes[i] == b'\n' {
                            out.push('\n');
                        }
                        i += 1;
                    }
                    continue;
                }
            }
        }

        // 普通/字节/C 字符串 "..." / b"..." / c"..."
        let normal_str_start = if bytes[i] == b'"' {
            Some(i + 1)
        } else if !prev_is_ident
            && i + 1 < len
            && matches!(bytes[i], b'b' | b'c')
            && bytes[i + 1] == b'"'
        {
            Some(i + 2)
        } else {
            None
        };
        if let Some(start) = normal_str_start {
            i = start;
            out.push(' ');
            while i < len {
                if bytes[i] == b'\\' {
                    if i + 1 < len {
                        if bytes[i + 1] == b'\n' {
                            out.push('\n');
                        }
                        i += 2;
                        continue;
                    }
                } else if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            continue;
        }

        // 字符字面量 'x' / '\n' / '"' / b'"'（避免误吞生命周期 'a / 'static）
        let char_quote_pos = if bytes[i] == b'\'' {
            Some(i)
        } else if !prev_is_ident && i + 1 < len && bytes[i] == b'b' && bytes[i + 1] == b'\'' {
            Some(i + 1)
        } else {
            None
        };
        if let Some(quote) = char_quote_pos {
            if quote + 1 < len && bytes[quote + 1] == b'\\' {
                let mut j = quote + 2;
                while j < len && bytes[j] != b'\'' && bytes[j] != b'\n' {
                    if bytes[j] == b'\\' && j + 1 < len {
                        j += 2;
                    } else {
                        j += 1;
                    }
                }
                if j < len && bytes[j] == b'\'' {
                    out.push(' ');
                    i = j + 1;
                    continue;
                }
            } else if quote + 1 < len && bytes[quote + 1] != b'\n' {
                let rest = &source[quote + 1..];
                if let Some(ch) = rest.chars().next() {
                    let next_idx = quote + 1 + ch.len_utf8();
                    if next_idx < len && bytes[next_idx] == b'\'' {
                        out.push(' ');
                        i = next_idx + 1;
                        continue;
                    }
                }
            }
        }

        let ch = source[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// 折叠 `::` 和 `.` 周围空白，防止通过格式化换行/空格绕过关键字扫描。
fn normalize_line_tokens(line: &str) -> String {
    let mut normalized = String::with_capacity(line.len());
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            let prev = normalized.chars().last();
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            let next = chars.get(j).copied();
            let omit = matches!(prev, Some(':' | '.')) || matches!(next, Some(':' | '(' | '.'));
            if !omit {
                normalized.push(' ');
            }
            i = j;
        } else {
            normalized.push(ch);
            i += 1;
        }
    }
    normalized
}

fn contains_identifier_token(haystack: &str, token: &str) -> bool {
    let bytes = haystack.as_bytes();
    let tlen = token.len();
    let mut offset = 0;
    while let Some(pos) = haystack[offset..].find(token) {
        let start = offset + pos;
        let end = start + tlen;
        let left_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        offset = start + 1;
    }
    false
}

fn check_rust_source(rel: &str, source: &str) -> Vec<String> {
    let stripped = strip_rust_comments_and_strings(source);
    let mut violations = Vec::new();
    let mut previous_line = String::new();

    for (idx, raw_line) in stripped.lines().enumerate() {
        let line_no = idx + 1;
        let norm = normalize_line_tokens(raw_line);
        // 同时拼接相邻两行，拦截跨行拆写的 `Command::\nnew(...)` 或 `.\ncreation_flags(...)`。
        let joined = if previous_line.is_empty() {
            norm.clone()
        } else {
            normalize_line_tokens(&format!("{previous_line} {norm}"))
        };

        if rel != PROCESS_TOOL_FILE {
            if contains_identifier_token(&joined, "Command::new") {
                violations.push(format!(
                    "{rel}:{line_no}: 禁止直接调用 Command::new，请改用 elves_core::process::hidden_command / hidden_tokio_command"
                ));
            }
            if joined.contains(".creation_flags(") {
                violations.push(format!(
                    "{rel}:{line_no}: 禁止在业务/测试代码中直接调用 .creation_flags(...)，请使用 elves_core::process 统一封装"
                ));
            }
            if joined.contains("os::windows::process::CommandExt") {
                violations.push(format!(
                    "{rel}:{line_no}: 禁止在统一命令工具外引入 CommandExt"
                ));
            }
        }

        if rel != WINDOWS_INTEGRATION_FILE {
            let lower = norm.to_ascii_lowercase();
            if lower.contains("0x08000000") || lower.contains("0x0800_0000") {
                violations.push(format!(
                    "{rel}:{line_no}: 禁止硬编码 CREATE_NO_WINDOW (0x08000000)，请使用 elves_core::process 统一封装"
                ));
            }
        }

        if !VISIBLE_COMMAND_ALLOWLIST.contains(&rel)
            && (contains_identifier_token(&norm, "visible_interactive_command")
                || contains_identifier_token(&norm, "configure_visible_console"))
        {
            violations.push(format!(
                "{rel}:{line_no}: 未经白名单审计的文件禁止调用可见交互命令入口"
            ));
        }

        if !CONPTY_COMMAND_BUILDER_ALLOWLIST.contains(&rel)
            && contains_identifier_token(&joined, "CommandBuilder::new")
        {
            violations.push(format!(
                "{rel}:{line_no}: 未经白名单审计的文件禁止直接调用 portable_pty::CommandBuilder::new"
            ));
        }

        if !WIN32_SHELL_EXEC_ALLOWLIST.contains(&rel) {
            for api in [
                "ShellExecuteW",
                "ShellExecuteExW",
                "CreateProcessW",
                "CreateProcessA",
            ] {
                if contains_identifier_token(&norm, api) {
                    violations.push(format!(
                        "{rel}:{line_no}: 未经白名单审计的文件禁止直接调用 Win32 {api}"
                    ));
                }
            }
        }

        previous_line = norm;
    }

    violations
}

/// 剥离 `#[cfg(test)]` 修饰的独立项（如 `#[cfg(test)] mod tests { ... }`），
/// 防止测试模块内出现的安全常量遮盖生产代码漏配。
fn strip_cfg_test_items(stripped: &str) -> String {
    let bytes = stripped.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0;

    while i < len {
        if bytes[i] == b'#' && i + 1 < len && bytes[i + 1] == b'[' {
            let attr_start = i;
            let mut j = i + 2;
            let mut depth = 1usize;
            while j < len && depth > 0 {
                match bytes[j] {
                    b'[' => depth += 1,
                    b']' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            let attr_body: String = stripped[attr_start + 2..j.saturating_sub(1)]
                .chars()
                .filter(|ch| !ch.is_whitespace())
                .collect();
            let is_test_only_cfg = attr_body == "cfg(test)"
                || (attr_body.starts_with("cfg(all(")
                    && contains_identifier_token(&attr_body, "test"));
            if is_test_only_cfg {
                // 跳过后续伴随属性（如 #[allow(...)]）与被修饰的整个声明体/块。
                let mut k = j;
                loop {
                    while k < len && bytes[k].is_ascii_whitespace() {
                        if bytes[k] == b'\n' {
                            out.push('\n');
                        }
                        k += 1;
                    }
                    if k + 1 < len && bytes[k] == b'#' && bytes[k + 1] == b'[' {
                        k += 2;
                        let mut d = 1usize;
                        while k < len && d > 0 {
                            match bytes[k] {
                                b'[' => d += 1,
                                b']' => d -= 1,
                                b'\n' => out.push('\n'),
                                _ => {}
                            }
                            k += 1;
                        }
                    } else {
                        break;
                    }
                }
                while k < len {
                    match bytes[k] {
                        b';' => {
                            k += 1;
                            break;
                        }
                        b'{' => {
                            k += 1;
                            let mut brace = 1usize;
                            while k < len && brace > 0 {
                                match bytes[k] {
                                    b'{' => brace += 1,
                                    b'}' => brace -= 1,
                                    b'\n' => out.push('\n'),
                                    _ => {}
                                }
                                k += 1;
                            }
                            break;
                        }
                        b'\n' => {
                            out.push('\n');
                            k += 1;
                        }
                        _ => k += 1,
                    }
                }
                i = k;
                continue;
            }
        }
        let ch = stripped[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn split_top_level_params(params: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut paren = 0usize;
    let mut bracket = 0usize;
    let mut angle = 0usize;
    let mut start = 0usize;
    for (idx, ch) in params.char_indices() {
        match ch {
            '(' => paren += 1,
            ')' => paren = paren.saturating_sub(1),
            '[' => bracket += 1,
            ']' => bracket = bracket.saturating_sub(1),
            '<' => angle += 1,
            '>' => angle = angle.saturating_sub(1),
            ',' if paren == 0 && bracket == 0 && angle == 0 => {
                parts.push(params[start..idx].trim());
                start = idx + 1;
            }
            _ => {}
        }
    }
    let tail = params[start..].trim();
    if !tail.is_empty() {
        parts.push(tail);
    }
    parts
}

fn scan_pub_fn_and_struct_decls(prod: &str) -> Vec<(usize, &'static str, String, String)> {
    let bytes = prod.as_bytes();
    let len = bytes.len();
    let mut results = Vec::new();
    let mut i = 0usize;
    let mut line_no = 1usize;

    let advance = |idx: &mut usize, line: &mut usize| {
        if bytes[*idx] == b'\n' {
            *line += 1;
        }
        *idx += 1;
    };

    while i < len {
        let left_ok = i == 0 || !is_ident_byte(bytes[i - 1]);
        if left_ok && prod[i..].starts_with("pub") && (i + 3 == len || !is_ident_byte(bytes[i + 3]))
        {
            let sig_line = line_no;
            let mut j = i + 3;
            let mut j_line = line_no;
            let skip_ws = |idx: &mut usize, line: &mut usize| {
                while *idx < len && bytes[*idx].is_ascii_whitespace() {
                    if bytes[*idx] == b'\n' {
                        *line += 1;
                    }
                    *idx += 1;
                }
            };
            skip_ws(&mut j, &mut j_line);
            // 可选可见性限定 `pub(crate)` / `pub(super)` / `pub(in ...)`
            if j < len && bytes[j] == b'(' {
                let mut d = 1usize;
                j += 1;
                while j < len && d > 0 {
                    match bytes[j] {
                        b'(' => d += 1,
                        b')' => d -= 1,
                        b'\n' => j_line += 1,
                        _ => {}
                    }
                    j += 1;
                }
                skip_ws(&mut j, &mut j_line);
            }
            // 可选修饰符：`const` / `async` / `unsafe` / `extern`
            loop {
                let matched = ["const", "async", "unsafe", "extern"].iter().find(|kw| {
                    prod[j..].starts_with(**kw)
                        && (j + kw.len() == len || !is_ident_byte(bytes[j + kw.len()]))
                });
                let Some(kw) = matched else {
                    break;
                };
                j += kw.len();
                skip_ws(&mut j, &mut j_line);
            }
            if prod[j..].starts_with("fn") && (j + 2 == len || !is_ident_byte(bytes[j + 2])) {
                j += 2;
                skip_ws(&mut j, &mut j_line);
                let name_start = j;
                while j < len && is_ident_byte(bytes[j]) {
                    j += 1;
                }
                let fn_name = prod[name_start..j].to_string();
                skip_ws(&mut j, &mut j_line);
                // 跳过泛型 `<...>`（忽略函数类型中的 `->`）
                if j < len && bytes[j] == b'<' {
                    let mut angle = 1usize;
                    j += 1;
                    while j < len && angle > 0 {
                        match bytes[j] {
                            b'<' => angle += 1,
                            b'>' if j == 0 || bytes[j - 1] != b'-' => angle -= 1,
                            b'\n' => j_line += 1,
                            _ => {}
                        }
                        j += 1;
                    }
                    skip_ws(&mut j, &mut j_line);
                }
                if !fn_name.is_empty() && j < len && bytes[j] == b'(' {
                    let params_start = j + 1;
                    let mut depth = 1usize;
                    j += 1;
                    while j < len && depth > 0 {
                        match bytes[j] {
                            b'(' => depth += 1,
                            b')' => depth -= 1,
                            b'\n' => j_line += 1,
                            _ => {}
                        }
                        j += 1;
                    }
                    if depth == 0 {
                        let params_end = j - 1;
                        results.push((
                            sig_line,
                            "pub fn",
                            fn_name,
                            prod[params_start..params_end].to_string(),
                        ));
                        i = j;
                        line_no = j_line;
                        continue;
                    }
                }
            } else if prod[j..].starts_with("struct")
                && (j + 6 == len || !is_ident_byte(bytes[j + 6]))
            {
                j += 6;
                skip_ws(&mut j, &mut j_line);
                let name_start = j;
                while j < len && is_ident_byte(bytes[j]) {
                    j += 1;
                }
                let struct_name = prod[name_start..j].to_string();
                while j < len && bytes[j] != b'{' && bytes[j] != b';' {
                    if bytes[j] == b'\n' {
                        j_line += 1;
                    }
                    j += 1;
                }
                if !struct_name.is_empty() && j < len && bytes[j] == b'{' {
                    let body_start = j + 1;
                    let mut depth = 1usize;
                    j += 1;
                    while j < len && depth > 0 {
                        match bytes[j] {
                            b'{' => depth += 1,
                            b'}' => depth -= 1,
                            b'\n' => j_line += 1,
                            _ => {}
                        }
                        j += 1;
                    }
                    if depth == 0 {
                        results.push((
                            sig_line,
                            "pub struct",
                            struct_name,
                            prod[body_start..j - 1].to_string(),
                        ));
                        i = j;
                        line_no = j_line;
                        continue;
                    }
                }
            }
        }
        advance(&mut i, &mut line_no);
    }

    results
}

/// 剥离所有 `use ...;` 导入语句，避免仅保留顶部未使用 `use ...::PROC_THREAD_ATTRIBUTE_HANDLE_LIST;`
/// 却删除函数体调用时造成反向静态审计假绿放行。
fn strip_use_statements(prod: &str) -> String {
    let bytes = prod.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;

    while i < len {
        let left_ok = i == 0 || !is_ident_byte(bytes[i - 1]);
        if left_ok
            && prod[i..].starts_with("use")
            && (i + 3 < len && bytes[i + 3].is_ascii_whitespace())
        {
            let mut j = i + 3;
            let mut brace = 0usize;
            while j < len {
                match bytes[j] {
                    b'{' => brace += 1,
                    b'}' => brace = brace.saturating_sub(1),
                    b';' if brace == 0 => {
                        j += 1;
                        break;
                    }
                    b'\n' => out.push('\n'),
                    _ => {}
                }
                j += 1;
            }
            out.push(' ');
            i = j;
            continue;
        }
        let ch = prod[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

/// 提取无注释/无字符串源码中指定函数名 `{ ... }` 的函数体，用于审计受控构造器不变量。
fn extract_fn_body<'a>(prod: &'a str, fn_name: &str) -> Option<&'a str> {
    let bytes = prod.as_bytes();
    let len = bytes.len();
    let mut offset = 0usize;
    while let Some(pos) = prod[offset..].find(fn_name) {
        let start = offset + pos;
        let end = start + fn_name.len();
        let left_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let right_ok = end == len || !is_ident_byte(bytes[end]);
        if left_ok && right_ok {
            let prefix = prod[..start].trim_end();
            if prefix.ends_with("fn")
                && (prefix.len() == 2
                    || !is_ident_byte(prefix.as_bytes()[prefix.len().saturating_sub(3)]))
            {
                let mut i = end;
                while i < len && bytes[i] != b'{' {
                    i += 1;
                }
                if i < len && bytes[i] == b'{' {
                    let body_start = i + 1;
                    let mut depth = 1usize;
                    i += 1;
                    while i < len && depth > 0 {
                        match bytes[i] {
                            b'{' => depth += 1,
                            b'}' => depth -= 1,
                            _ => {}
                        }
                        i += 1;
                    }
                    if depth == 0 {
                        return Some(&prod[body_start..i - 1]);
                    }
                }
            }
        }
        offset = start + 1;
    }
    None
}

/// 对核心进程封装文件 `crates/elves-core/src/process.rs` 的反向静态审计（AGY-018）：
/// 1. 禁止调用除受控 `CreateProcessW` 外的 `ShellExecuteW` / `ShellExecuteExW` / `CreateProcessA`；
/// 2. 剥离 `#[cfg(test)]` / `#[cfg(all(..., test))]` 与 `use ...;` 导入后，生产代码出现 `CreateProcessW`
///    时必须同时在非导入代码体中包含 `CREATE_NO_WINDOW`、`PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 与
///    `EXTENDED_STARTUPINFO_PRESENT`，守住无窗口与句柄白名单双约束；
/// 3. 禁止定义任何接收外部裸 `creation_flags: u32`（或 `dw_creation_flags` / `PROCESS_CREATION_FLAGS`）
///    参数的 `pub` 函数或携带同类 `pub` 字段的 `pub struct`，杜绝业务层绕过无窗口封装。
fn check_process_tool_create_process_invariants(rel: &str, source: &str) -> Vec<String> {
    let stripped = strip_rust_comments_and_strings(source);
    let prod = strip_cfg_test_items(&stripped);
    let prod_body = strip_use_statements(&prod);
    let mut violations = Vec::new();

    for forbidden_api in ["ShellExecuteW", "ShellExecuteExW", "CreateProcessA"] {
        if contains_identifier_token(&prod_body, forbidden_api) {
            violations.push(format!(
                "{rel}: 核心进程封装文件禁止直接调用 Win32 {forbidden_api}，仅允许经受控 CreateProcessW 启动"
            ));
        }
    }

    if contains_identifier_token(&prod_body, "CreateProcessW") {
        if !contains_identifier_token(&prod_body, "CREATE_NO_WINDOW") {
            violations.push(format!(
                "{rel}: 生产代码体使用 CreateProcessW 时必须显式硬编码 CREATE_NO_WINDOW（不可仅出现在 use 导入）"
            ));
        }
        if !contains_identifier_token(&prod_body, "PROC_THREAD_ATTRIBUTE_HANDLE_LIST") {
            violations.push(format!(
                "{rel}: 生产代码体使用 CreateProcessW 时必须启用 PROC_THREAD_ATTRIBUTE_HANDLE_LIST 句柄白名单（不可仅出现在 use 导入）"
            ));
        }
        if !contains_identifier_token(&prod_body, "EXTENDED_STARTUPINFO_PRESENT") {
            violations.push(format!(
                "{rel}: 生产代码体使用 CreateProcessW 时必须携带 EXTENDED_STARTUPINFO_PRESENT 使 HANDLE_LIST 生效"
            ));
        }
    }

    if !contains_identifier_token(&prod_body, "resolve_wsl_executable") {
        violations.push(format!(
            "{rel}: 核心进程封装文件必须提供 resolve_wsl_executable 去垫片解析入口"
        ));
    }
    if !contains_identifier_token(&prod_body, "hidden_tokio_wsl_supervised_command") {
        violations.push(format!(
            "{rel}: 核心进程封装文件必须提供 hidden_tokio_wsl_supervised_command 受管无窗口 WSL 构造器"
        ));
    }
    if let Some(body) = extract_fn_body(&prod_body, "hidden_tokio_wsl_supervised_command") {
        if !contains_identifier_token(body, "hidden_tokio_command") {
            violations.push(format!(
                "{rel}: hidden_tokio_wsl_supervised_command 必须经 hidden_tokio_command 保留 CREATE_NO_WINDOW"
            ));
        }
        if !contains_identifier_token(body, "resolve_wsl_executable") {
            violations.push(format!(
                "{rel}: hidden_tokio_wsl_supervised_command 必须经 resolve_wsl_executable 去垫片寻址"
            ));
        }
        let compact: String = body.chars().filter(|ch| !ch.is_whitespace()).collect();
        if !compact.contains(".kill_on_drop(false)") {
            violations.push(format!(
                "{rel}: hidden_tokio_wsl_supervised_command 必须显式设置 .kill_on_drop(false)"
            ));
        }
        if contains_identifier_token(body, "ProcessJob") {
            violations.push(format!(
                "{rel}: hidden_tokio_wsl_supervised_command 禁止绑定即时强杀 ProcessJob"
            ));
        }
    }

    for (line_no, kind, item_name, decls) in scan_pub_fn_and_struct_decls(&prod) {
        for decl in split_top_level_params(&decls) {
            if kind == "pub struct" {
                let is_pub_field = decl.starts_with("pub")
                    && decl
                        .as_bytes()
                        .get(3)
                        .is_some_and(|b| b.is_ascii_whitespace() || *b == b'(');
                if !is_pub_field {
                    continue;
                }
            }
            let Some((raw_pat, raw_ty)) = decl.split_once(':') else {
                continue;
            };
            let pat = raw_pat.trim();
            let ty_compact: String = raw_ty.chars().filter(|ch| !ch.is_whitespace()).collect();
            let bad_name = contains_identifier_token(pat, "creation_flags")
                || contains_identifier_token(pat, "dw_creation_flags")
                || contains_identifier_token(pat, "dwCreationFlags");
            let bad_type = contains_identifier_token(&ty_compact, "PROCESS_CREATION_FLAGS")
                || (contains_identifier_token(pat, "flags")
                    && (ty_compact == "u32" || ty_compact == "Option<u32>"));
            if bad_name || bad_type {
                violations.push(format!(
                    "{rel}:{line_no}: {kind} {item_name} 禁止暴露外部裸创建标志（{decl}），防止绕过无窗口与句柄白名单约束"
                ));
            }
        }
    }

    violations
}

fn check_powershell_start_process(rel: &str, source: &str) -> Vec<String> {
    let mut violations = Vec::new();
    let lines: Vec<&str> = source.lines().collect();
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if trimmed.starts_with('#') {
            i += 1;
            continue;
        }
        // 剥离简单行尾注释（跳过引号内的 #）
        let code_part = strip_ps_line_comment(lines[i]);
        if code_part.to_ascii_lowercase().contains("start-process") {
            let start_line = i + 1;
            let mut statement = code_part.clone();
            let mut cur = code_part;
            while cur.trim_end().ends_with('`') && i + 1 < lines.len() {
                i += 1;
                cur = strip_ps_line_comment(lines[i]);
                statement.push(' ');
                statement.push_str(&cur);
            }
            let lower = statement.to_ascii_lowercase();
            let compact: String = lower.split_whitespace().collect::<Vec<_>>().join(" ");
            if !compact.contains("-windowstyle hidden") {
                violations.push(format!(
                    "{rel}:{start_line}: PowerShell Start-Process 必须显式指定 -WindowStyle Hidden"
                ));
            }
        }
        i += 1;
    }
    violations
}

fn strip_ps_line_comment(line: &str) -> String {
    let mut in_single = false;
    let mut in_double = false;
    let mut out = String::with_capacity(line.len());
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '`' && in_double && i + 1 < chars.len() {
            out.push(ch);
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
        } else if ch == '"' && !in_single {
            in_double = !in_double;
        } else if ch == '#' && !in_single && !in_double {
            break;
        }
        out.push(ch);
        i += 1;
    }
    out
}

#[test]
fn workspace_rust_code_uses_unified_command_utility_without_bypass() {
    let root = repo_root();
    let mut rust_files = Vec::new();
    for top in ["crates", "apps"] {
        collect_files(&root.join(top), "rs", &mut rust_files);
    }
    rust_files.sort();
    assert!(
        !rust_files.is_empty(),
        "应扫描到 workspace 内的 Rust 源码文件"
    );

    let mut violations = Vec::new();
    for path in rust_files {
        let rel = rel_posix(&root, &path);
        let source =
            fs::read_to_string(&path).unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
        violations.extend(check_rust_source(&rel, &source));
        if rel == PROCESS_TOOL_FILE {
            violations.extend(check_process_tool_create_process_invariants(&rel, &source));
        }
    }

    assert!(
        violations.is_empty(),
        "发现绕过统一命令调用工具的违规项（共 {} 处）：\n{}",
        violations.len(),
        violations.join("\n")
    );
}

#[test]
fn workspace_scripts_use_unified_hidden_process_helpers() {
    let root = repo_root();
    let scripts_dir = root.join("scripts");
    let mut violations = Vec::new();

    for ext in ["mjs", "js"] {
        let mut files = Vec::new();
        collect_files(&scripts_dir, ext, &mut files);
        files.sort();
        for path in files {
            let rel = rel_posix(&root, &path);
            if rel == NODE_HIDDEN_PROCESS_HELPER {
                continue;
            }
            let source =
                fs::read_to_string(&path).unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
            if source.contains("node:child_process")
                || source.contains("\"child_process\"")
                || source.contains("'child_process'")
            {
                violations.push(format!(
                    "{rel}: 禁止直接导入 child_process，请统一复用 scripts/hidden-process.mjs"
                ));
            }
        }
    }

    let mut ps_files = Vec::new();
    collect_files(&scripts_dir, "ps1", &mut ps_files);
    ps_files.sort();
    for path in ps_files {
        let rel = rel_posix(&root, &path);
        let source =
            fs::read_to_string(&path).unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
        violations.extend(check_powershell_start_process(&rel, &source));
    }

    assert!(
        violations.is_empty(),
        "发现脚本层绕过无窗口命令规范的违规项：\n{}",
        violations.join("\n")
    );
}

#[test]
fn command_policy_scanner_detects_bypasses_and_ignores_comments_and_strings() {
    let benign = r##"
        // Command::new("cmd.exe") and .creation_flags(0x08000000) in comment
        /* nested /* Command::new("powershell") */ comment */
        const DOC: &str = "Command::new(\"wsl.exe\").creation_flags(0x08000000)";
        const RAW: &str = r#"visible_interactive_command("cmd")"#;
        const QUOTE: char = '"';
        fn ok<'a>(x: &'a str) -> &'a str { x }
    "##;
    assert!(
        check_rust_source("crates/elves-harness/src/example.rs", benign).is_empty(),
        "注释和字符串字面量不应触发误报"
    );

    let bypass = r#"
        fn bad() {
            let mut c = std::process::Command
                ::new("cmd.exe");
            c.creation_flags(0x08000000);
            let _ = crate::process::visible_interactive_command("powershell.exe");
        }
    "#;
    let found = check_rust_source("crates/elves-harness/src/example.rs", bypass);
    assert!(
        found.iter().any(|item| item.contains("Command::new")),
        "应拦截跨行 Command::new: {found:?}"
    );
    assert!(
        found.iter().any(|item| item.contains("creation_flags")),
        "应拦截 .creation_flags: {found:?}"
    );
    assert!(
        found.iter().any(|item| item.contains("0x08000000")),
        "应拦截硬编码 0x08000000: {found:?}"
    );
    assert!(
        found.iter().any(|item| item.contains("可见交互命令")),
        "应拦截未在白名单中的 visible_interactive_command: {found:?}"
    );

    let ps_bad = "Start-Process -FilePath powershell.exe -ArgumentList @('-Version')";
    assert!(
        !check_powershell_start_process("scripts/bad.ps1", ps_bad).is_empty(),
        "应拦截缺少 -WindowStyle Hidden 的 Start-Process"
    );
    let ps_ok = "Start-Process `\n  -FilePath powershell.exe `\n  -WindowStyle Hidden";
    assert!(
        check_powershell_start_process("scripts/ok.ps1", ps_ok).is_empty(),
        "跨行续行带 -WindowStyle Hidden 的 Start-Process 应通过"
    );
}

#[test]
fn process_tool_create_process_reverse_audit_enforces_hidden_handle_list_invariants() {
    let root = repo_root();
    let process_path = root.join(PROCESS_TOOL_FILE);
    let real_source = fs::read_to_string(&process_path)
        .unwrap_or_else(|error| panic!("无法读取 {PROCESS_TOOL_FILE}: {error}"));
    let real_violations =
        check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, &real_source);
    assert!(
        real_violations.is_empty(),
        "核心进程工具反向审计发现违规：\n{}",
        real_violations.join("\n")
    );

    let ok_src = r#"
        fn spawn_impl() {
            let _ = CREATE_NO_WINDOW;
            let _ = PROC_THREAD_ATTRIBUTE_HANDLE_LIST;
            let _ = EXTENDED_STARTUPINFO_PRESENT;
            let _ = CreateProcessW();
        }
        pub fn resolve_wsl_executable() -> std::path::PathBuf { std::path::PathBuf::new() }
        pub fn hidden_tokio_wsl_supervised_command() -> tokio::process::Command {
            let mut c = hidden_tokio_command(resolve_wsl_executable());
            c.kill_on_drop(false);
            c
        }
        pub fn spawn_hidden_detached(breakaway: bool) -> u32 { let _ = breakaway; 0 }
    "#;
    assert!(
        check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, ok_src).is_empty(),
        "同时满足 CREATE_NO_WINDOW、PROC_THREAD_ATTRIBUTE_HANDLE_LIST 与 EXTENDED_STARTUPINFO_PRESENT 且无裸 creation_flags 的封装应通过"
    );

    let unused_import_bypass = r#"
        use windows::Win32::System::Threading::{
            CREATE_NO_WINDOW, EXTENDED_STARTUPINFO_PRESENT, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        };
        fn spawn_impl() {
            let _ = CREATE_NO_WINDOW;
            let _ = CreateProcessW();
        }
    "#;
    let found =
        check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, unused_import_bypass);
    assert!(
        found
            .iter()
            .any(|item| item.contains("PROC_THREAD_ATTRIBUTE_HANDLE_LIST")),
        "仅保留顶部 use 导入却在函数体移除 PROC_THREAD_ATTRIBUTE_HANDLE_LIST 时必须拦截: {found:?}"
    );
    assert!(
        found
            .iter()
            .any(|item| item.contains("EXTENDED_STARTUPINFO_PRESENT")),
        "仅保留顶部 use 导入却在函数体移除 EXTENDED_STARTUPINFO_PRESENT 时必须拦截: {found:?}"
    );

    let missing_no_window = r#"
        fn spawn_impl() {
            let _ = PROC_THREAD_ATTRIBUTE_HANDLE_LIST;
            let _ = EXTENDED_STARTUPINFO_PRESENT;
            let _ = CreateProcessW();
        }
    "#;
    let found = check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, missing_no_window);
    assert!(
        found.iter().any(|item| item.contains("CREATE_NO_WINDOW")),
        "缺少 CREATE_NO_WINDOW 时必须拦截: {found:?}"
    );

    let missing_handle_list = r#"
        fn spawn_impl() {
            let _ = CREATE_NO_WINDOW;
            let _ = EXTENDED_STARTUPINFO_PRESENT;
            let _ = CreateProcessW();
        }
        #[cfg(all(windows, test))]
        mod tests {
            fn fake() { let _ = PROC_THREAD_ATTRIBUTE_HANDLE_LIST; }
        }
    "#;
    let found =
        check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, missing_handle_list);
    assert!(
        found
            .iter()
            .any(|item| item.contains("PROC_THREAD_ATTRIBUTE_HANDLE_LIST")),
        "仅在 #[cfg(all(windows, test))] 出现 PROC_THREAD_ATTRIBUTE_HANDLE_LIST 不得放行生产代码: {found:?}"
    );

    let raw_flags_pub = r#"
        pub struct BadOpts {
            pub creation_flags: u32,
        }
        pub fn unsafe_spawn(
            program: &str,
            creation_flags: u32,
        ) {
            let _ = (program, creation_flags);
        }
    "#;
    let found = check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, raw_flags_pub);
    assert!(
        found
            .iter()
            .any(|item| item.contains("unsafe_spawn") && item.contains("creation_flags")),
        "接收裸 creation_flags: u32 的 pub fn 必须拦截: {found:?}"
    );
    assert!(
        found
            .iter()
            .any(|item| item.contains("BadOpts") && item.contains("creation_flags")),
        "公开裸 creation_flags: u32 字段的 pub struct 必须拦截: {found:?}"
    );

    let bad_wsl_supervised = r#"
        pub fn resolve_wsl_executable() -> std::path::PathBuf { std::path::PathBuf::new() }
        pub fn hidden_tokio_wsl_supervised_command() -> tokio::process::Command {
            let mut c = hidden_tokio_command(resolve_wsl_executable());
            c.kill_on_drop(true);
            let _ = ProcessJob::attach;
            c
        }
    "#;
    let found = check_process_tool_create_process_invariants(PROCESS_TOOL_FILE, bad_wsl_supervised);
    assert!(
        found
            .iter()
            .any(|item| item.contains("kill_on_drop(false)")),
        "hidden_tokio_wsl_supervised_command 改为 kill_on_drop(true) 时必须拦截: {found:?}"
    );
    assert!(
        found.iter().any(|item| item.contains("ProcessJob")),
        "hidden_tokio_wsl_supervised_command 绑定 ProcessJob 时必须拦截: {found:?}"
    );
}
