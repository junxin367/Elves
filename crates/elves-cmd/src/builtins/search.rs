//! 进程内文件与文本检索内建命令：`rg`（正则/字面量高速搜索）与 `fd`（目录树文件查找）。

use std::path::{Path, PathBuf};

use regex::{Regex, RegexBuilder};

use super::{BuiltinCommand, BuiltinOutcome, resolve_target_path};
use crate::cache::FileReadCache;

const DEFAULT_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    "__pycache__",
];
const MAX_VISITED_FILES: usize = 25_000;
const MAX_TOTAL_MATCH_LINES: usize = 5_000;

pub struct RgBuiltin;

struct RgConfig {
    ignore_case: bool,
    fixed_strings: bool,
    word_regexp: bool,
    files_with_matches: bool,
    count_only: bool,
    include_hidden: bool,
    max_per_file: Option<usize>,
    globs: Vec<String>,
    pattern: String,
    targets: Vec<String>,
}

impl BuiltinCommand for RgBuiltin {
    fn name(&self) -> &'static str {
        "rg"
    }

    fn execute(&self, args: &[String], cwd: &Path, cache: &FileReadCache) -> BuiltinOutcome {
        let cfg = match parse_rg_args(args) {
            Ok(cfg) => cfg,
            Err(outcome) => return outcome,
        };
        let matcher = match build_rg_regex(&cfg) {
            Ok(re) => re,
            Err(err) => {
                return BuiltinOutcome::Error {
                    exit_code: 2,
                    message: format!("正则表达式无效：{err}"),
                };
            }
        };

        let target_roots: Vec<PathBuf> = if cfg.targets.is_empty() {
            vec![cwd.to_path_buf()]
        } else {
            cfg.targets
                .iter()
                .map(|raw| resolve_target_path(cwd, raw))
                .collect()
        };

        let mut files = Vec::new();
        for root in &target_roots {
            if !root.exists() {
                return BuiltinOutcome::Error {
                    exit_code: 2,
                    message: format!("路径不存在：{}", root.display()),
                };
            }
            collect_walk_files(
                root,
                cfg.include_hidden,
                None,
                &cfg.globs,
                &mut files,
                MAX_VISITED_FILES,
            );
        }

        let show_file_prefix =
            files.len() > 1 || target_roots.iter().any(|p| p.is_dir()) || cfg.files_with_matches;
        let mut out = String::new();
        let mut matched_any = false;
        let mut total_emitted = 0usize;

        for file in &files {
            let Ok(content) = cache.read_text(file) else {
                continue;
            };
            let display = display_rel_path(cwd, file);
            let mut file_matches = 0usize;

            for (idx, line) in content.lines().enumerate() {
                let clean = line.trim_end_matches('\r');
                if !matcher.is_match(clean) {
                    continue;
                }
                matched_any = true;
                file_matches += 1;
                if cfg.files_with_matches {
                    out.push_str(&display);
                    out.push('\n');
                    break;
                }
                if !cfg.count_only {
                    if show_file_prefix {
                        out.push_str(&format!("{display}:{}:{clean}\n", idx + 1));
                    } else {
                        out.push_str(&format!("{}:{clean}\n", idx + 1));
                    }
                    total_emitted += 1;
                }
                if cfg.max_per_file.is_some_and(|m| file_matches >= m)
                    || total_emitted >= MAX_TOTAL_MATCH_LINES
                {
                    break;
                }
            }
            if cfg.count_only && file_matches > 0 {
                if show_file_prefix {
                    out.push_str(&format!("{display}:{file_matches}\n"));
                } else {
                    out.push_str(&format!("{file_matches}\n"));
                }
            }
            if total_emitted >= MAX_TOTAL_MATCH_LINES {
                break;
            }
        }

        BuiltinOutcome::Handled {
            exit_code: if matched_any { 0 } else { 1 },
            stdout: out,
            stderr: String::new(),
        }
    }
}

