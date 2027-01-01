//! 工作区文件、目录、软链接与会话媒体的统一路径信任域及全局机密禁区策略（P0-1 & P0-3 架构收口）。
//!
//! 设计约束（用户确认）：
//! 1. **保留引擎目录临时产物查看能力**：不对 `~/.gemini`、`~/.claude`、`~/.codex`、`~/.agents` 做死板子目录白名单，
//!    确保 CLI 在 `antigravity-cli/brain/`、`plans/`、`tool-results/`、`tmp/` 等生成的临时数据、日志与媒体均可查看；
//! 2. **全局机密禁区一票否决（Denylist）**：
//!    - 本机桌面端与远程端一律禁读 `oauth_creds.json`（落实 `AGENTS.md` 强制红线）；
//!    - 远程端（网页 / PWA / Android / 双通道）在物理规范路径层硬拦截 Elves `<state_dir>`（仅豁免 `desktop-input-files`
//!      上传附件暂存子目录）、三大 CLI 凭据与含密钥配置文件（`auth.json`、`config.toml`、`.credentials*`、`settings.json`、
//!      `settings.local.json`、`~/.claude.json`、`mcp_config.json`、`google_accounts.json`）及系统高危凭据目录；
//! 3. **远程受信任物理根包含（Canonical Containment）**：
//!    - 本机桌面端保留本机任意常规文件及本机/同 WSL 软链接查看能力；
//!    - 远程端穿过任何软链接/NTFS Junction 或读取已登记图片/视频媒体时，`canonicalize` 后的真实物理路径必须落入
//!      `当前工作区/引擎根 ∪ 已注册本地项目根 ∪ 已确认实例引擎目录与 ~/.agents（含已纳管链接型 Skill 子目录） ∪ 附件暂存目录` 之内。

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use elves_core::strip_extended_and_parse_wsl_unc;
use serde_json::Value;

use super::{is_allowed_local_or_same_wsl, path_has_git_component};
use crate::{HarnessAuthorization, WebState};

const MAX_LINKED_SKILL_ENTRIES: usize = 256;

thread_local! {
    static ACTIVE_PATH_POLICY: RefCell<Option<PathAccessPolicy>> = const { RefCell::new(None) };
}

#[derive(Clone, Debug)]
struct NormalizedRoot {
    prefix: String,
    case_insensitive: bool,
}

impl NormalizedRoot {
    fn from_canonical(path: &Path) -> Self {
        let norm = normalize_slash_path(path);
        let case_insensitive =
            cfg!(windows) && crate::preferences::wsl_distribution(path).is_none();
        let prefix = if case_insensitive {
            norm.to_ascii_lowercase()
        } else {
            norm
        };
        Self {
            prefix,
            case_insensitive,
        }
    }

    fn contains_normalized(&self, candidate_norm: &str) -> bool {
        if self.prefix.is_empty() {
            return false;
        }
        let matches_prefix = |cand: &str, pfx: &str| -> bool {
            if pfx.ends_with('/') {
                cand.len() >= pfx.len()
                    && cand.is_char_boundary(pfx.len())
                    && &cand[..pfx.len()] == pfx
            } else {
                cand == pfx
                    || (cand.len() > pfx.len()
                        && cand.as_bytes().get(pfx.len()) == Some(&b'/')
                        && &cand[..pfx.len()] == pfx)
            }
        };
        if self.case_insensitive {
            let lowered = candidate_norm.to_ascii_lowercase();
            matches_prefix(&lowered, &self.prefix)
        } else {
            matches_prefix(candidate_norm, &self.prefix)
        }
    }

    fn relative_subpath_lower(&self, candidate_norm: &str) -> Option<String> {
        if self.prefix.is_empty() {
            return None;
        }
        let cand_lower = candidate_norm.to_ascii_lowercase();
        let pfx_lower = if self.case_insensitive {
            self.prefix.as_str()
        } else {
            return self.relative_subpath_case_exact_to_lower(candidate_norm);
        };
        if pfx_lower.ends_with('/') {
            cand_lower
                .strip_prefix(pfx_lower)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            cand_lower
                .strip_prefix(pfx_lower)
                .and_then(|rest| rest.strip_prefix('/'))
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        }
    }

