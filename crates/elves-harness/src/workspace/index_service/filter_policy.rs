//! 工作区路径过滤与多层 `.gitignore` 规则策略：
//! 按职责解耦为三层显式契约，消除全局混用单一黑名单造成的「文件树可见但搜索永不可达」架构冲突：
//! 1. `HardPrune`：VCS 元数据、第三方依赖黑洞与编译器缓存（如 `.git`、`node_modules`、`target`、`.venv`），任何扫描均零 `stat` 直接跳过；
//! 2. `VcsIgnore`：解析根级与嵌套 `.gitignore` 及 `.git/info/exclude`，预编译零分配后缀/前缀快路径与有界 Glob 匹配器，将命中条目归入 `Ignored` 层；
//! 3. `BackgroundWatchExclude`：仅供 `live.rs`（`notify` 句柄预算）与 `git.rs`（子仓库发现）复用，继续跳过高频写入的构建与临时目录。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::scanner::fold_lowercase;

const MAX_IGNORE_FILE_BYTES: u64 = 256 * 1024;
const MAX_IGNORE_PATTERN_BYTES: usize = 512;
const MAX_GITDIR_POINTER_BYTES: u64 = 16 * 1024;
/// 限制病理级多层 `**` 递归深度，杜绝恶意或畸形 `.gitignore` 造成指数级回溯阻塞
const MAX_DOUBLE_STAR_DEPTH: usize = 12;

/// 物理禁入目录：包管理器缓存、VCS 内部目录与重型编译产物目录，在读取 `DirEntry::file_name()` 阶段直接剪枝。
pub(crate) fn is_hard_pruned_directory(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    let mut lower = [0u8; 32];
    for (dst, &src) in lower.iter_mut().zip(bytes.iter()) {
        *dst = src.to_ascii_lowercase();
    }
    matches!(
        &lower[..bytes.len()],
        b".git"
            | b"node_modules"
            | b".pnpm"
            | b".yarn"
            | b".venv"
            | b"venv"
            | b"__pycache__"
            | b".pytest_cache"
            | b".mypy_cache"
            | b".ruff_cache"
            | b".gradle"
            | b".idea"
            | b".turbo"
            | b".parcel-cache"
            | b"target"
            | b"test-results"
            | b".playwright-cli"
            | b".playwright-mcp"
            | b".dev-tools"
            | b".codex_asar_extract"
            | b".codex_asar_extract_latest"
    )
}

/// 后台文件监听（`live.rs`）与多仓库发现（`git.rs`）共用的目录跳过契约：
/// 在 `HardPrune` 基础上额外排除 `temp`、`tmp`、`dist`、`build`、`out`、`coverage`、`.next` 等高频临时目录。
pub(crate) fn is_background_watch_excluded_directory(name: &str) -> bool {
    if is_hard_pruned_directory(name) {
        return true;
    }
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 24 {
        return false;
    }
    let mut lower = [0u8; 24];
    for (dst, &src) in lower.iter_mut().zip(bytes.iter()) {
        *dst = src.to_ascii_lowercase();
    }
    matches!(
        &lower[..bytes.len()],
        b"dist"
            | b"build"
            | b"temp"
            | b"tmp"
            | b"out"
            | b"coverage"
            | b".next"
            | b".nuxt"
            | b".svelte-kit"
            | b".cache"
    )
}

#[derive(Clone, Debug)]
enum RuleAnchor {
    /// 不含非末尾 `/`，可匹配规则所在目录下任意层级的 basename（如 `temp/`、`*.log`）或双星前缀路径
    BasenameOrSubpath,
    /// 含前导或中间 `/`，严格相对规则所在目录起始匹配（如 `/docs/待跟进/`、`apps/elves-android/build/`）
    Anchored,
}

