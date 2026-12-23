//! 可扩展进程内极速内建命令注册中心（`BuiltinCommand` + `BuiltinRegistry`）。
//!
//! 架构设计（用户要求对边界条件与后续扩展命令做充分验证，报错与回退统一记日志）：
//! 1. 所有只读高频探测命令（`rg`、`fd`、`slice`、`outline`、`head`、`tail`、`wc`、`jq`）统一实现 [`BuiltinCommand`] trait，
//!    共享进程内 [`FileReadCache`]，消除每次启动外部子进程与 Windows Defender 扫描的 `50~180ms` 固定税；
//! 2. 后续扩展新命令只需实现 [`BuiltinCommand`] 并调用 [`BuiltinRegistry::register`] 注册，无需改动调度器或 MCP 协议层；
//! 3. 边界安全网：
//!    - 含管道 `|`、重定向 `>`/`<`、逻辑链 `&&`/`||`/`;`、命令替换 `$()` 或 `%ENV%` 展开的复杂 Shell 语句直接走原生 Shell；
//!    - 引号未闭合或内建命令遇到暂未覆盖的高级参数（如 `rg --pcre2`、`jq` 复杂管道滤镜）时返回 [`BuiltinOutcome::FallbackToShell`]，
//!      自动写入 `elves_cmd.builtin_fallback` 诊断日志并透明降级至系统原生命令执行，保证语义 100% 兼容且可追溯优化。

pub mod inspect;
pub mod search;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use crate::cache::FileReadCache;
use crate::diag::{log_builtin_fallback, log_cmd_error};

#[derive(Debug, Clone)]
pub struct BuiltinOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub builtin_name: &'static str,
}

#[derive(Debug)]
pub enum BuiltinOutcome {
    Handled {
        exit_code: i32,
        stdout: String,
        stderr: String,
    },
    /// 当前参数或语法超出内建快路径范围，记录 `builtin_fallback` 日志后无缝交由原生子进程执行。
    FallbackToShell(&'static str),
    /// 明确的执行错误（如目标文件不存在、行号越界、正则语法非法），记录错误日志并直接返回非零退出码。
    Error { exit_code: i32, message: String },
}

pub trait BuiltinCommand: Send + Sync {
    fn name(&self) -> &'static str;

    fn aliases(&self) -> &'static [&'static str] {
        &[]
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome;
}

#[derive(Clone)]
pub struct BuiltinRegistry {
    by_name: HashMap<String, Arc<dyn BuiltinCommand>>,
}

impl Default for BuiltinRegistry {
    fn default() -> Self {
        Self::with_defaults()
    }
}

impl BuiltinRegistry {
    pub fn empty() -> Self {
        Self {
            by_name: HashMap::new(),
        }
    }

    pub fn with_defaults() -> Self {
        let mut reg = Self::empty();
        reg.register(Arc::new(search::RgBuiltin));
        reg.register(Arc::new(search::FdBuiltin));
        reg.register(Arc::new(inspect::SliceBuiltin));
        reg.register(Arc::new(inspect::OutlineBuiltin));
        reg.register(Arc::new(inspect::HeadBuiltin));
        reg.register(Arc::new(inspect::TailBuiltin));
        reg.register(Arc::new(inspect::WcBuiltin));
        reg.register(Arc::new(inspect::JqBuiltin));
        reg
    }

    /// 注册或覆盖一个内建命令及其全部别名（大小写不敏感）。
    pub fn register(&mut self, handler: Arc<dyn BuiltinCommand>) {
        let primary = handler.name().to_ascii_lowercase();
        self.by_name.insert(primary, Arc::clone(&handler));
        for alias in handler.aliases() {
            self.by_name
                .insert(alias.to_ascii_lowercase(), Arc::clone(&handler));
        }
    }

    pub fn contains(&self, verb: &str) -> bool {
        let key = normalize_builtin_key(verb);
        self.by_name.contains_key(&key)
    }