    fn relative_subpath_case_exact_to_lower(&self, candidate_norm: &str) -> Option<String> {
        if self.prefix.is_empty() {
            return None;
        }
        if self.prefix.ends_with('/') {
            candidate_norm
                .strip_prefix(&self.prefix)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase)
        } else {
            candidate_norm
                .strip_prefix(&self.prefix)
                .and_then(|rest| rest.strip_prefix('/'))
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase)
        }
    }
}

#[derive(Debug)]
pub(crate) struct RemoteTrustScope {
    trusted_roots: Vec<NormalizedRoot>,
    state_dirs: Vec<NormalizedRoot>,
    staged_roots: Vec<NormalizedRoot>,
    engine_homes: Vec<NormalizedRoot>,
    user_homes: Vec<NormalizedRoot>,
}

impl RemoteTrustScope {
    fn contains_trusted(&self, candidate_norm: &str) -> bool {
        self.trusted_roots
            .iter()
            .any(|root| root.contains_normalized(candidate_norm))
            || self
                .staged_roots
                .iter()
                .any(|root| root.contains_normalized(candidate_norm))
    }

    fn is_remote_sensitive_denied(&self, candidate_norm: &str) -> bool {
        let lower = candidate_norm.to_ascii_lowercase();
        let file_name = lower.rsplit('/').next().unwrap_or(lower.as_str());
        if is_always_denied_file_name(file_name) || is_remote_denied_secret_file_name(file_name) {
            return true;
        }
        // 1. 保护 Elves 状态目录（remote-access-key.json、settings.json、harness.db 等），仅豁免上传附件暂存子目录。
        let in_staged = self
            .staged_roots
            .iter()
            .any(|root| root.contains_normalized(candidate_norm))
            || lower.contains("/.elves/desktop-input-files/")
            || lower.contains("/.elves-debug/desktop-input-files/");
        if !in_staged
            && (self
                .state_dirs
                .iter()
                .any(|dir| dir.contains_normalized(candidate_norm))
                || contains_dir_segment(&lower, ".elves")
                || contains_dir_segment(&lower, ".elves-debug"))
        {
            return true;
        }
        // 2. 精确拦截各实例引擎配置根（含自定义 CODEX_HOME / CLAUDE_CONFIG_DIR）与用户主目录下的凭据/密钥配置文件。
        for engine_home in &self.engine_homes {
            if let Some(rel) = engine_home.relative_subpath_lower(candidate_norm)
                && is_engine_root_sensitive_rel(&rel)
            {
                return true;
            }
        }
        for user_home in &self.user_homes {
            if let Some(rel) = user_home.relative_subpath_lower(candidate_norm)
                && is_user_home_sensitive_rel(&rel)
            {
                return true;
            }
        }
        // 3. 标准引擎目录后缀兜底，覆盖未缓存环境、项目级私有 `.claude/settings.local.json` 与 `~/.claude.json.backup*`。
        // 注意：故意不包含通用 `/.claude/settings.json`，避免误杀业务仓库提交到 Git 的共享团队配置；
        // 用户主目录及自定义 `CLAUDE_CONFIG_DIR` 下的 `settings.json` 已由上方 `engine_homes` / `user_homes` 精确拦截。
        if file_name.starts_with(".claude.json.backup")
            || [
                "/.codex/auth.json",
                "/.codex/config.toml",
                "/.claude/settings.local.json",
                "/.claude.json",
                "/.gemini/mcp_config.json",
                "/.gemini/config/mcp_config.json",
                "/.gemini/google_accounts.json",
                "/.gemini/oauth_creds.json",
                "/.gemini/credentials.json",
                "/.gemini/config/auth.json",
                "/.gemini/antigravity/auth.json",
                "/.config/antigravity/app_storage.json",
            ]
            .iter()
            .any(|suffix| lower.ends_with(suffix))
        {
            return true;
        }
        // 4. 拦截操作系统与常见云/开发工具高危凭据目录。
        [
            ".ssh",
            ".aws",
            ".gnupg",
            ".kube",
            ".azure",
            ".config/gh",
            ".config/gcloud",
        ]
        .iter()
        .any(|seg| contains_dir_segment(&lower, seg))
    }
}