/// 预编译 Glob 形态：将 90%+ 常见 `.gitignore` 规则（字面量、`*.ext` 后缀、`dir/**` 前缀）收敛为零堆分配字节比较。
#[derive(Clone, Debug)]
enum CompiledMatcher {
    Literal {
        exact: Box<str>,
        folded_lower: Option<Box<str>>,
    },
    /// 形如 `*.log`、`*.pyc`（不含 `/` 与转义符的单星后缀）
    SuffixNoSlash(Box<str>),
    /// 形如 `foo/**`（匹配 `foo/` 下任意层级子项，不匹配同名顶层 `foo` 本身）
    SubtreePrefix(Box<str>),
    GeneralGlob {
        ascii_pat: Option<Box<[u8]>>,
        char_pat: Box<[char]>,
    },
}

impl CompiledMatcher {
    fn compile(pattern: String, has_glob: bool) -> Self {
        if !has_glob {
            let folded_lower = if cfg!(windows) && !pattern.is_ascii() {
                Some(fold_lowercase(&pattern).into_boxed_str())
            } else {
                None
            };
            return Self::Literal {
                exact: pattern.into_boxed_str(),
                folded_lower,
            };
        }
        if let Some(suffix) = pattern.strip_prefix('*')
            && !suffix.is_empty()
            && !suffix.contains(['*', '?', '[', '\\', '/'])
            && suffix.is_ascii()
        {
            return Self::SuffixNoSlash(suffix.to_owned().into_boxed_str());
        }
        if let Some(prefix) = pattern.strip_suffix("/**")
            && !prefix.is_empty()
            && !prefix.contains(['*', '?', '[', '\\'])
            && prefix.is_ascii()
        {
            return Self::SubtreePrefix(format!("{prefix}/").into_boxed_str());
        }
        let ascii_pat = pattern
            .is_ascii()
            .then(|| pattern.as_bytes().to_vec().into_boxed_slice());
        let char_pat = pattern.chars().collect::<Vec<char>>().into_boxed_slice();
        Self::GeneralGlob {
            ascii_pat,
            char_pat,
        }
    }

    #[inline]
    fn matches_target(&self, target: &str) -> bool {
        match self {
            Self::Literal {
                exact,
                folded_lower,
            } => {
                if cfg!(windows) {
                    if let Some(lower_pat) = folded_lower {
                        if target.is_ascii() {
                            return false;
                        }
                        fold_lowercase(target) == **lower_pat
                    } else {
                        target.eq_ignore_ascii_case(exact)
                    }
                } else {
                    target == &**exact
                }
            }
            Self::SuffixNoSlash(suffix) => {
                if target.len() < suffix.len() || target.contains('/') {
                    return false;
                }
                let tail = &target.as_bytes()[target.len() - suffix.len()..];
                if cfg!(windows) {
                    tail.eq_ignore_ascii_case(suffix.as_bytes())
                } else {
                    tail == suffix.as_bytes()
                }
            }
            Self::SubtreePrefix(prefix_with_slash) => {
                if target.len() < prefix_with_slash.len() {
                    return false;
                }
                let head = &target.as_bytes()[..prefix_with_slash.len()];
                if cfg!(windows) {
                    head.eq_ignore_ascii_case(prefix_with_slash.as_bytes())
                } else {
                    head == prefix_with_slash.as_bytes()
                }
            }
            Self::GeneralGlob {
                ascii_pat,
                char_pat,
            } => {
                if let Some(pat_bytes) = ascii_pat
                    && target.is_ascii()
                {
                    return glob_match_ascii(pat_bytes, target.as_bytes(), 0);
                }
                let txt_chars: Vec<char> = target.chars().collect();
                glob_match_chars(char_pat, &txt_chars, 0)
            }
        }
    }
}

#[derive(Clone, Debug)]
struct CompiledIgnoreRule {
    negated: bool,
    dir_only: bool,
    anchor: RuleAnchor,
    matcher: CompiledMatcher,
}

