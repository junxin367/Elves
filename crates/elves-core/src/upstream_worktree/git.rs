use std::ffi::OsString;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::types::{
    GitOutput, UpstreamWorktreeCode, UpstreamWorktreeError, UpstreamWorktreeRequest,
    UpstreamWorktreeResult, UpstreamWorktreeSourceRequest,
};
use crate::process::hidden_command;

pub fn validate_branch_name(branch: &str) -> UpstreamWorktreeResult<()> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') || branch.contains('\\') {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::BranchInvalid,
            format!("Invalid branch name: {branch}"),
        ));
    }

    let output = hidden_command("git")
        .args(["check-ref-format", "--branch", branch])
        .output()
        .map_err(|_| {
            UpstreamWorktreeError::new(UpstreamWorktreeCode::GitMissing, "Git is not available")
        })?;

    if output.status.success() {
        Ok(())
    } else {
        Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::BranchInvalid,
            format!("Invalid branch name: {branch}"),
        ))
    }
}

pub fn validate_base_branch(base_branch: &str) -> UpstreamWorktreeResult<()> {
    validate_branch_name(base_branch).map_err(|error| {
        if error.code == UpstreamWorktreeCode::GitMissing {
            return error;
        }
        UpstreamWorktreeError::new(
            UpstreamWorktreeCode::BaseBranchMissing,
            format!("Invalid base branch: {base_branch}"),
        )
    })
}

pub fn source_ref(remote: &str, base_branch: &str) -> String {
    format!("{}/{}", remote.trim(), base_branch.trim())
}

pub(crate) fn qualified_remote_ref(remote: &str, base_branch: &str) -> String {
    format!("refs/remotes/{}/{}", remote.trim(), base_branch.trim())
}

pub(crate) fn string_field(payload: &Value, key: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

#[derive(Debug)]
pub(super) struct VerifiedSourceRef {
    pub(super) display_source_ref: String,
    pub(super) qualified_source_ref: String,
    pub(super) source_head: String,
}

pub(super) fn ensure_remote_exists(remotes: &[String], remote: &str) -> UpstreamWorktreeResult<()> {
    if remotes.iter().any(|candidate| candidate == remote) {
        Ok(())
    } else {
        Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::RemoteMissing,
            format!("Remote does not exist: {remote}"),
        ))
    }
}

pub(super) fn resolve_verified_source_ref(
    remote: &str,
    base_branch: &str,
    should_fetch: bool,
    fetch: impl FnOnce() -> UpstreamWorktreeResult<()>,
    verify_ref: impl FnOnce(&str) -> UpstreamWorktreeResult<String>,
) -> UpstreamWorktreeResult<VerifiedSourceRef> {
    if should_fetch {
        fetch()?;
    }
    let display_source_ref = source_ref(remote, base_branch);
    let qualified_source_ref = qualified_remote_ref(remote, base_branch);
    let source_head = verify_ref(&qualified_source_ref)?;
    Ok(VerifiedSourceRef {
        display_source_ref,
        qualified_source_ref,
        source_head,
    })
}

fn parse_payload_repo_target(payload: &Value) -> UpstreamWorktreeResult<(PathBuf, String)> {
    let repo_path = string_field(payload, "repoPath");
    let project_id = string_field(payload, "projectId");
    if repo_path.is_empty() && project_id.is_empty() {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::NotGitRepo,
            "Repository path is required",
        ));
    }
    Ok((PathBuf::from(repo_path), project_id))
}

fn parse_payload_source_options(payload: &Value) -> UpstreamWorktreeResult<(String, String, bool)> {
    let remote = string_field(payload, "remote");
    let base_branch = string_field(payload, "baseBranch");
    let fetch = payload
        .get("fetch")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    validate_base_branch(&base_branch)?;
    if remote.is_empty() || remote.starts_with('-') || remote.contains('/') || remote.contains('\\')
    {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::RemoteMissing,
            "Remote is required",
        ));
    }
    Ok((remote, base_branch, fetch))
}

pub(crate) fn request_from_payload(
    payload: &Value,
) -> UpstreamWorktreeResult<UpstreamWorktreeRequest> {
    let (repo_path, project_id) = parse_payload_repo_target(payload)?;
    let branch_name = string_field(payload, "branchName");
    let worktree_path = string_field(payload, "worktreePath");
    if worktree_path.is_empty() {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::PathExists,
            "Worktree path is required",
        ));
    }
    validate_branch_name(&branch_name)?;
    let (remote, base_branch, fetch) = parse_payload_source_options(payload)?;

    Ok(UpstreamWorktreeRequest {
        repo_path,
        project_id,
        branch_name,
        worktree_path: PathBuf::from(worktree_path),
        remote,
        base_branch,
        fetch,
    })
}