/// 请求级统一路径访问策略。
#[derive(Clone, Debug)]
pub(crate) enum PathAccessPolicy {
    /// Elves 本机桌面客户端：允许访问本机任意常规文件与软链接，仍硬禁 `oauth_creds.json`、`.git` 与 SMB 网络共享。
    Desktop,
    /// 远程客户端（网页 / PWA / Android / 双通道）：强制受信任物理根包含与全局机密禁区一票否决。
    Remote(Arc<RemoteTrustScope>),
}

pub(crate) struct PathPolicyThreadGuard {
    previous: Option<PathAccessPolicy>,
}

impl Drop for PathPolicyThreadGuard {
    fn drop(&mut self) {
        let prev = self.previous.take();
        ACTIVE_PATH_POLICY.with(|slot| {
            *slot.borrow_mut() = prev;
        });
    }
}

impl PathAccessPolicy {
    pub(crate) fn desktop() -> Self {
        Self::Desktop
    }

    pub(crate) fn is_desktop(&self) -> bool {
        matches!(self, Self::Desktop)
    }

    /// 在当前同步线程挂载路径策略守卫（RAII，退出作用域或 panic 时自动恢复上一层策略）。
    pub(crate) fn bind_current_thread(&self) -> PathPolicyThreadGuard {
        let previous = ACTIVE_PATH_POLICY.with(|slot| slot.borrow_mut().replace(self.clone()));
        PathPolicyThreadGuard { previous }
    }

    /// 在 `tokio::task::spawn_blocking` 中自动绑定当前请求的 `PathAccessPolicy` 执行同步文件操作。
    pub(crate) fn run_blocking<F, R>(&self, f: F) -> tokio::task::JoinHandle<R>
    where
        F: FnOnce() -> R + Send + 'static,
        R: Send + 'static,
    {
        let policy = self.clone();
        tokio::task::spawn_blocking(move || {
            let _guard = policy.bind_current_thread();
            f()
        })
    }

    /// 为工作区/文件/变更/预览接口构建请求级路径访问策略。
    pub(crate) async fn for_workspace_request(
        state: &WebState,
        context: Option<&Value>,
        workspace_root: Option<&Path>,
        authorization: &HarnessAuthorization,
    ) -> Self {
        if state.desktop && authorization.is_desktop_channel() {
            return Self::Desktop;
        }
        Self::build_remote_from_controller(
            &authorization.controller,
            context,
            workspace_root.map(Path::to_path_buf),
        )
        .await
    }

    /// 为仅持有 `HarnessAuthorization` 的内部模块（如 `git::Repository` 或底层路径解析）构建请求级策略。
    pub(crate) async fn from_authorization(
        authorization: &HarnessAuthorization,
        context: Option<&Value>,
        workspace_root: Option<&Path>,
    ) -> Self {
        if authorization.is_desktop_channel() {
            return Self::Desktop;
        }
        Self::build_remote_from_controller(
            &authorization.controller,
            context,
            workspace_root.map(Path::to_path_buf),
        )
        .await
    }

    /// 为全局媒体读取接口（`/api/images/{id}`、`/api/videos/{id}`）构建设备级路径访问策略。
    pub(crate) async fn for_media_request(state: &WebState, device: &crate::Device) -> Self {
        if state.desktop && device.key_id == crate::desktop::DEVICE_KEY_ID {
            return Self::Desktop;
        }
        Self::build_remote_from_controller(&state.controller, None, None).await
    }