impl CompiledIgnoreRule {
    #[inline]
    fn matches(&self, local_rel: &str, name: &str, is_dir: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        match self.anchor {
            RuleAnchor::BasenameOrSubpath => match &self.matcher {
                CompiledMatcher::Literal { .. } | CompiledMatcher::SuffixNoSlash(_) => {
                    self.matcher.matches_target(name)
                }
                CompiledMatcher::SubtreePrefix(_) => self.matcher.matches_target(local_rel),
                CompiledMatcher::GeneralGlob { .. } => {
                    self.matcher.matches_target(name) || self.matcher.matches_target(local_rel)
                }
            },
            RuleAnchor::Anchored => self.matcher.matches_target(local_rel),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct IgnoreRuleSet {
    base_dir: Box<str>,
    rules: Vec<CompiledIgnoreRule>,
}

impl IgnoreRuleSet {
    pub(crate) fn parse(base_dir: &str, content: &str) -> Option<Self> {
        let mut rules = Vec::new();
        for raw_line in content.lines() {
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if let Some(rule) = parse_gitignore_line(line) {
                rules.push(rule);
            }
        }
        if rules.is_empty() {
            return None;
        }
        Some(Self {
            base_dir: base_dir.into(),
            rules,
        })
    }
}

/// 不可变共享的多层 `.gitignore` 规则链：子目录无 `.gitignore` 时仅克隆 `Arc` 指针，零额外分配。
#[derive(Clone, Debug)]
pub(crate) struct IgnoreChain {
    parent: Option<Arc<IgnoreChain>>,
    rule_set: IgnoreRuleSet,
}

impl IgnoreChain {
    pub(crate) fn from_root(root: &Path) -> Option<Arc<Self>> {
        let mut chain: Option<Arc<Self>> = None;
        for exclude_path in resolve_git_info_exclude_paths(root) {
            if let Some(text) = read_bounded_utf8(&exclude_path, MAX_IGNORE_FILE_BYTES)
                && let Some(rule_set) = IgnoreRuleSet::parse("", &text)
            {
                chain = Some(Arc::new(Self {
                    parent: chain,
                    rule_set,
                }));
            }
        }
        let root_gitignore = root.join(".gitignore");
        if let Some(text) = read_bounded_utf8(&root_gitignore, MAX_IGNORE_FILE_BYTES)
            && let Some(rule_set) = IgnoreRuleSet::parse("", &text)
        {
            chain = Some(Arc::new(Self {
                parent: chain,
                rule_set,
            }));
        }
        chain
    }

    pub(crate) fn push_dir_ignore(
        parent: &Option<Arc<Self>>,
        base_dir: &str,
        gitignore_path: &Path,
    ) -> Option<Arc<Self>> {
        let Some(text) = read_bounded_utf8(gitignore_path, MAX_IGNORE_FILE_BYTES) else {
            return parent.clone();
        };
        let Some(rule_set) = IgnoreRuleSet::parse(base_dir, &text) else {
            return parent.clone();
        };
        Some(Arc::new(Self {
            parent: parent.clone(),
            rule_set,
        }))
    }

    pub(crate) fn is_ignored(
        chain: Option<&Arc<Self>>,
        relative_path: &str,
        name: &str,
        is_dir: bool,
        parent_ignored: bool,
    ) -> bool {
        if parent_ignored {
            return true;
        }
        let Some(mut cursor) = chain else {
            return false;
        };
        let mut stack: Vec<&IgnoreRuleSet> = Vec::with_capacity(8);
        loop {
            stack.push(&cursor.rule_set);
            match &cursor.parent {
                Some(parent) => cursor = parent,
                None => break,
            }
        }
        let mut decision: Option<bool> = None;
        for rule_set in stack.into_iter().rev() {
            let local_rel = if rule_set.base_dir.is_empty() {
                relative_path
            } else if let Some(rest) = relative_path
                .strip_prefix(&*rule_set.base_dir)
                .and_then(|rest| rest.strip_prefix('/'))
            {
                rest
            } else {
                continue;
            };
            for rule in &rule_set.rules {
                if rule.matches(local_rel, name, is_dir) {
                    decision = Some(!rule.negated);
                }
            }
        }
        decision.unwrap_or(false)
    }
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || elves_core::is_link_metadata(&meta) || meta.len() > max_bytes {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

pub(super) fn resolve_git_info_exclude_paths(root: &Path) -> Vec<PathBuf> {
    let marker = root.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&marker) else {
        return Vec::new();
    };
    if elves_core::is_link_metadata(&meta) {
        return Vec::new();
    }
    if meta.is_dir() {
        return vec![marker.join("info").join("exclude")];
    }
    if !meta.is_file() || meta.len() > MAX_GITDIR_POINTER_BYTES {
        return Vec::new();
    }
    let Ok(pointer) = std::fs::read_to_string(&marker) else {
        return Vec::new();
    };
    let Some(raw_gitdir) = pointer.trim().strip_prefix("gitdir: ") else {
        return Vec::new();
    };
    let Ok(git_dir) = std::fs::canonicalize(root.join(raw_gitdir.trim())) else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(2);
    let commondir_path = git_dir.join("commondir");
    if let Some(common_rel) = read_bounded_utf8(&commondir_path, MAX_GITDIR_POINTER_BYTES)
        && let Ok(common_dir) = std::fs::canonicalize(git_dir.join(common_rel.trim()))
        && common_dir != git_dir
    {
        out.push(common_dir.join("info").join("exclude"));
    }
    out.push(git_dir.join("info").join("exclude"));
    out
}

fn trim_unescaped_trailing_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b' ' {
        let mut backslashes = 0usize;
        let mut idx = end - 1;
        while idx > 0 && bytes[idx - 1] == b'\\' {
            backslashes += 1;
            idx -= 1;
        }
        if backslashes % 2 == 1 {
            break;
        }
        end -= 1;
    }
    &line[..end]
}

fn parse_gitignore_line(raw: &str) -> Option<CompiledIgnoreRule> {
    let trimmed = trim_unescaped_trailing_spaces(raw);
    let skip = trimmed.is_empty() || trimmed.len() > MAX_IGNORE_PATTERN_BYTES;
    if skip || trimmed.starts_with('#') {
        return None;
    }
    let (negated, rest) = if let Some(after_bang) = trimmed.strip_prefix('!') {
        (true, after_bang)
    } else {
        (false, trimmed)
    };
    if rest.is_empty() {
        return None;
    }
    let (dir_only, without_trailing) = match rest.strip_suffix('/') {
        Some(stripped) if !stripped.is_empty() => (true, stripped),
        _ => (false, rest),
    };
    let (has_leading_slash, body) = match without_trailing.strip_prefix('/') {
        Some(stripped) => (true, stripped),
        None => (false, without_trailing),
    };
    if body.is_empty() {
        return None;
    }
    let (unanchored_double_star, normalized_body) = match body.strip_prefix("**/") {
        Some(stripped) if !has_leading_slash && !stripped.is_empty() => (true, stripped),
        _ => (false, body),
    };
    let pattern = unescape_gitignore_pattern(normalized_body);
    if pattern.is_empty() {
        return None;
    }
    if unanchored_double_star && pattern.contains('/') {
        return Some(CompiledIgnoreRule {
            negated,
            dir_only,
            anchor: RuleAnchor::BasenameOrSubpath,
            matcher: CompiledMatcher::compile(format!("**/{pattern}"), true),
        });
    }
    let anchor = if unanchored_double_star {
        RuleAnchor::BasenameOrSubpath
    } else if has_leading_slash || pattern.contains('/') {
        RuleAnchor::Anchored
    } else {
        RuleAnchor::BasenameOrSubpath
    };
    let has_glob = pattern.contains(['*', '?', '[']);
    Some(CompiledIgnoreRule {
        negated,
        dir_only,
        anchor,
        matcher: CompiledMatcher::compile(pattern, has_glob),
    })
}

fn unescape_gitignore_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            if let Some(escaped) = chars.next() {
                if matches!(escaped, '*' | '?' | '[' | ']') {
                    out.push('\\');
                }
                out.push(escaped);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

#[inline]
fn byte_eq(p: u8, t: u8) -> bool {
    if cfg!(windows) {
        p.eq_ignore_ascii_case(&t)
    } else {
        p == t
    }
}

#[inline]
fn char_eq(p: char, t: char) -> bool {
    if cfg!(windows) {
        p.eq_ignore_ascii_case(&t)
    } else {
        p == t
    }
}

/// 零堆分配 ASCII Glob 匹配快路径（覆盖 99% 源码路径）。
fn glob_match_ascii(pat: &[u8], txt: &[u8], depth: usize) -> bool {
    if depth > MAX_DOUBLE_STAR_DEPTH {
        return false;
    }
    let mut pi = 0usize;
    let mut ti = 0usize;
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < txt.len() {
        if pi + 1 < pat.len() && pat[pi] == b'*' && pat[pi + 1] == b'*' {
            let mut next_pi = pi + 2;
            while next_pi < pat.len() && pat[next_pi] == b'*' {
                next_pi += 1;
            }
            if next_pi == pat.len() {
                return true;
            }
            if pat[next_pi] == b'/' {
                next_pi += 1;
                if glob_match_ascii(&pat[next_pi..], &txt[ti..], depth + 1) {
                    return true;
                }
                for idx in ti..txt.len() {
                    if txt[idx] == b'/'
                        && glob_match_ascii(&pat[next_pi..], &txt[idx + 1..], depth + 1)
                    {
                        return true;
                    }
                }
                return false;
            }
            for idx in ti..=txt.len() {
                if glob_match_ascii(&pat[next_pi..], &txt[idx..], depth + 1) {
                    return true;
                }
            }
            return false;
        }

        if pi + 1 < pat.len() && pat[pi] == b'\\' {
            if byte_eq(pat[pi + 1], txt[ti]) {
                pi += 2;
                ti += 1;
                continue;
            }
        } else if pi < pat.len() && pat[pi] == b'?' && txt[ti] != b'/' {
            pi += 1;
            ti += 1;
            continue;
        } else if pi < pat.len() && pat[pi] == b'[' && txt[ti] != b'/' {
            if let Some((matched, next_pi)) = match_byte_class(&pat[pi + 1..], txt[ti])
                && matched
            {
                pi = pi + 1 + next_pi;
                ti += 1;
                continue;
            }
        } else if pi < pat.len() && pat[pi] == b'*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
            continue;
        } else if pi < pat.len() && pat[pi] != b'*' && byte_eq(pat[pi], txt[ti]) {
            pi += 1;
            ti += 1;
            continue;
        }

        if let Some(sp) = star_pi
            && txt[star_ti] != b'/'
        {
            star_ti += 1;
            ti = star_ti;
            pi = sp + 1;
            continue;
        }
        return false;
    }

    while pi < pat.len() {
        if pat[pi] == b'*' {
            pi += 1;
        } else if pi + 2 <= pat.len()
            && pat[pi] == b'/'
            && pat[pi + 1] == b'*'
            && (pi + 2 == pat.len() || (pi + 2 < pat.len() && pat[pi + 2] == b'*'))
        {
            return false;
        } else {
            break;
        }
    }
    pi == pat.len()
}

fn match_byte_class(class_pat: &[u8], target: u8) -> Option<(bool, usize)> {
    if class_pat.is_empty() {
        return None;
    }
    let (negated, mut idx) = if matches!(class_pat[0], b'!' | b'^') {
        (true, 1usize)
    } else {
        (false, 0usize)
    };
    let mut matched = false;
    let mut closed = false;
    while idx < class_pat.len() {
        if class_pat[idx] == b']' && idx > usize::from(negated) {
            closed = true;
            idx += 1;
            break;
        }
        let start = if class_pat[idx] == b'\\' && idx + 1 < class_pat.len() {
            idx += 1;
            class_pat[idx]
        } else {
            class_pat[idx]
        };
        if idx + 2 < class_pat.len() && class_pat[idx + 1] == b'-' && class_pat[idx + 2] != b']' {
            let end = class_pat[idx + 2];
            let (t_f, s_f, e_f) = if cfg!(windows) {
                (
                    target.to_ascii_lowercase(),
                    start.to_ascii_lowercase(),
                    end.to_ascii_lowercase(),
                )
            } else {
                (target, start, end)
            };
            if t_f >= s_f && t_f <= e_f {
                matched = true;
            }
            idx += 3;
        } else {
            if byte_eq(start, target) {
                matched = true;
            }
            idx += 1;
        }
    }
    closed.then_some((if negated { !matched } else { matched }, idx))
}

fn glob_match_chars(pat: &[char], txt: &[char], depth: usize) -> bool {
    if depth > MAX_DOUBLE_STAR_DEPTH {
        return false;
    }
    let mut pi = 0usize;
    let mut ti = 0usize;
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < txt.len() {
        if pi + 1 < pat.len() && pat[pi] == '*' && pat[pi + 1] == '*' {
            let mut next_pi = pi + 2;
            while next_pi < pat.len() && pat[next_pi] == '*' {
                next_pi += 1;
            }
            if next_pi == pat.len() {
                return true;
            }
            if pat[next_pi] == '/' {
                next_pi += 1;
                if glob_match_chars(&pat[next_pi..], &txt[ti..], depth + 1) {
                    return true;
                }
                for idx in ti..txt.len() {
                    if txt[idx] == '/'
                        && glob_match_chars(&pat[next_pi..], &txt[idx + 1..], depth + 1)
                    {
                        return true;
                    }
                }
                return false;
            }
            for idx in ti..=txt.len() {
                if glob_match_chars(&pat[next_pi..], &txt[idx..], depth + 1) {
                    return true;
                }
            }
            return false;
        }

        if pi + 1 < pat.len() && pat[pi] == '\\' {
            if char_eq(pat[pi + 1], txt[ti]) {
                pi += 2;
                ti += 1;
                continue;
            }
        } else if pi < pat.len() && pat[pi] == '?' && txt[ti] != '/' {
            pi += 1;
            ti += 1;
            continue;
        } else if pi < pat.len() && pat[pi] == '[' && txt[ti] != '/' {
            if let Some((matched, next_pi)) = match_char_class(&pat[pi + 1..], txt[ti])
                && matched
            {
                pi = pi + 1 + next_pi;
                ti += 1;
                continue;
            }
        } else if pi < pat.len() && pat[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
            continue;
        } else if pi < pat.len() && pat[pi] != '*' && char_eq(pat[pi], txt[ti]) {
            pi += 1;
            ti += 1;
            continue;
        }

        if let Some(sp) = star_pi
            && txt[star_ti] != '/'
        {
            star_ti += 1;
            ti = star_ti;
            pi = sp + 1;
            continue;
        }
        return false;
    }

    while pi < pat.len() {
        if pat[pi] == '*' {
            pi += 1;
        } else if pi + 2 <= pat.len()
            && pat[pi] == '/'
            && pat[pi + 1] == '*'
            && (pi + 2 == pat.len() || (pi + 2 < pat.len() && pat[pi + 2] == '*'))
        {
            return false;
        } else {
            break;
        }
    }
    pi == pat.len()
}

fn match_char_class(class_pat: &[char], target: char) -> Option<(bool, usize)> {
    if class_pat.is_empty() {
        return None;
    }
    let (negated, mut idx) = if matches!(class_pat[0], '!' | '^') {
        (true, 1usize)
    } else {
        (false, 0usize)
    };
    let mut matched = false;
    let mut closed = false;
    while idx < class_pat.len() {
        if class_pat[idx] == ']' && idx > usize::from(negated) {
            closed = true;
            idx += 1;
            break;
        }
        let start = if class_pat[idx] == '\\' && idx + 1 < class_pat.len() {
            idx += 1;
            class_pat[idx]
        } else {
            class_pat[idx]
        };
        if idx + 2 < class_pat.len() && class_pat[idx + 1] == '-' && class_pat[idx + 2] != ']' {
            let end = class_pat[idx + 2];
            let (t_f, s_f, e_f) = if cfg!(windows) {
                (
                    target.to_ascii_lowercase(),
                    start.to_ascii_lowercase(),
                    end.to_ascii_lowercase(),
                )
            } else {
                (target, start, end)
            };
            if t_f >= s_f && t_f <= e_f {
                matched = true;
            }
            idx += 3;
        } else {
            if char_eq(start, target) {
                matched = true;
            }
            idx += 1;
        }
    }
    closed.then_some((if negated { !matched } else { matched }, idx))
}
