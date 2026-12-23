//! 进程内文件切片、结构大纲与轻量文本检视内建命令：`slice`、`outline`、`head`、`tail`、`wc`、`jq`。

use std::path::Path;

use serde_json::Value;

use super::{BuiltinCommand, BuiltinOutcome, resolve_target_path};
use crate::cache::FileReadCache;

const MAX_SLICE_SPAN_LINES: usize = 400;

/// `slice <path>:<start>-<end>` 或 `slice <path> <start> <end>`：
/// 按 1-based 闭区间精确读取源码或蒸馏溢出文件（Spill File），自带 `L0001:` 行号前缀。
pub struct SliceBuiltin;

impl BuiltinCommand for SliceBuiltin {
    fn name(&self) -> &'static str {
        "slice"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        let Some((raw_path, start_line, end_line)) = parse_slice_spec(args) else {
            return BuiltinOutcome::Error {
                exit_code: 2,
                message:
                    "用法：slice <文件路径>:<起始行>-<结束行> 或 slice <文件路径> <起始行> <结束行>"
                        .to_owned(),
            };
        };
        if start_line == 0 || end_line < start_line {
            return BuiltinOutcome::Error {
                exit_code: 2,
                message: format!(
                    "无效行号区间：{start_line}-{end_line}（行号从 1 开始且结束行 >= 起始行）"
                ),
            };
        }
        let path = resolve_target_path(cwd, &raw_path);
        let content = match cache.read_text(&path) {
            Ok(c) => c,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 1,
                    message: format!("无法读取文件 {}：{err}", path.display()),
                };
            }
        };
        let lines: Vec<&str> = content.lines().collect();
        let total = lines.len();
        if start_line > total {
            return BuiltinOutcome::Handled {
                exit_code: 0,
                stdout: format!("[文件共 {total} 行，起始行 {start_line} 超出末尾]\n"),
                stderr: String::new(),
            };
        }
        let clamped_end = end_line
            .min(total)
            .min(start_line.saturating_add(MAX_SLICE_SPAN_LINES - 1));
        let mut out = String::new();
        for (offset, line) in lines[start_line - 1..clamped_end].iter().enumerate() {
            out.push_str(&format!(
                "L{:04}: {}\n",
                start_line + offset,
                line.trim_end_matches('\r')
            ));
        }
        if end_line > clamped_end && clamped_end < total {
            out.push_str(&format!(
                "[单次 slice 最多展示 {MAX_SLICE_SPAN_LINES} 行，当前展示至 L{clamped_end:04} / 共 {total} 行]\n"
            ));
        }
        BuiltinOutcome::Handled {
            exit_code: 0,
            stdout: out,
            stderr: String::new(),
        }
    }
}

/// 解析 `<path>:<start>-<end>`，完美兼容 Windows 盘符 `E:\code\foo.rs:10-50`（盘符后的第一个 `:` 不会被误切）。
pub fn parse_slice_spec(args: &[String]) -> Option<(String, usize, usize)> {
    match args {
        [combined] => {
            let colon_pos = combined.rfind(':')?;
            // 防止将 `C:\foo` 盘符冒号误认为行号分隔符
            if colon_pos <= 1 && combined.as_bytes().get(1) == Some(&b':') {
                return None;
            }
            let file_part = &combined[..colon_pos];
            let range_part = &combined[colon_pos + 1..];
            let (s_raw, e_raw) = match range_part.split_once('-') {
                Some((s, e)) => (s, e),
                None => (range_part, range_part),
            };
            let start = s_raw.trim().parse::<usize>().ok()?;
            let end = e_raw.trim().parse::<usize>().ok()?;
            (!file_part.is_empty()).then(|| (file_part.to_owned(), start, end))
        }
        [file_part, s_raw, e_raw] => {
            let start = s_raw.trim().parse::<usize>().ok()?;
            let end = e_raw.trim().parse::<usize>().ok()?;
            Some((file_part.clone(), start, end))
        }
        [file_part, single_line] => {
            let line = single_line.trim().parse::<usize>().ok()?;
            Some((file_part.clone(), line, line))
        }
        _ => None,
    }
}

/// `outline <file>`：快速提取源码结构符号与行号（支持 Rust / TypeScript / JavaScript / Python / Go），
/// 让 Agent 在不读取数千行全文的前提下直接定位目标函数行号区间。
pub struct OutlineBuiltin;