    pub(super) async fn build_remote_from_controller(
        controller: &Arc<crate::HarnessController>,
        context: Option<&Value>,
        workspace_root: Option<PathBuf>,
    ) -> Self {
        fn canonicalize_without_waking_stopped_wsl(raw: &Path) -> Option<PathBuf> {
            // OPT-046：构建远程信任策略时严禁通过 9P std::fs::canonicalize 群发唤醒宿主机任意已停止 WSL。
            if crate::wsl_gateway::guard_wsl_unc_path_sync(
                raw,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .is_err()
            {
                return None;
            }
            std::fs::canonicalize(raw).ok()
        }

        let registered_projects = controller.registered_local_project_roots().await;
        let context_roots = match context {
            Some(ctx) => crate::preferences::harness_file_roots_with_policy(
                ctx,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
            .unwrap_or_default(),
            None => Vec::new(),
        };
        let (all_known_roots, raw_engine_homes, raw_user_homes) =
            crate::preferences::known_engine_roots_and_homes(&controller.state_dir).await;
        let state_dir = controller.state_dir.clone();
        let include_all_known_roots = context.is_none();

        let scope = tokio::task::spawn_blocking(move || {
            let mut raw_trusted = Vec::new();
            // 仅服务端确认的引擎目录与 `~/.agents` 允许作为链接型 Skill 扫描基址；
            // 绝不将普通业务仓库 `workspace_root` 或 `registered_projects` 纳入，防止仓库内恶意 `skills/*` 链接污染全局信任根。
            let mut raw_skill_bases = Vec::new();
            let mut extra_engine_homes = Vec::new();
            if let Some(ws) = workspace_root {
                raw_trusted.push(ws);
            }
            raw_trusted.extend(registered_projects);
            for ctx_root in context_roots {
                // 将当前会话 context_roots 中除共享 `.agents` 外的引擎配置根同步并入 engine_homes，
                // 防止冷启动自定义 CODEX_HOME / CLAUDE_CONFIG_DIR 被纳入信任根却漏配凭据禁区。
                if !ctx_root
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case(".agents"))
                {
                    extra_engine_homes.push(ctx_root.clone());
                }
                raw_skill_bases.push(ctx_root.clone());
                raw_trusted.push(ctx_root);
            }
            if include_all_known_roots {
                raw_skill_bases.extend(all_known_roots.iter().cloned());
                raw_trusted.extend(all_known_roots);
            }

            let mut trusted_roots = Vec::new();
            for raw in raw_trusted {
                if let Some(canon) = canonicalize_without_waking_stopped_wsl(&raw) {
                    push_unique_root(&mut trusted_roots, canon);
                }
            }
            let mut skill_scan_bases = Vec::new();
            for raw in raw_skill_bases {
                if let Some(canon) = canonicalize_without_waking_stopped_wsl(&raw)
                    && !skill_scan_bases.contains(&canon)
                {
                    skill_scan_bases.push(canon);
                }
            }

            let mut state_dirs = Vec::new();
            let mut staged_roots = Vec::new();
            let mut candidate_state_dirs = vec![state_dir.clone()];
            if let Some(base_dirs) = directories::BaseDirs::new() {
                let home = base_dirs.home_dir();
                candidate_state_dirs.push(home.join(".elves"));
                candidate_state_dirs.push(home.join(".elves-debug"));
            }
            for dir in candidate_state_dirs {
                let staged = dir.join("desktop-input-files");
                if let Some(canon_staged) = canonicalize_without_waking_stopped_wsl(&staged) {
                    push_unique_root(&mut staged_roots, canon_staged);
                }
                if let Some(canon_state) = canonicalize_without_waking_stopped_wsl(&dir) {
                    push_unique_root(&mut state_dirs, canon_state);
                } else if dir.is_absolute() {
                    push_unique_root(&mut state_dirs, dir);
                }
            }

            fn collect_guarded_roots(
                raws: impl IntoIterator<Item = PathBuf>,
            ) -> Vec<NormalizedRoot> {
                let mut out = Vec::new();
                for raw in raws {
                    if let Some(canon) = canonicalize_without_waking_stopped_wsl(&raw) {
                        push_unique_root(&mut out, canon);
                    }
                    if raw.is_absolute() {
                        push_unique_root(&mut out, raw);
                    }
                }
                out
            }

            let engine_homes =
                collect_guarded_roots(raw_engine_homes.into_iter().chain(extra_engine_homes));
            let user_homes = collect_guarded_roots(raw_user_homes);

            let mut scope = RemoteTrustScope {
                trusted_roots,
                state_dirs,
                staged_roots,
                engine_homes,
                user_homes,
            };

            // 在 state_dirs / engine_homes / user_homes 就绪后，再将引擎根与 `~/.agents` 下的直接链接型 Skill 子目录
            // （含 OPT-015 外部 NTFS Junction Skill 及 Antigravity `config/skills`、`antigravity/skills` 下的手工软链 Skill）
            // 纳入信任根，并严禁磁盘根、WSL 根、主目录、引擎根或敏感目录混入。
            for base in skill_scan_bases {
                for rel_skills_dir in ["skills", "config/skills", "antigravity/skills"] {
                    let skills_dir = base.join(rel_skills_dir);
                    if let Ok(entries) = std::fs::read_dir(&skills_dir) {
                        for entry in entries.take(MAX_LINKED_SKILL_ENTRIES).flatten() {
                            let entry_path = entry.path();
                            if std::fs::symlink_metadata(&entry_path)
                                .is_ok_and(|meta| elves_core::is_link_metadata(&meta))
                                && let Ok(canon_skill) = std::fs::canonicalize(&entry_path)
                                && canon_skill.is_dir()
                                && is_safe_linked_skill_target(&scope, &canon_skill)
                            {
                                push_unique_root(&mut scope.trusted_roots, canon_skill);
                            }
                        }
                    }
                }
            }

            scope
        })
        .await
        .unwrap_or_else(|_| RemoteTrustScope {
            trusted_roots: Vec::new(),
            state_dirs: Vec::new(),
            staged_roots: Vec::new(),
            engine_homes: Vec::new(),
            user_homes: Vec::new(),
        });

        Self::Remote(Arc::new(scope))
    }

    /// 校验规范化后的真实物理路径 `candidate` 在锚点 `anchor` 下是否允许访问。
    pub(crate) fn allows_canonical(&self, anchor: &Path, candidate: &Path) -> bool {
        if path_has_git_component(candidate) || !is_allowed_local_or_same_wsl(anchor, candidate) {
            return false;
        }
        let candidate_norm = normalize_slash_path(candidate);
        let lower_name = candidate_norm
            .rsplit('/')
            .next()
            .unwrap_or(candidate_norm.as_str())
            .to_ascii_lowercase();
        if is_always_denied_file_name(&lower_name) {
            return false;
        }
        match self {
            Self::Desktop => true,
            Self::Remote(scope) => {
                if scope.is_remote_sensitive_denied(&candidate_norm) {
                    return false;
                }
                same_canonical_root(anchor, &candidate_norm)
                    || scope.contains_trusted(&candidate_norm)
            }
        }
    }

    /// 校验会话历史/队列已登记的媒体物理路径（图片与视频）是否允许当前设备读取。
    pub(crate) fn allows_canonical_media(&self, candidate: &Path) -> bool {
        if path_has_git_component(candidate) || !crate::canonical_media_path_is_allowed(candidate) {
            return false;
        }
        let candidate_norm = normalize_slash_path(candidate);
        let lower_name = candidate_norm
            .rsplit('/')
            .next()
            .unwrap_or(candidate_norm.as_str())
            .to_ascii_lowercase();
        if is_always_denied_file_name(&lower_name) {
            return false;
        }
        match self {
            Self::Desktop => true,
            Self::Remote(scope) => {
                !scope.is_remote_sensitive_denied(&candidate_norm)
                    && scope.contains_trusted(&candidate_norm)
            }
        }
    }

    /// 判断当前工作区根是否与任一 Elves 状态目录（含自定义 `--state-dir`）互为包含关系。
    /// 命中时在远程索引检索与 `paths-exist` 热路径中跳过敏感文件名预筛，强制逐项校验完整词法禁区。
    pub(crate) fn root_overlaps_state_dir(&self, root: &Path) -> bool {
        let Self::Remote(scope) = self else {
            return false;
        };
        let root_norm = normalize_slash_path(root);
        let root_matcher = NormalizedRoot::from_canonical(root);
        scope.state_dirs.iter().any(|dir| {
            dir.contains_normalized(&root_norm) || root_matcher.contains_normalized(&dir.prefix)
        })
    }

    /// 在目标尚未落盘（`canonicalize` 返回 `NotFound`）或目录遍历常规项时做词法级敏感路径预拦截。
    pub(crate) fn denies_lexical_target(&self, root: &Path, relative: &str) -> bool {
        self.denies_lexical_path(&root.join(relative))
    }

    pub(crate) fn denies_lexical_path(&self, full_path: &Path) -> bool {
        let norm = normalize_slash_path(full_path);
        let lower_name = norm
            .rsplit('/')
            .next()
            .unwrap_or(norm.as_str())
            .to_ascii_lowercase();
        if is_always_denied_file_name(&lower_name) {
            return true;
        }
        match self {
            Self::Desktop => false,
            Self::Remote(scope) => scope.is_remote_sensitive_denied(&norm),
        }
    }
}

/// 读取当前线程绑定的 `PathAccessPolicy`（未绑定时如后台工作区索引扫描或纯格式单测，按本机范围仍硬禁 `oauth_creds.json`）。
pub(super) fn current_thread_policy() -> PathAccessPolicy {
    ACTIVE_PATH_POLICY.with(|slot| slot.borrow().clone().unwrap_or(PathAccessPolicy::Desktop))
}

pub(super) fn current_policy_allows_canonical(anchor: &Path, candidate: &Path) -> bool {
    current_thread_policy().allows_canonical(anchor, candidate)
}

pub(super) fn current_policy_denies_lexical_target(root: &Path, relative: &str) -> bool {
    current_thread_policy().denies_lexical_target(root, relative)
}

pub(super) fn current_policy_denies_lexical_path(full_path: &Path) -> bool {
    current_thread_policy().denies_lexical_path(full_path)
}

/// 判断工作区相对路径是否可能命中敏感凭据文件名（供 `WorkspaceSnapshot` 内存热快照短路绕开并回退权威磁盘检查）。
pub(super) fn is_potentially_sensitive_relative(relative: &str) -> bool {
    let lower = relative.replace('\\', "/").to_ascii_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or(lower.as_str());
    is_always_denied_file_name(file_name)
        || is_remote_denied_secret_file_name(file_name)
        || file_name.starts_with(".claude.json.backup")
        || file_name == ".env"
        || file_name.starts_with(".env.")
        || matches!(
            file_name,
            "auth.json"
                | "credentials.json"
                | "config.toml"
                | "settings.json"
                | "settings.local.json"
                | "mcp_config.json"
                | "google_accounts.json"
                | "app_storage.json"
                | ".claude.json"
                | ".npmrc"
                | ".pypirc"
                | "remote-access-key.json"
                | "remote-access-devices.json"
                | "harness.db"
        )
        || [
            ".elves",
            ".elves-debug",
            ".ssh",
            ".aws",
            ".gnupg",
            ".kube",
            ".azure",
            ".config/gh",
            ".config/gcloud",
            ".config/antigravity",
        ]
        .iter()
        .any(|seg| contains_dir_segment(&lower, seg))
}

fn collapse_lexical_segments(tail: &str, clamped: bool) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for seg in tail.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            } else if clamped {
                continue;
            }
            if !clamped {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    parts.join("/")
}