    /// 尝试走进程内内建快路径执行；若含复杂 Shell 操作符或需回退原生二进制则返回 `None`。
    pub fn try_execute(
        &self,
        raw_command: &str,
        cwd: &Path,
        cache: &FileReadCache,
    ) -> Option<BuiltinOutput> {
        let trimmed = raw_command.trim();
        if trimmed.is_empty() || contains_shell_operators(trimmed) {
            return None;
        }
        let tokens = split_windows_friendly_tokens(trimmed)?;
        let first = tokens.first()?;
        let key = normalize_builtin_key(first);
        let handler = self.by_name.get(&key)?;

        let started = Instant::now();
        match handler.execute(&tokens[1..], cwd, cache) {
            BuiltinOutcome::Handled {
                exit_code,
                stdout,
                stderr,
            } => Some(BuiltinOutput {
                exit_code,
                stdout,
                stderr,
                builtin_name: handler.name(),
            }),
            BuiltinOutcome::FallbackToShell(reason) => {
                log_builtin_fallback(handler.name(), reason, trimmed);
                None
            }
            BuiltinOutcome::Error { exit_code, message } => {
                log_cmd_error(
                    &format!("builtin.{}", handler.name()),
                    trimmed,
                    &message,
                    started.elapsed().as_millis() as u64,
                );
                Some(BuiltinOutput {
                    exit_code: if exit_code == 0 { 1 } else { exit_code },
                    stdout: String::new(),
                    stderr: format!("{}: {message}\n", handler.name()),
                    builtin_name: handler.name(),
                })
            }
        }
    }
}

pub fn normalize_builtin_key(raw_verb: &str) -> String {
    let unquoted = raw_verb.trim_matches(['"', '\'']);
    let leaf = unquoted.rsplit(['/', '\\']).next().unwrap_or(unquoted);
    let lower = leaf.to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_owned()
}

pub fn resolve_target_path(cwd: &Path, raw: &str) -> PathBuf {
    let candidate = Path::new(raw);
    if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        cwd.join(candidate)
    }
}

/// 检测引号外是否存在管道、重定向、命令链、环境变量替换等必须由真实 Shell 解释的元字符。
pub fn contains_shell_operators(raw: &str) -> bool {
    let chars: Vec<char> = raw.chars().collect();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if ch == '\\' && i + 1 < chars.len() && chars[i + 1] == '"' {
                i += 2;
                continue;
            }
            if ch == '"' {
                in_double = false;
                i += 1;
                continue;
            }
            if ch == '`' || (ch == '$' && i + 1 < chars.len() && matches!(chars[i + 1], '(' | '{'))
            {
                return true;
            }
            if ch == '%'
                && let Some(end) = chars[i + 1..].iter().position(|&c| c == '%')
                && end > 0
                && chars[i + 1..i + 1 + end]
                    .iter()
                    .all(|c| c.is_ascii_alphanumeric() || *c == '_')
            {
                return true;
            }
            i += 1;
            continue;
        }

        match ch {
            '\'' => in_single = true,
            '"' => in_double = true,
            '|' | '>' | '<' | '&' | ';' | '`' | '\n' | '\r' => return true,
            '$' => return true,
            '%' => {
                if let Some(end) = chars[i + 1..].iter().position(|&c| c == '%')
                    && end > 0
                    && chars[i + 1..i + 1 + end]
                        .iter()
                        .all(|c| c.is_ascii_alphanumeric() || *c == '_')
                {
                    return true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    in_single || in_double
}

/// 兼顾 Windows 反斜杠路径与单双引号的轻量分词器：
/// - 双引号内保留普通反斜杠（如 `"E:\code\test\new_file.rs"` 绝不把 `\n` 误转义为换行），仅将 `\"` 视为字面量 `"`；
/// - 单引号内原样保留一切字符；
/// - 引号未闭合时返回 `None` 交回原生 Shell 处理。
pub fn split_windows_friendly_tokens(raw: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = raw.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut has_token = false;
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
            i += 1;
            continue;
        }
        if in_double {
            if ch == '\\' && i + 1 < chars.len() && chars[i + 1] == '"' {
                current.push('"');
                i += 2;
                continue;
            }
            if ch == '"' {
                in_double = false;
            } else {
                current.push(ch);
            }
            i += 1;
            continue;
        }

        if ch.is_ascii_whitespace() {
            if has_token {
                tokens.push(std::mem::take(&mut current));
                has_token = false;
            }
            i += 1;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            has_token = true;
            i += 1;
            continue;
        }
        if ch == '"' {
            in_double = true;
            has_token = true;
            i += 1;
            continue;
        }
        has_token = true;
        current.push(ch);
        i += 1;
    }

    if in_single || in_double {
        return None;
    }
    if has_token {
        tokens.push(current);
    }
    Some(tokens)
}