impl BuiltinCommand for OutlineBuiltin {
    fn name(&self) -> &'static str {
        "outline"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        let Some(raw_path) = args.first() else {
            return BuiltinOutcome::Error {
                exit_code: 2,
                message: "用法：outline <源码文件路径>".to_owned(),
            };
        };
        let path = resolve_target_path(cwd, raw_path);
        let content = match cache.read_text(&path) {
            Ok(c) => c,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 1,
                    message: format!("无法读取文件 {}：{err}", path.display()),
                };
            }
        };

        let mut out = String::new();
        for (idx, line) in content.lines().enumerate() {
            let trimmed = line.trim();
            if is_symbol_declaration_line(trimmed) {
                let preview: String = trimmed.chars().take(160).collect();
                out.push_str(&format!("L{:04}: {preview}\n", idx + 1));
            }
        }
        if out.is_empty() {
            out.push_str("[未匹配到顶层符号声明]\n");
        }
        BuiltinOutcome::Handled {
            exit_code: 0,
            stdout: out,
            stderr: String::new(),
        }
    }
}

fn is_symbol_declaration_line(trimmed: &str) -> bool {
    if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "pub fn ",
        "pub async fn ",
        "pub const fn ",
        "pub(crate) fn ",
        "pub(crate) async fn ",
        "pub(super) fn ",
        "pub(super) async fn ",
        "async fn ",
        "fn ",
        "pub struct ",
        "pub(crate) struct ",
        "struct ",
        "pub enum ",
        "pub(crate) enum ",
        "enum ",
        "pub trait ",
        "trait ",
        "impl ",
        "impl<",
        "pub mod ",
        "mod ",
        "export function ",
        "export async function ",
        "export default function ",
        "function ",
        "export class ",
        "class ",
        "export interface ",
        "interface ",
        "export type ",
        "export const ",
        "def ",
        "async def ",
        "func ",
        "type ",
    ];
    PREFIXES.iter().any(|p| trimmed.starts_with(p))
}

pub struct HeadBuiltin;

impl BuiltinCommand for HeadBuiltin {
    fn name(&self) -> &'static str {
        "head"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        run_head_or_tail(args, cwd, cache, true)
    }
}

pub struct TailBuiltin;

impl BuiltinCommand for TailBuiltin {
    fn name(&self) -> &'static str {
        "tail"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        run_head_or_tail(args, cwd, cache, false)
    }
}

fn run_head_or_tail(
    args: &[String],
    cwd: &Path,
    cache: &FileReadCache,
    is_head: bool,
) -> BuiltinOutcome {
    let mut count = 10usize;
    let mut files = Vec::new();
    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-n" || arg == "--lines" {
            i += 1;
            let Some(n) = args.get(i).and_then(|v| v.parse::<usize>().ok()) else {
                return BuiltinOutcome::Error {
                    exit_code: 2,
                    message: "-n 需要非负整数行数".to_owned(),
                };
            };
            count = n;
        } else if let Some(rest) = arg.strip_prefix("-n") {
            let Ok(n) = rest.parse::<usize>() else {
                return BuiltinOutcome::FallbackToShell("unsupported_head_tail_flag");
            };
            count = n;
        } else if arg.starts_with('-') {
            return BuiltinOutcome::FallbackToShell("unsupported_head_tail_flag");
        } else {
            files.push(arg.clone());
        }
        i += 1;
    }
    if files.is_empty() {
        return BuiltinOutcome::FallbackToShell("head_tail_no_file_arg");
    }

    let multi = files.len() > 1;
    let mut out = String::new();
    for (idx, raw) in files.iter().enumerate() {
        let path = resolve_target_path(cwd, raw);
        let content = match cache.read_text(&path) {
            Ok(c) => c,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 1,
                    message: format!("无法读取文件 {}：{err}", path.display()),
                };
            }
        };
        if multi {
            if idx > 0 {
                out.push('\n');
            }
            out.push_str(&format!("==> {raw} <==\n"));
        }
        let lines: Vec<&str> = content.lines().collect();
        let slice = if is_head {
            &lines[..count.min(lines.len())]
        } else {
            let start = lines.len().saturating_sub(count);
            &lines[start..]
        };
        for line in slice {
            out.push_str(line.trim_end_matches('\r'));
            out.push('\n');
        }
    }
    BuiltinOutcome::Handled {
        exit_code: 0,
        stdout: out,
        stderr: String::new(),
    }
}

pub struct WcBuiltin;

impl BuiltinCommand for WcBuiltin {
    fn name(&self) -> &'static str {
        "wc"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        let mut only_lines = false;
        let mut only_bytes = false;
        let mut only_words = false;
        let mut files = Vec::new();