fn normalize_slash_path(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let (normalized, wsl_unc) = strip_extended_and_parse_wsl_unc(&raw);
    // 统一折叠 Windows 下 `\\wsl$\<Distro>`、`\\wsl.localhost\<Distro>` 与扩展 UNC 别名及发行版名大小写，
    // 并词法折叠连续 `//`、中间 `/./` 与普通 `..` 段，同时保留 Linux 子路径的大小写敏感语义，
    // 防止借 UNC 别名或未规范化词法段绕过自定义引擎目录凭据禁区。
    if let Some((distro, tail)) = wsl_unc {
        let distro_lower = distro.to_ascii_lowercase();
        let collapsed = collapse_lexical_segments(&tail, true);
        if collapsed.is_empty() {
            return format!("//wsl.localhost/{distro_lower}");
        }
        return format!("//wsl.localhost/{distro_lower}/{collapsed}");
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/')
    {
        let drive = &normalized[..2];
        let tail = normalized.get(3..).unwrap_or("");
        let collapsed = collapse_lexical_segments(tail, true);
        return if collapsed.is_empty() {
            format!("{drive}/")
        } else {
            format!("{drive}/{collapsed}")
        };
    }
    if let Some(unc_rest) = normalized.strip_prefix("//") {
        let mut parts = unc_rest.split('/').filter(|s| !s.is_empty());
        if let (Some(server), Some(share)) = (parts.next(), parts.next()) {
            let rest: Vec<&str> = parts.collect();
            let collapsed = collapse_lexical_segments(&rest.join("/"), true);
            return if collapsed.is_empty() {
                format!("//{server}/{share}")
            } else {
                format!("//{server}/{share}/{collapsed}")
            };
        }
        return trim_non_root_trailing_slashes(&normalized);
    }
    if let Some(abs_tail) = normalized.strip_prefix('/') {
        let collapsed = collapse_lexical_segments(abs_tail, true);
        return if collapsed.is_empty() {
            "/".to_owned()
        } else {
            format!("/{collapsed}")
        };
    }
    collapse_lexical_segments(&normalized, false)
}

fn trim_non_root_trailing_slashes(raw: &str) -> String {
    let mut out = raw.to_owned();
    while out.len() > 1 && out.ends_with('/') {
        // 保留 Windows 盘符根 `C:/` 的末尾斜杠。
        if out.len() == 3
            && out.as_bytes()[0].is_ascii_alphabetic()
            && out.as_bytes()[1] == b':'
            && out.as_bytes()[2] == b'/'
        {
            break;
        }
        out.pop();
    }
    out
}

fn same_canonical_root(anchor: &Path, candidate_norm: &str) -> bool {
    if NormalizedRoot::from_canonical(anchor).contains_normalized(candidate_norm) {
        return true;
    }
    std::fs::canonicalize(anchor).is_ok_and(|canon| {
        NormalizedRoot::from_canonical(&canon).contains_normalized(candidate_norm)
    })
}

fn is_safe_linked_skill_target(scope: &RemoteTrustScope, canon_skill: &Path) -> bool {
    let norm_skill = normalize_slash_path(canon_skill);
    if norm_skill.is_empty() || norm_skill == "/" {
        return false;
    }
    // 拒绝 Windows 盘符根（如 `C:/`）进入受信任物理根集合。
    let bytes = norm_skill.as_bytes();
    if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        return false;
    }
    // 拒绝 WSL 发行版根（`//wsl.localhost/<distro>` 或尾斜杠形式）。
    let raw = canon_skill.to_string_lossy();
    if let (_, Some((_, tail))) = strip_extended_and_parse_wsl_unc(&raw)
        && tail.trim_matches('/').is_empty()
    {
        return false;
    }
    let skill_root = NormalizedRoot::from_canonical(canon_skill);
    if skill_root.prefix.is_empty() {
        return false;
    }
    // 拒绝链接目标等于或覆盖用户主目录、引擎配置根，或与 Elves 状态目录重叠，或自身命中敏感禁区。
    if scope
        .user_homes
        .iter()
        .chain(scope.engine_homes.iter())
        .any(|home| skill_root.contains_normalized(&home.prefix))
    {
        return false;
    }
    if scope.state_dirs.iter().any(|dir| {
        dir.contains_normalized(&norm_skill) || skill_root.contains_normalized(&dir.prefix)
    }) {
        return false;
    }
    !scope.is_remote_sensitive_denied(&norm_skill)
}