fn parse_rg_args(args: &[String]) -> Result<RgConfig, BuiltinOutcome> {
    let mut ignore_case = false;
    let mut fixed_strings = false;
    let mut word_regexp = false;
    let mut files_with_matches = false;
    let mut count_only = false;
    let mut include_hidden = false;
    let mut max_per_file = None;
    let mut globs = Vec::new();
    let mut explicit_pattern: Option<String> = None;
    let mut positionals = Vec::new();
    let mut after_double_dash = false;

    let mut i = 0usize;
    while i < args.len() {
        let arg = &args[i];
        if after_double_dash {
            positionals.push(arg.clone());
            i += 1;
            continue;
        }
        if arg == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }
        if arg.starts_with('-') && arg.len() > 1 {
            match arg.as_str() {
                "-i" | "--ignore-case" => ignore_case = true,
                "-s" | "--case-sensitive" => ignore_case = false,
                "-S" | "--smart-case" => {}
                "-F" | "--fixed-strings" => fixed_strings = true,
                "-w" | "--word-regexp" => word_regexp = true,
                "-n" | "--line-number" | "--no-heading" | "--color=never" => {}
                "-l" | "--files-with-matches" => files_with_matches = true,
                "-c" | "--count" => count_only = true,
                "--hidden" | "-." => include_hidden = true,
                "-e" | "--regexp" => {
                    i += 1;
                    let Some(pat) = args.get(i) else {
                        return Err(BuiltinOutcome::Error {
                            exit_code: 2,
                            message: "-e 缺少匹配模式参数".to_owned(),
                        });
                    };
                    if explicit_pattern.is_some() {
                        return Err(BuiltinOutcome::FallbackToShell("multiple_rg_patterns"));
                    }
                    explicit_pattern = Some(pat.clone());
                }
                "-m" | "--max-count" => {
                    i += 1;
                    let Some(raw_num) = args.get(i).and_then(|v| v.parse::<usize>().ok()) else {
                        return Err(BuiltinOutcome::Error {
                            exit_code: 2,
                            message: "-m 需要正整数参数".to_owned(),
                        });
                    };
                    max_per_file = Some(raw_num);
                }
                "-g" | "--glob" => {
                    i += 1;
                    let Some(g) = args.get(i) else {
                        return Err(BuiltinOutcome::Error {
                            exit_code: 2,
                            message: "-g 缺少 glob 参数".to_owned(),
                        });
                    };
                    globs.push(g.clone());
                }
                short if !short.starts_with("--") && short.len() > 2 => {
                    // 支持组合短参数如 `-in`、`-Fn`、`-il`
                    for ch in short[1..].chars() {
                        match ch {
                            'i' => ignore_case = true,
                            's' => ignore_case = false,
                            'S' | 'n' => {}
                            'F' => fixed_strings = true,
                            'w' => word_regexp = true,
                            'l' => files_with_matches = true,
                            'c' => count_only = true,
                            _ => {
                                return Err(BuiltinOutcome::FallbackToShell(
                                    "unsupported_rg_short_flag",
                                ));
                            }
                        }
                    }
                }
                _ => return Err(BuiltinOutcome::FallbackToShell("unsupported_rg_flag")),
            }
            i += 1;
            continue;
        }
        positionals.push(arg.clone());
        i += 1;
    }

    let (pattern, targets) = if let Some(pat) = explicit_pattern {
        (pat, positionals)
    } else if let Some((first, rest)) = positionals.split_first() {
        (first.clone(), rest.to_vec())
    } else {
        return Err(BuiltinOutcome::FallbackToShell(
            "rg_missing_pattern_or_files_mode",
        ));
    };

    Ok(RgConfig {
        ignore_case,
        fixed_strings,
        word_regexp,
        files_with_matches,
        count_only,
        include_hidden,
        max_per_file,
        globs,
        pattern,
        targets,
    })
}

fn build_rg_regex(cfg: &RgConfig) -> Result<Regex, regex::Error> {
    let base = if cfg.fixed_strings {
        regex::escape(&cfg.pattern)
    } else {
        cfg.pattern.clone()
    };
    let expr = if cfg.word_regexp {
        format!(r"\b(?:{base})\b")
    } else {
        base
    };
    RegexBuilder::new(&expr)
        .case_insensitive(cfg.ignore_case)
        .build()
}

pub struct FdBuiltin;

impl BuiltinCommand for FdBuiltin {
    fn name(&self) -> &'static str {
        "fd"
    }

    fn aliases(&self) -> &'static [&'static str] {
        &["find-files"]
    }

    fn execute(&self, args: &[String], cwd: &Path, _cache: &FileReadCache) -> BuiltinOutcome {
        let mut ext_filter: Option<String> = None;
        let mut only_dirs = false;
        let mut only_files = false;
        let mut include_hidden = false;
        let mut max_depth: Option<usize> = None;
        let mut positionals = Vec::new();

        let mut i = 0usize;
        while i < args.len() {
            let arg = &args[i];
            match arg.as_str() {
                "-H" | "--hidden" => include_hidden = true,
                "-i" | "--ignore-case" => {}
                "-e" | "--extension" => {
                    i += 1;
                    let Some(ext) = args.get(i) else {
                        return BuiltinOutcome::Error {
                            exit_code: 2,
                            message: "-e 缺少扩展名参数".to_owned(),
                        };
                    };
                    ext_filter = Some(ext.trim_start_matches('.').to_ascii_lowercase());
                }
                "-t" | "--type" => {
                    i += 1;
                    match args.get(i).map(String::as_str) {
                        Some("f" | "file") => only_files = true,
                        Some("d" | "dir" | "directory") => only_dirs = true,
                        _ => return BuiltinOutcome::FallbackToShell("unsupported_fd_type"),
                    }
                }
                "-d" | "--max-depth" => {
                    i += 1;
                    let Some(d) = args.get(i).and_then(|s| s.parse::<usize>().ok()) else {
                        return BuiltinOutcome::Error {
                            exit_code: 2,
                            message: "--max-depth 需要非负整数".to_owned(),
                        };
                    };
                    max_depth = Some(d);
                }
                other if other.starts_with('-') => {
                    return BuiltinOutcome::FallbackToShell("unsupported_fd_flag");
                }
                _ => positionals.push(arg.clone()),
            }
            i += 1;
        }

        let pattern = positionals.first().cloned().unwrap_or_default();
        let root = positionals
            .get(1)
            .map(|p| resolve_target_path(cwd, p))
            .unwrap_or_else(|| cwd.to_path_buf());
        if !root.exists() {
            return BuiltinOutcome::Error {
                exit_code: 2,
                message: format!("搜索根目录不存在：{}", root.display()),
            };
        }
        let Ok(re) = RegexBuilder::new(if pattern.is_empty() { "." } else { &pattern })
            .case_insensitive(true)
            .build()
        else {
            return BuiltinOutcome::Error {
                exit_code: 2,
                message: format!("文件名正则无效：{pattern}"),
            };
        };

        let mut entries = Vec::new();
        walk_fd_entries(
            &root,
            0,
            max_depth,
            include_hidden,
            only_files,
            only_dirs,
            &mut entries,
        );
        let mut out = String::new();
        for path in entries {
            if let Some(ref want_ext) = ext_filter {
                let got = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.to_ascii_lowercase());
                if got.as_deref() != Some(want_ext.as_str()) {
                    continue;
                }
            }
            let rel = display_rel_path(cwd, &path);
            if re.is_match(&rel) {
                out.push_str(&rel);
                out.push('\n');
            }
        }
        BuiltinOutcome::Handled {
            exit_code: 0,
            stdout: out,
            stderr: String::new(),
        }
    }
}