        for arg in args {
            match arg.as_str() {
                "-l" | "--lines" => only_lines = true,
                "-c" | "--bytes" => only_bytes = true,
                "-w" | "--words" => only_words = true,
                other if other.starts_with('-') => {
                    return BuiltinOutcome::FallbackToShell("unsupported_wc_flag");
                }
                _ => files.push(arg.clone()),
            }
        }
        if files.is_empty() {
            return BuiltinOutcome::FallbackToShell("wc_no_file_arg");
        }
        let default_all = !only_lines && !only_bytes && !only_words;
        let mut out = String::new();
        for raw in &files {
            let path = resolve_target_path(cwd, raw);
            let content = match cache.read_text(&path) {
                Ok(c) => c,
                Err(err) => {
                    return BuiltinOutcome::Error {
                        exit_code: 1,
                        message: format!("无法读取文件 {}：{err}", path.display()),
                    };
                }
            };
            let line_cnt = content.lines().count();
            let word_cnt = content.split_whitespace().count();
            let byte_cnt = content.len();
            let mut cols = Vec::new();
            if default_all || only_lines {
                cols.push(line_cnt.to_string());
            }
            if default_all || only_words {
                cols.push(word_cnt.to_string());
            }
            if default_all || only_bytes {
                cols.push(byte_cnt.to_string());
            }
            cols.push(raw.clone());
            out.push_str(&cols.join("\t"));
            out.push('\n');
        }
        BuiltinOutcome::Handled {
            exit_code: 0,
            stdout: out,
            stderr: String::new(),
        }
    }
}

/// 轻量 `jq` 快路径：支持 `.` 格式化、`-c` 压缩、`-r` 原始字符串输出及 `.a.b[0]` 点号/下标查询；
/// 遇到复杂 jq 管道表达式（如 `select(`、`map(`、`|`）自动回退系统 `jq`。
pub struct JqBuiltin;

impl BuiltinCommand for JqBuiltin {
    fn name(&self) -> &'static str {
        "jq"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        let mut raw_output = false;
        let mut compact = false;
        let mut positionals = Vec::new();

        for arg in args {
            match arg.as_str() {
                "-r" | "--raw-output" => raw_output = true,
                "-c" | "--compact-output" => compact = true,
                "-rc" | "-cr" => {
                    raw_output = true;
                    compact = true;
                }
                other if other.starts_with('-') => {
                    return BuiltinOutcome::FallbackToShell("unsupported_jq_flag");
                }
                _ => positionals.push(arg.clone()),
            }
        }
        let [filter, raw_file] = positionals.as_slice() else {
            return BuiltinOutcome::FallbackToShell("jq_requires_filter_and_single_file");
        };
        if !filter.starts_with('.')
            || filter.contains(['|', '(', ')', '{', '}', '=', '?', ','])
            || filter.contains("[]")
        {
            return BuiltinOutcome::FallbackToShell("complex_jq_filter_expr");
        }
        let path = resolve_target_path(cwd, raw_file);
        let text = match cache.read_text(&path) {
            Ok(c) => c,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 2,
                    message: format!("无法读取 JSON 文件 {}：{err}", path.display()),
                };
            }
        };
        let root: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 4,
                    message: format!("JSON 解析失败：{err}"),
                };
            }
        };
        let Some(selected) = eval_simple_jq_path(&root, filter) else {
            return BuiltinOutcome::FallbackToShell("unsupported_jq_path_syntax");
        };
        let formatted = match (raw_output, selected) {
            (true, Value::String(s)) => s.clone(),
            _ if compact => serde_json::to_string(selected).unwrap_or_else(|_| "null".to_owned()),
            _ => serde_json::to_string_pretty(selected).unwrap_or_else(|_| "null".to_owned()),
        };
        BuiltinOutcome::Handled {
            exit_code: 0,
            stdout: format!("{formatted}\n"),
            stderr: String::new(),
        }
    }
}

fn eval_simple_jq_path<'a>(root: &'a Value, filter: &str) -> Option<&'a Value> {
    if filter == "." {
        return Some(root);
    }
    let mut current = root;
    let rest = filter.strip_prefix('.')?;
    for seg in rest.split('.') {
        if seg.is_empty() {
            return None;
        }
        if let Some((key, bracket_tail)) = seg.split_once('[') {
            if !key.is_empty() {
                current = current.get(key).unwrap_or(&Value::Null);
            }
            for idx_part in bracket_tail.split('[') {
                let num_str = idx_part.strip_suffix(']')?;
                let idx = num_str.parse::<usize>().ok()?;
                current = current.get(idx).unwrap_or(&Value::Null);
            }
        } else {
            current = current.get(seg).unwrap_or(&Value::Null);
        }
    }
    Some(current)
}
