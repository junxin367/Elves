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

/// 仅允许用户主动触发的可见应用、浏览器、目录或交互终端入口调用可见命令构造器。
const VISIBLE_COMMAND_ALLOWLIST: &[&str] = &[
    PROCESS_TOOL_FILE,
    "crates/elves-harness/src/open_in/windows.rs",
    "crates/elves-harness/src/open_in/windows/start.rs",
    "crates/elves-harness/src/desktop_remote_access.rs",
    "crates/elves-harness/src/workspace.rs",
];

/// 仅允许经 ConPTY（无窗口伪终端）验证过的后台 TUI 模块调用 `portable_pty::CommandBuilder::new`。
const CONPTY_COMMAND_BUILDER_ALLOWLIST: &[&str] = &[
    "crates/elves-harness/src/antigravity/quota_tui.rs",
];

/// 仅允许经审计的桌面可见打开/链接入口直接调用 Win32 ShellExecute / CreateProcess。
const WIN32_SHELL_EXEC_ALLOWLIST: &[&str] = &[
    WINDOWS_INTEGRATION_FILE,
    "crates/elves-harness/src/open_in/windows/start.rs",
    "apps/elves/src-tauri/src/desktop.rs",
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
            } else if i + 1 < len
                && matches!(bytes[i], b'b' | b'c')
                && bytes[i + 1] == b'r'
            {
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
                            while matched < hashes && i + 1 + matched < len && bytes[i + 1 + matched] == b'#' {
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
    assert!(!rust_files.is_empty(), "应扫描到 workspace 内的 Rust 源码文件");

    let mut violations = Vec::new();
    for path in rust_files {
        let rel = rel_posix(&root, &path);
        let source = fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
        violations.extend(check_rust_source(&rel, &source));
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
            let source = fs::read_to_string(&path)
                .unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
            if source.contains("node:child_process") || source.contains("\"child_process\"") || source.contains("'child_process'") {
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
        let source = fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("无法读取 {rel}: {error}"));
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