fn push_unique_root(list: &mut Vec<NormalizedRoot>, canonical: PathBuf) {
    let root = NormalizedRoot::from_canonical(&canonical);
    if root.prefix.is_empty() {
        return;
    }
    if !list.iter().any(|existing| {
        existing.prefix == root.prefix && existing.case_insensitive == root.case_insensitive
    }) {
        list.push(root);
    }
}

fn is_always_denied_file_name(lower_file_name: &str) -> bool {
    lower_file_name == "oauth_creds.json"
}

fn is_remote_denied_secret_file_name(lower_file_name: &str) -> bool {
    lower_file_name.starts_with(".credentials")
        || matches!(
            lower_file_name,
            ".git-credentials" | ".netrc" | "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa"
        )
}

fn is_engine_root_sensitive_rel(lower_rel: &str) -> bool {
    lower_rel == ".env"
        || lower_rel.starts_with(".env.")
        || matches!(
            lower_rel,
            "auth.json"
                | "config/auth.json"
                | "antigravity/auth.json"
                | "credentials.json"
                | "config.toml"
                | "settings.json"
                | "settings.local.json"
                | "mcp_config.json"
                | "config/mcp_config.json"
                | "google_accounts.json"
                | "oauth_creds.json"
                | ".claude.json"
        )
}