pub(crate) fn source_request_from_payload(
    payload: &Value,
) -> UpstreamWorktreeResult<UpstreamWorktreeSourceRequest> {
    let (repo_path, project_id) = parse_payload_repo_target(payload)?;
    let (remote, base_branch, fetch) = parse_payload_source_options(payload)?;

    Ok(UpstreamWorktreeSourceRequest {
        repo_path,
        project_id,
        remote,
        base_branch,
        fetch,
    })
}

pub(crate) fn git_output(args: Vec<OsString>) -> Result<GitOutput, std::io::Error> {
    let output = hidden_command("git").args(args).output()?;
    Ok(GitOutput {
        status_success: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
    })
}

pub(crate) fn git_in_repo(repo: &Path, args: &[&str]) -> Result<GitOutput, std::io::Error> {
    let mut command_args = vec![OsString::from("-C"), repo.as_os_str().to_os_string()];
    command_args.extend(args.iter().map(OsString::from));
    git_output(command_args)
}

pub(crate) fn failed_response(error: UpstreamWorktreeError) -> Value {
    error.to_value()
}

fn git_available() -> bool {
    hidden_command("git")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

pub fn status_response() -> Value {
    let git_available = git_available();
    json!({
        "status": if git_available { "ok" } else { "failed" },
        "feature": "upstream-worktree",
        "gitAvailable": git_available,
        "platformSupported": true,
    })
}

pub(crate) fn repo_root(repo_path: &Path) -> UpstreamWorktreeResult<PathBuf> {
    let output = git_in_repo(repo_path, &["rev-parse", "--show-toplevel"]).map_err(|_| {
        UpstreamWorktreeError::new(UpstreamWorktreeCode::GitMissing, "Git is not available")
    })?;
    if !output.status_success || output.stdout.is_empty() {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::NotGitRepo,
            "Path is not inside a Git repository",
        ));
    }
    Ok(PathBuf::from(output.stdout))
}

pub(crate) fn current_branch(repo_root: &Path) -> String {
    git_in_repo(repo_root, &["branch", "--show-current"])
        .ok()
        .filter(|output| output.status_success)
        .map(|output| output.stdout)
        .filter(|branch| !branch.is_empty())
        .unwrap_or_default()
}