fn walk_fd_entries(
    dir: &Path,
    depth: usize,
    max_depth: Option<usize>,
    include_hidden: bool,
    only_files: bool,
    only_dirs: bool,
    out: &mut Vec<PathBuf>,
) {
    if out.len() >= MAX_VISITED_FILES || max_depth.is_some_and(|m| depth >= m) {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = read_dir.flatten().map(|e| e.path()).collect();
    children.sort();
    for path in children {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        if DEFAULT_SKIP_DIRS.contains(&name) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if !only_files {
                out.push(path.clone());
            }
            walk_fd_entries(
                &path,
                depth + 1,
                max_depth,
                include_hidden,
                only_files,
                only_dirs,
                out,
            );
        } else if meta.is_file() && !only_dirs {
            out.push(path);
        }
        if out.len() >= MAX_VISITED_FILES {
            break;
        }
    }
}

pub fn collect_walk_files(
    path: &Path,
    include_hidden: bool,
    max_depth: Option<usize>,
    globs: &[String],
    out: &mut Vec<PathBuf>,
    cap: usize,
) {
    if out.len() >= cap {
        return;
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if meta.is_file() {
        if matches_simple_globs(path, globs) {
            out.push(path.to_path_buf());
        }
        return;
    }
    walk_dir_files_recursive(path, 0, include_hidden, max_depth, globs, out, cap);
}

fn walk_dir_files_recursive(
    dir: &Path,
    depth: usize,
    include_hidden: bool,
    max_depth: Option<usize>,
    globs: &[String],
    out: &mut Vec<PathBuf>,
    cap: usize,
) {
    if out.len() >= cap || max_depth.is_some_and(|m| depth >= m) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    children.sort();
    for child in children {
        let Some(name) = child.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        if DEFAULT_SKIP_DIRS.contains(&name) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&child) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_dir_files_recursive(
                &child,
                depth + 1,
                include_hidden,
                max_depth,
                globs,
                out,
                cap,
            );
        } else if meta.is_file() && matches_simple_globs(&child, globs) {
            out.push(child);
            if out.len() >= cap {
                break;
            }
        }
    }
}

fn matches_simple_globs(path: &Path, globs: &[String]) -> bool {
    if globs.is_empty() {
        return true;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let full = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let mut positive_filters = Vec::new();
    for raw in globs {
        let g = raw.trim().to_ascii_lowercase();
        if let Some(neg) = g.strip_prefix('!') {
            if glob_match_one(&file_name, &full, neg) {
                return false;
            }
        } else {
            positive_filters.push(g);
        }
    }
    if positive_filters.is_empty() {
        return true;
    }
    positive_filters
        .iter()
        .any(|g| glob_match_one(&file_name, &full, g))
}

fn glob_match_one(file_name: &str, full_path: &str, pat: &str) -> bool {
    if let Some(ext) = pat.strip_prefix("*.")
        && !ext.contains(['*', '/', '\\', '{'])
    {
        return file_name.ends_with(&format!(".{ext}"));
    }
    if let Some(suffix) = pat.strip_prefix("**/") {
        return glob_match_one(file_name, full_path, suffix) || full_path.ends_with(suffix);
    }
    if !pat.contains(['*', '?']) {
        return file_name == pat || full_path.contains(pat);
    }
    true
}

pub fn display_rel_path(cwd: &Path, target: &Path) -> String {
    match target.strip_prefix(cwd) {
        Ok(rel) if !rel.as_os_str().is_empty() => rel.to_string_lossy().replace('\\', "/"),
        _ => target.to_string_lossy().replace('\\', "/"),
    }
}