fn is_user_home_sensitive_rel(lower_rel: &str) -> bool {
    lower_rel == ".claude.json"
        || lower_rel.starts_with(".claude.json.backup")
        || matches!(
            lower_rel,
            ".npmrc"
                | ".pypirc"
                | ".claude/settings.json"
                | ".claude/settings.local.json"
                | ".config/antigravity/app_storage.json"
        )
}

fn contains_dir_segment(lower_slash_path: &str, segment: &str) -> bool {
    let needle_mid = format!("/{segment}/");
    let needle_end = format!("/{segment}");
    let needle_start = format!("{segment}/");
    lower_slash_path == segment
        || lower_slash_path.contains(&needle_mid)
        || lower_slash_path.ends_with(&needle_end)
        || lower_slash_path.starts_with(&needle_start)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_normalized_root_never_matches_any_path() {
        for raw in ["", "."] {
            let root = NormalizedRoot::from_canonical(Path::new(raw));
            assert!(!root.contains_normalized("/etc/passwd"), "raw={raw}");
            assert!(
                !root.contains_normalized("//wsl.localhost/ubuntu/home/a"),
                "raw={raw}"
            );
            assert!(root.relative_subpath_lower("/.env").is_none(), "raw={raw}");
        }
    }

    #[test]
    fn linked_skill_target_guard_rejects_drive_posix_wsl_and_home_roots() {
        let scope = RemoteTrustScope {
            trusted_roots: Vec::new(),
            state_dirs: vec![NormalizedRoot::from_canonical(Path::new(
                "/home/alice/.elves",
            ))],
            staged_roots: Vec::new(),
            engine_homes: vec![NormalizedRoot::from_canonical(Path::new(
                "/home/alice/.claude",
            ))],
            user_homes: vec![NormalizedRoot::from_canonical(Path::new("/home/alice"))],
        };
        for denied in [
            "/",
            "C:/",
            r"C:\",
            r"\\wsl.localhost\Ubuntu",
            r"\\wsl$\Ubuntu\",
            "/home/alice",
            "/home",
            "/home/alice/.claude",
            "/home/alice/.elves",
            "/home/alice/.ssh",
        ] {
            assert!(
                !is_safe_linked_skill_target(&scope, Path::new(denied)),
                "受保护或过宽目录不得作为链接 Skill 信任根: {denied}"
            );
        }
        assert!(is_safe_linked_skill_target(
            &scope,
            Path::new("/opt/external-skills/demo-skill")
        ));
    }
}