pub(crate) fn remote_names(repo_root: &Path) -> UpstreamWorktreeResult<Vec<String>> {
    let output = git_in_repo(repo_root, &["remote"]).map_err(|_| {
        UpstreamWorktreeError::new(UpstreamWorktreeCode::GitMissing, "Git is not available")
    })?;
    if !output.status_success {
        return Err(UpstreamWorktreeError::new(
            UpstreamWorktreeCode::RemoteMissing,
            "Cannot read Git remotes",
        ));
    }
    Ok(output
        .stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_remote_exists_table() {
        let remotes = vec!["origin".to_string(), "upstream".to_string()];
        for (name, list, target, expected) in [
            (
                "matches_exact_remote",
                remotes.as_slice(),
                "upstream",
                Ok(()),
            ),
            (
                "case_sensitive_mismatch",
                remotes.as_slice(),
                "Upstream",
                Err((
                    UpstreamWorktreeCode::RemoteMissing,
                    "Remote does not exist: Upstream",
                )),
            ),
            (
                "missing_from_empty_list",
                &[][..],
                "origin",
                Err((
                    UpstreamWorktreeCode::RemoteMissing,
                    "Remote does not exist: origin",
                )),
            ),
        ] {
            let actual = ensure_remote_exists(list, target);
            match expected {
                Ok(()) => assert!(actual.is_ok(), "{name}"),
                Err((code, message)) => {
                    let error = actual.expect_err(name);
                    assert_eq!(error.code, code, "{name}");
                    assert_eq!(error.message, message, "{name}");
                }
            }
        }
    }

    #[test]
    fn payload_request_parsing_table() {
        for (name, payload, expected_request_err, expected_source_err) in [
            (
                "missing_repo_and_project_short_circuits_first",
                json!({"worktreePath": "", "branchName": "-bad", "baseBranch": "-bad", "remote": ""}),
                Some((
                    UpstreamWorktreeCode::NotGitRepo,
                    "Repository path is required",
                )),
                Some((
                    UpstreamWorktreeCode::NotGitRepo,
                    "Repository path is required",
                )),
            ),
            (
                "missing_worktree_path_short_circuits_before_branch_and_base",
                json!({"repoPath": "/repo", "worktreePath": "", "branchName": "-bad", "baseBranch": "-bad", "remote": ""}),
                Some((
                    UpstreamWorktreeCode::PathExists,
                    "Worktree path is required",
                )),
                Some((
                    UpstreamWorktreeCode::BaseBranchMissing,
                    "Invalid base branch: -bad",
                )),
            ),
            (
                "invalid_branch_short_circuits_before_base_branch",
                json!({"repoPath": "/repo", "worktreePath": "/wt", "branchName": "-bad", "baseBranch": "-base", "remote": ""}),
                Some((
                    UpstreamWorktreeCode::BranchInvalid,
                    "Invalid branch name: -bad",
                )),
                Some((
                    UpstreamWorktreeCode::BaseBranchMissing,
                    "Invalid base branch: -base",
                )),
            ),
            (
                "invalid_base_branch_short_circuits_before_remote",
                json!({"repoPath": "/repo", "worktreePath": "/wt", "branchName": "feat/ok", "baseBranch": "-base", "remote": "-rem"}),
                Some((
                    UpstreamWorktreeCode::BaseBranchMissing,
                    "Invalid base branch: -base",
                )),
                Some((
                    UpstreamWorktreeCode::BaseBranchMissing,
                    "Invalid base branch: -base",
                )),
            ),
            (
                "invalid_remote_rejected_after_valid_branches",
                json!({"projectId": "proj-1", "worktreePath": "/wt", "branchName": "feat/ok", "baseBranch": "main", "remote": "a/b"}),
                Some((UpstreamWorktreeCode::RemoteMissing, "Remote is required")),
                Some((UpstreamWorktreeCode::RemoteMissing, "Remote is required")),
            ),
            (
                "valid_payload_defaults_fetch_to_true",
                json!({"repoPath": "/repo", "worktreePath": "/wt", "branchName": "feat/ok", "baseBranch": "main", "remote": "upstream"}),
                None,
                None,
            ),
            (
                "valid_payload_respects_fetch_false",
                json!({"projectId": "proj-1", "worktreePath": "/wt", "branchName": "feat/ok", "baseBranch": "main", "remote": "origin", "fetch": false}),
                None,
                None,
            ),
        ] {
            match expected_request_err {
                Some((code, message)) => {
                    let error = request_from_payload(&payload).expect_err(name);
                    assert_eq!(error.code, code, "{name} request");
                    assert_eq!(error.message, message, "{name} request");
                }
                None => {
                    let req = request_from_payload(&payload).expect(name);
                    let expected_fetch = payload
                        .get("fetch")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    assert_eq!(req.fetch, expected_fetch, "{name} request fetch");
                }
            }
            match expected_source_err {
                Some((code, message)) => {
                    let error = source_request_from_payload(&payload).expect_err(name);
                    assert_eq!(error.code, code, "{name} source");
                    assert_eq!(error.message, message, "{name} source");
                }
                None => {
                    let req = source_request_from_payload(&payload).expect(name);
                    let expected_fetch = payload
                        .get("fetch")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    assert_eq!(req.fetch, expected_fetch, "{name} source fetch");
                }
            }
        }
    }

    #[test]
    fn resolve_verified_source_ref_table() {
        for (name, should_fetch, fetch_ok, verify_ok, expect_fetch_called, expect_verify_called) in [
            ("fetches_then_verifies", true, true, true, true, true),
            ("skips_fetch_when_disabled", false, false, true, false, true),
            (
                "short_circuits_when_fetch_fails",
                true,
                false,
                true,
                true,
                false,
            ),
            ("propagates_verify_error", false, true, false, false, true),
        ] {
            let mut fetch_called = false;
            let mut verify_called = false;
            let mut verified_arg = String::new();
            let result = resolve_verified_source_ref(
                " upstream ",
                " main ",
                should_fetch,
                || {
                    fetch_called = true;
                    if fetch_ok {
                        Ok(())
                    } else {
                        Err(UpstreamWorktreeError::new(
                            UpstreamWorktreeCode::FetchFailed,
                            "fetch failed",
                        ))
                    }
                },
                |qualified| {
                    verify_called = true;
                    verified_arg = qualified.to_string();
                    if verify_ok {
                        Ok("abc123".to_string())
                    } else {
                        Err(UpstreamWorktreeError::new(
                            UpstreamWorktreeCode::BaseBranchMissing,
                            "missing",
                        ))
                    }
                },
            );
            assert_eq!(fetch_called, expect_fetch_called, "{name}");
            assert_eq!(verify_called, expect_verify_called, "{name}");
            if expect_verify_called {
                assert_eq!(verified_arg, "refs/remotes/upstream/main", "{name}");
            }
            match (should_fetch && !fetch_ok, !verify_ok) {
                (true, _) => {
                    assert_eq!(
                        result.expect_err(name).code,
                        UpstreamWorktreeCode::FetchFailed,
                        "{name}"
                    );
                }
                (false, true) => {
                    assert_eq!(
                        result.expect_err(name).code,
                        UpstreamWorktreeCode::BaseBranchMissing,
                        "{name}"
                    );
                }
                (false, false) => {
                    let resolved = result.expect(name);
                    assert_eq!(resolved.display_source_ref, "upstream/main", "{name}");
                    assert_eq!(
                        resolved.qualified_source_ref, "refs/remotes/upstream/main",
                        "{name}"
                    );
                    assert_eq!(resolved.source_head, "abc123", "{name}");
                }
            }
        }
    }
}
