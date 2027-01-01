use super::*;
use fs_policy::ResolvedWorkspacePath;
use std::fs::OpenOptions;

#[test]
#[cfg(windows)]
fn wsl_session_file_references_share_project_boundary_and_reject_escapes() {
    let root = Path::new(r"\\wsl.localhost\Ubuntu\home\alice\repo");
    for requested in [
        "/home/alice/repo/src/main.rs",
        r"\\wsl$\Ubuntu\home\alice\repo\src\main.rs",
        r"\\?\UNC\wsl.localhost\Ubuntu\home\alice\repo\src\main.rs",
        "src/main.rs",
    ] {
        assert_eq!(
            project_relative_path(root, requested, false).unwrap(),
            "src/main.rs"
        );
    }
    for outside in [
        "/home/alice/repo-other/key",
        "/home/alice/repo/../key",
        r"\\wsl$\Other\home\alice\repo\key",
        "src/../../key",
    ] {
        assert!(
            project_relative_path(root, outside, false).is_err(),
            "{outside}"
        );
    }
    assert_eq!(
        project_relative_path(Path::new(r"E:\repo"), "/mnt/e/repo/README.md", false).unwrap(),
        "README.md"
    );
    assert!(workspace_root_matches(&root.join("src"), root));
    assert!(!workspace_root_matches(
        Path::new(r"\\wsl.localhost\Other\home\alice\repo"),
        root
    ));
}

fn fixture_dir() -> tempfile::TempDir {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&root).unwrap();
    tempfile::Builder::new()
        .prefix("remote-workspace-")
        .tempdir_in(root)
        .unwrap()
}

#[test]
fn harness_file_access_reads_config_and_shared_skills_with_bounded_roots() {
    let fixture = fixture_dir();
    let home = std::fs::canonicalize(fixture.path()).unwrap();
    let roots = [home.join(".codex"), home.join(".agents")];
    std::fs::create_dir_all(roots[0].join("plugins/example")).unwrap();
    std::fs::create_dir_all(roots[1].join("skills/example")).unwrap();
    for (root, path, text) in [
        (&roots[0], "config.toml", "model = \"fixture-model\"\n"),
        (&roots[0], "AGENTS.md", "全局指令"),
        (&roots[0], "plugins/example/README.md", "插件说明"),
        (&roots[1], "skills/example/SKILL.md", "共享 Skill"),
    ] {
        std::fs::write(root.join(path), text).unwrap();
        let requested = elves_core::strip_verbatim_prefix(&root.join(path), false)
            .to_string_lossy()
            .replace('\\', "/");
        let (resolved, relative) = harness_file_target(&roots, &requested).unwrap();
        assert_eq!(relative, path);
        let result = project_file_content(&resolved, &relative).unwrap();
        assert_eq!(result["kind"], "text");
        assert_eq!(result["text"], text);
        assert_eq!(
            result["root"],
            elves_core::strip_verbatim_prefix(root, false)
                .to_string_lossy()
                .replace('\\', "/")
        );
        assert_eq!(
            local_browser_file_url(&resolved, &relative).unwrap(),
            reqwest::Url::from_file_path(root.join(path)).unwrap()
        );
    }
    for outside in [
        home.join("private.txt"),
        home.join(".codex-other/config.toml"),
        home.join(".claude/settings.json"),
        roots[0].join("../private.txt"),
        roots[0].join("plugins/../../private.txt"),
        roots[0].join(".git/config"),
        roots[0].join("config.toml:stream"),
    ] {
        assert!(
            harness_file_target(
                &roots,
                &elves_core::strip_verbatim_prefix(&outside, false)
                    .to_string_lossy()
                    .replace('\\', "/"),
            )
            .is_err(),
            "{outside:?}"
        );
    }
}

#[test]
fn local_unrestricted_target_reads_outside_files_but_keeps_path_safety_rules() {
    // 用户要求（2026-12-06）：本机客户端可查看项目与引擎目录之外的本机文件，仍保留路径安全约束。
    let project = fixture_dir();
    let project_root = std::fs::canonicalize(project.path()).unwrap();
    let outside = fixture_dir();
    let outside_root = std::fs::canonicalize(outside.path()).unwrap();
    std::fs::create_dir_all(outside_root.join("docs/sub")).unwrap();
    std::fs::create_dir_all(outside_root.join(".git")).unwrap();
    std::fs::write(outside_root.join("docs/note.md"), "项目外的说明").unwrap();
    std::fs::write(outside_root.join(".git/config"), "[core]").unwrap();
    let requested = elves_core::strip_verbatim_prefix(&outside_root.join("docs/note.md"), false)
        .to_string_lossy()
        .replace('\\', "/");
    let (root, relative) = local_unrestricted_target(&project_root, &requested).unwrap();
    assert_eq!(relative, "note.md");
    assert_eq!(
        elves_core::strip_verbatim_prefix(&root, false)
            .to_string_lossy()
            .replace('\\', "/"),
        elves_core::strip_verbatim_prefix(&outside_root.join("docs"), false)
            .to_string_lossy()
            .replace('\\', "/")
    );
    let content = project_file_content(&root, &relative).unwrap();
    assert_eq!(content["kind"], "text");
    assert_eq!(content["text"], "项目外的说明");
    assert_eq!(
        local_browser_file_url(&root, &relative).unwrap(),
        reqwest::Url::from_file_path(outside_root.join("docs/note.md")).unwrap()
    );
    // 目录同样可以预览，下一级沿用同一规则。
    let (dir_root, dir_name) = local_unrestricted_target(
        &project_root,
        &elves_core::strip_verbatim_prefix(&outside_root.join("docs/sub"), false)
            .to_string_lossy()
            .replace('\\', "/"),
    )
    .unwrap();
    assert_eq!(dir_name, "sub");
    assert_eq!(
        project_directory_preview(&dir_root, &dir_name)
            .unwrap()
            .unwrap()["kind"],
        "directory"
    );

    let drive_root = if cfg!(windows) { "C:/" } else { "/" };
    let rejected = [
        // 路径穿越、.git 内部文件、NTFS 备用数据流。
        (
            format!(
                "{}/docs/../docs/note.md",
                elves_core::strip_verbatim_prefix(&outside_root, false)
                    .to_string_lossy()
                    .replace('\\', "/")
            ),
            400,
        ),
        (
            elves_core::strip_verbatim_prefix(&outside_root.join(".git/config"), false)
                .to_string_lossy()
                .replace('\\', "/"),
            403,
        ),
        (format!("{}:stream", requested), 400),
        // 不能指定磁盘根目录本身，相对路径和“当前盘相对”写法不属于外部绝对路径。
        (drive_root.to_owned(), 400),
        ("relative/file.md".to_owned(), 403),
        ("C:config.toml".to_owned(), 403),
        // 网络路径在访问磁盘前直接拒绝。
        ("//server/share/secret.txt".to_owned(), 403),
    ];
    for (path, code) in rejected {
        let error = local_unrestricted_target(&project_root, &path).unwrap_err();
        assert_eq!(error.status_code(), code, "{path}");
    }
    if cfg!(windows) {
        // Windows 上无盘符的 /xxx 会被系统当成当前盘根目录，不能当作本机路径。
        assert_eq!(
            local_unrestricted_target(&project_root, "/etc/hosts")
                .unwrap_err()
                .status_code(),
            403
        );
    }
    assert_eq!(
        local_unrestricted_target(
            &project_root,
            &elves_core::strip_verbatim_prefix(&outside_root.join("missing/none.md"), false)
                .to_string_lossy()
                .replace('\\', "/"),
        )
        .unwrap_err()
        .status_code(),
        404
    );
}

#[tokio::test]
async fn outside_project_files_are_readable_only_by_the_local_desktop_client() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let outside = fixture_dir();
    let outside_root = std::fs::canonicalize(outside.path()).unwrap();
    std::fs::write(outside_root.join("secret.txt"), "本机文件").unwrap();
    let requested = elves_core::strip_verbatim_prefix(&outside_root.join("secret.txt"), false)
        .to_string_lossy()
        .replace('\\', "/");
    // 远程设备（网页、PWA、Android）仍只能访问项目与所属引擎目录。
    let remote = resolve_file_target_with_base(
        repo.root.clone(),
        &json!({}),
        &requested,
        false,
        PathBase::WorkspaceRoot,
        &repo.authorization,
    )
    .await
    .unwrap_err();
    assert_eq!(remote.status_code(), 403);
    assert_eq!(remote.message, "只能查看当前会话项目或所属引擎目录内的文件");
    // 本机 Elves 客户端不再受此限制。
    let desktop = super::super::tests::desktop_authorization(repo.authorization.clone()).await;
    let (root, relative) = resolve_file_target_with_base(
        repo.root.clone(),
        &json!({}),
        &requested,
        false,
        PathBase::WorkspaceRoot,
        &desktop,
    )
    .await
    .unwrap();
    assert_eq!(relative, "secret.txt");
    assert_eq!(
        project_file_content(&root, &relative).unwrap()["text"],
        "本机文件"
    );
    // 项目内文件仍按原规则解析，不受兜底影响；目录列表仍以项目为根。
    std::fs::write(repo.root.join("inside.txt"), "项目内").unwrap();
    let (inside_root, inside) = resolve_file_target_with_base(
        repo.root.clone(),
        &json!({}),
        "inside.txt",
        false,
        PathBase::WorkspaceRoot,
        &desktop,
    )
    .await
    .unwrap();
    assert_eq!(
        (inside_root, inside.as_str()),
        (repo.root.clone(), "inside.txt")
    );
    let listing = resolve_file_target_with_base(
        repo.root.clone(),
        &json!({}),
        &requested,
        true,
        PathBase::WorkspaceRoot,
        &desktop,
    )
    .await
    .unwrap_err();
    assert_eq!(listing.status_code(), 403);
}

#[test]
fn paths_exist_confirms_outside_files_only_for_the_local_desktop_client() {
    let project = fixture_dir();
    let project_root = std::fs::canonicalize(project.path()).unwrap();
    let outside = fixture_dir();
    let outside_root = std::fs::canonicalize(outside.path()).unwrap();
    std::fs::write(outside_root.join("note.md"), "x").unwrap();
    let existing = elves_core::strip_verbatim_prefix(&outside_root.join("note.md"), false)
        .to_string_lossy()
        .replace('\\', "/");
    let missing = elves_core::strip_verbatim_prefix(&outside_root.join("missing.md"), false)
        .to_string_lossy()
        .replace('\\', "/");
    let evaluate = |local: bool| {
        let (classified, needs) = classify_paths_exist_targets(
            &project_root,
            &project_root,
            vec![existing.clone(), missing.clone()],
            PathBase::WorkspaceRoot,
        );
        assert!(needs);
        evaluate_paths_exist_batch(
            &project_root,
            Vec::new(),
            classified,
            local,
            &AtomicBool::new(false),
            Instant::now() + PATHS_EXIST_TIMEOUT,
        )
        .unwrap()
    };
    let remote = evaluate(false);
    assert_eq!(remote[&existing], json!(false));
    let local = evaluate(true);
    assert_eq!(
        local[&existing],
        json!(true),
        "本机客户端可确认项目外文件存在"
    );
    assert_eq!(local[&missing], json!(false));
}

struct WorkspaceTestBridge {
    cwd: PathBuf,
}

#[async_trait::async_trait]
impl super::super::TestRemoteBackend for WorkspaceTestBridge {
    async fn call(&self, action: &str, mut payload: Value) -> anyhow::Result<Value> {
        anyhow::ensure!(action == "workspaceContext", "此测试仅解析工作目录");
        payload["ok"] = json!(true);
        payload["hostId"] = json!("local");
        payload["cwd"] = json!(self.cwd);
        Ok(payload)
    }
}

async fn fixture_repo() -> (tempfile::TempDir, tempfile::TempDir, Repository) {
    fixture_repo_in(fixture_dir(), true).await
}

async fn fixture_repo_in(
    fixture: tempfile::TempDir,
    initialize_git: bool,
) -> (tempfile::TempDir, tempfile::TempDir, Repository) {
    use super::super::{Device, HarnessController, RemoteAccessSettings};
    use elves_core::{now_ms, sha256_hex};
    use std::sync::Arc;
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    if initialize_git {
        assert!(
            git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
                .await
                .unwrap()
                .success
        );
    }
    let state = fixture_dir();
    crate::tests::install_test_access_key(state.path());
    // 这些回归测试已授权设备的文件读取，使用合法的无明文旧格式密钥记录。
    // 避免并行夹具反复淘汰单条 KDF 缓存导致授权过期；密钥校验由 credentials 测试覆盖。
    let key_path = state.path().join("remote-access-key.json");
    let mut key: Value = serde_json::from_slice(&std::fs::read(&key_path).unwrap()).unwrap();
    key["value"] = json!("");
    std::fs::write(key_path, serde_json::to_vec(&key).unwrap()).unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(WorkspaceTestBridge { cwd: root.clone() }),
        state.path().to_owned(),
    )
    .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..RemoteAccessSettings::default()
    });
    controller.tunnel.set_running(true);
    let device = {
        let mut auth = controller.auth.lock_state().await;
        let device = Device {
            id: "workspace-detail-device".into(),
            name: "工作区详情回归".into(),
            token_hash: sha256_hex("workspace-detail-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            last_seen_at_ms: now_ms(),
            key_id: auth.access_key.as_ref().unwrap().id.clone(),
            public_origin: None,
        };
        auth.devices.push(device.clone());
        device
    };
    let authorization = controller.authorization(device, None);
    let repo = if initialize_git {
        Repository::discover(root, authorization).await.unwrap()
    } else {
        Repository {
            root,
            authorization,
            head: None,
        }
    };
    (fixture, state, repo)
}

async fn fixture_detail(repo: &Repository, path: &str, section: &str) -> Value {
    let entry = repo
        .snapshot()
        .await
        .unwrap()
        .files
        .into_iter()
        .find(|entry| entry.path == path && entry.section == section)
        .unwrap();
    repo.detail(&entry).await.unwrap()
}

fn fixture_web_state(repo: &Repository) -> (WebState, HeaderMap) {
    let state = WebState {
        desktop: false,
        controller: repo.authorization.controller.clone(),
        settings: super::super::RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("{}=workspace-detail-cookie", super::super::COOKIE_NAME)
            .parse()
            .unwrap(),
    );
    (state, headers)
}

fn read_preview_window(
    state: &WebState,
    headers: &HeaderMap,
    path: &str,
    window: Value,
) -> impl std::future::Future<Output = Result<axum::response::Response, ApiError>> + use<> {
    preview::read(
        State(state.clone()),
        headers.clone(),
        Json(json!({"threadId": "t", "path": path, "window": window})),
    )
}

async fn spawn_workspace_http_server(state: &WebState) -> crate::tests::SpawnedTestWebServer {
    let mut settings = state.settings.clone();
    settings.enabled = true;
    crate::tests::spawn_test_web_server(state.controller.clone(), settings, true).await
}

async fn git_commit_tree_to_head(root: &Path, message: &str, no_deref: bool) -> String {
    let tree = git_unchecked(root, &["write-tree"], 16 * 1024)
        .await
        .unwrap();
    assert!(tree.success);
    let tree = String::from_utf8(tree.bytes).unwrap();
    let commit = git_unchecked(
        root,
        &[
            "-c",
            "user.name=Workspace tests",
            "-c",
            "user.email=workspace@example.invalid",
            "commit-tree",
            tree.trim(),
            "-m",
            message,
        ],
        16 * 1024,
    )
    .await
    .unwrap();
    assert!(commit.success);
    let commit = String::from_utf8(commit.bytes).unwrap().trim().to_owned();
    let update_args: Vec<&str> = if no_deref {
        vec!["update-ref", "--no-deref", "HEAD", &commit]
    } else {
        vec!["update-ref", "HEAD", &commit]
    };
    assert!(
        git_unchecked(root, &update_args, 16 * 1024)
            .await
            .unwrap()
            .success
    );
    commit
}

async fn git_commit_all(root: &Path, message: &str) {
    assert!(
        git_unchecked(root, &["add", "."], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    assert!(
        git_unchecked(
            root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "-m",
                message,
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
}

async fn git_status_snapshot(root: &Path) -> Snapshot {
    let output = git_unchecked(
        root,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        MAX_STATUS_BYTES,
    )
    .await
    .unwrap();
    assert!(output.success);
    parse_status(&output.bytes, output.truncated).unwrap()
}

async fn run_isolated_home_child_test(test_name: &str, root_env: &str, failure_label: &str) {
    let fixture = fixture_dir();
    let mut child = crate::process::hidden_tokio_command(std::env::current_exe().unwrap());
    child
        .args(["--exact", test_name, "--ignored", "--nocapture"])
        .env(root_env, fixture.path())
        .env("HOME", fixture.path().join("home"))
        .env("USERPROFILE", fixture.path().join("home"))
        .env("XDG_CONFIG_HOME", fixture.path().join("xdg"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(60), child.output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "{failure_label}：\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn assert_linked_dir_preview_search_and_harness_target(root: &Path) {
    let linked_dir_preview = preview::inspect_default_for_test(root, "link-dir", true).unwrap();
    assert_eq!(linked_dir_preview["kind"], "directory");
    let linked_child =
        preview::inspect_default_for_test(root, "link-dir/inner/deep.txt", true).unwrap();
    assert_eq!(linked_child["kind"], "text");
    assert_eq!(linked_child["text"], "deep text");
    assert!(open_in_file_path(root, "link-dir/inner/deep.txt").is_ok());

    let search = project_search(root, "deep.txt").unwrap();
    assert!(
        search["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["path"] == "link-dir/inner/deep.txt")
    );
    // 引擎目录根本身为链接/联接时，harness_file_target 返回逻辑根，保证目录预览二次钻取不触发 403。
    let logical_harness_root = root.join("link-dir");
    let requested = elves_core::strip_verbatim_prefix(&logical_harness_root.join("inner"), false)
        .to_string_lossy()
        .replace('\\', "/");
    let (resolved_root, resolved_rel) =
        harness_file_target(&[logical_harness_root.clone()], &requested).unwrap();
    assert_eq!(resolved_root, logical_harness_root);
    assert_eq!(resolved_rel, "inner");
    let preview = preview::inspect_default_for_test(&resolved_root, &resolved_rel, true).unwrap();
    assert_eq!(
        preview["root"],
        elves_core::strip_verbatim_prefix(&logical_harness_root, false)
            .to_string_lossy()
            .replace('\\', "/")
    );
    let drill_target = format!(
        "{}/{}",
        preview["root"].as_str().unwrap(),
        preview["files"][0]["path"].as_str().unwrap()
    );
    assert!(harness_file_target(&[logical_harness_root], &drill_target).is_ok());
}

/// 合法 >256 KiB 且带 EXIF 标志的 Extended WebP (VP8X 800×600，前 30 字节可读出宽高)。
fn test_extended_webp_800x600() -> Vec<u8> {
    let mut ext_webp = vec![0u8; 300 * 1024];
    let riff_len = (ext_webp.len() - 8) as u32;
    ext_webp[0..4].copy_from_slice(b"RIFF");
    ext_webp[4..8].copy_from_slice(&riff_len.to_le_bytes());
    ext_webp[8..12].copy_from_slice(b"WEBP");
    ext_webp[12..16].copy_from_slice(b"VP8X");
    ext_webp[16..20].copy_from_slice(&10u32.to_le_bytes());
    ext_webp[20] = 0x08; // EXIF flag
    // 800x600 -> width-1=799 (0x031f), height-1=599 (0x0257)
    ext_webp[24..27].copy_from_slice(&[0x1f, 0x03, 0x00]);
    ext_webp[27..30].copy_from_slice(&[0x57, 0x02, 0x00]);
    ext_webp
}

fn utf16le_bom(text: &str) -> Vec<u8> {
    let mut bytes = vec![0xff, 0xfe];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

async fn fixture_response_json(response: Response) -> Value {
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let bytes = axum::body::to_bytes(response.into_body(), 16 * 1024 * 1024)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

include!("../tests/acceptance/workspace.rs");

#[tokio::test]
async fn workspace_preview_windows_read_head_tail_bom_and_replace() {
    use std::io::{Seek, SeekFrom, Write};
    let (_root, _data, repo) = fixture_repo().await;
    let (s, h) = fixture_web_state(&repo);
    let read = |path: &str, w: Value| read_preview_window(&s, &h, path, w);
    let mut f = File::create(repo.root.join("big.log")).unwrap();
    f.write_all(b"start").unwrap();
    f.set_len(200 * 1024 * 1024).unwrap();
    f.seek(SeekFrom::End(-(256 * 1024i64))).unwrap();
    f.write_all(&vec![b'z'; 256 * 1024]).unwrap();
    drop(f);
    // 稀疏文件头的零字节不是文本，给首部设置合法探测样本；尾部仍只读一个片段。
    let mut f = OpenOptions::new()
        .write(true)
        .open(repo.root.join("big.log"))
        .unwrap();
    f.write_all(&[b'a'; 4096]).unwrap();
    drop(f);
    let tail = fixture_response_json(read("big.log", json!({})).await.unwrap()).await;
    assert_eq!(tail["kind"], "textWindow");
    assert_eq!(tail["end"], 200 * 1024 * 1024);
    assert_eq!(tail["text"].as_str().unwrap().len(), 256 * 1024);
    let p = repo.root.join("wide.json");
    let mut bytes = vec![b'x'; 20 * 1024 * 1024];
    bytes[262143..262147].copy_from_slice("🙂".as_bytes());
    std::fs::write(&p, &bytes).unwrap();
    let first = fixture_response_json(read("wide.json", json!({})).await.unwrap()).await;
    assert_eq!(first["end"], 262143);
    let ver = &first["fileVersion"];
    let second = fixture_response_json(
        read(
            "wide.json",
            json!({"version":ver,"direction":"next","offset":first["end"]}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert!(second["text"].as_str().unwrap().starts_with("🙂"));
    assert_eq!(second["start"], first["end"]);
    let previous = fixture_response_json(
        read(
            "wide.json",
            json!({"version":ver,"direction":"prev","offset":second["start"]}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(previous["text"], first["text"]);
    std::fs::rename(&p, repo.root.join("old.json")).unwrap();
    std::fs::write(&p, &bytes).unwrap();
    assert_eq!(
        read("wide.json", json!({"version":ver,"direction":"tail"}))
            .await
            .unwrap_err()
            .status_code(),
        409
    );
    let mut utf = vec![0xff, 0xfe];
    for _ in 0..131071 {
        utf.extend_from_slice(&[b'x', 0]);
    }
    utf.extend_from_slice(&[0x3d, 0xd8, 0x42, 0xde]);
    while utf.len() <= 4 * 1024 * 1024 {
        utf.extend_from_slice(&[b'x', 0]);
    }
    std::fs::write(repo.root.join("unicode.txt"), utf).unwrap();
    let first = fixture_response_json(read("unicode.txt", json!({})).await.unwrap()).await;
    assert_eq!(first["end"], 262144);
    let second = fixture_response_json(
        read(
            "unicode.txt",
            json!({"direction":"next","offset":first["end"],"version":first["fileVersion"]}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert!(second["text"].as_str().unwrap().starts_with("🙂"));
}

#[tokio::test]
async fn workspace_preview_expiry_rotation_and_in_place_change_stop_existing_streams() {
    use axum::http::Method;
    use std::io::Write;
    let (_fixture, keys, repo) = fixture_repo().await;
    let (s, h) = fixture_web_state(&repo);
    let path = repo.root.join("clip.mp4");
    let mut f = File::create(&path).unwrap();
    f.write_all(b"\0\0\0\x18ftypisom").unwrap();
    f.set_len(1024 * 1024).unwrap();
    drop(f);
    let query = json!({"threadId":"t","path":"clip.mp4"});
    let open = || preview::read(State(s.clone()), h.clone(), Json(query.clone()));
    let meta = fixture_response_json(open().await.unwrap()).await;
    let id = meta["resource"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap();
    let get = || {
        preview::media::content(
            State(s.clone()),
            AxumPath(id.into()),
            Method::GET,
            h.clone(),
        )
    };
    let mut stream = get().await.unwrap().into_body().into_data_stream();
    assert!(stream.next().await.unwrap().is_ok());
    {
        let mut a = s.controller.auth.lock_state().await;
        a.devices[0].expires_at_ms = elves_core::now_ms() - 1;
    }
    assert!(stream.next().await.unwrap().is_err());
    assert_eq!(get().await.unwrap_err().status_code(), 401);
    drop(stream);
    {
        let mut a = s.controller.auth.lock_state().await;
        a.devices[0].expires_at_ms = elves_core::now_ms() + 120000;
    }
    let mut stream = get().await.unwrap().into_body().into_data_stream();
    assert!(stream.next().await.unwrap().is_ok());
    OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(512 * 1024)
        .unwrap();
    assert!(stream.next().await.unwrap().is_err());
    assert_eq!(get().await.unwrap_err().status_code(), 409);
    drop(stream);
    let info = fixture_response_json(open().await.unwrap()).await;
    let id = info["resource"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap();
    let mut stream = preview::media::content(
        State(s.clone()),
        AxumPath(id.into()),
        Method::GET,
        h.clone(),
    )
    .await
    .unwrap()
    .into_body()
    .into_data_stream();
    assert!(stream.next().await.unwrap().is_ok());
    crate::configure_access_key(keys.path(), "rotated-only-for-this-isolated-fixture").unwrap();
    // 新请求实际刷新密钥及设备清单；旧响应也必须随之失效。
    assert_eq!(open().await.unwrap_err().status_code(), 401);
    assert!(stream.next().await.unwrap().is_err());
}

#[tokio::test]
async fn workspace_preview_remote_http_scope_ranges_and_revocation() {
    use std::io::{Seek, SeekFrom, Write};
    let (_root, _data, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    let mut f = File::create(repo.root.join("sample.mp4")).unwrap();
    f.write_all(b"\0\0\0\x18ftypisom").unwrap();
    f.set_len(2u64 << 30).unwrap();
    f.seek(SeekFrom::End(-4)).unwrap();
    f.write_all(b"TAIL").unwrap();
    drop(f);
    let server = spawn_workspace_http_server(&state).await;
    let base = server.origin.clone();
    let url = format!("{base}/api/workspace/preview");
    let client = crate::tests::local_no_proxy_client();
    let post = |v: Value| {
        client
            .post(&url)
            .header(header::ORIGIN, &base)
            .headers(headers.clone())
            .json(&v)
            .send()
    };
    let query = json!({"projectId":"p","path":"sample.mp4"});
    assert_eq!(
        client
            .post(&url)
            .json(&query)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        client
            .post(&url)
            .header(header::ORIGIN, &base)
            .json(&query)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .post(&url)
            .headers(headers.clone())
            .header(header::ORIGIN, "https://other.invalid")
            .json(&query)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    for bad in [
        json!({"threadId":"t","projectId":"p","path":"sample.mp4"}),
        json!({"threadId":"t","path":"../outside"}),
        json!({"threadId":"t","path":"sample.mp4","cwd":"elsewhere"}),
        json!({"threadId":"t","path":"sample.mp4","download":true}),
    ] {
        assert!(post(bad).await.unwrap().status().is_client_error());
    }
    let resp = post(query.clone()).await.unwrap();
    let code = resp.status();
    let info: Value = resp.json().await.unwrap();
    assert_eq!(code, 200, "{info}");
    assert_eq!(info["kind"], "media");
    assert_eq!(info["size"], 2u64 << 30);
    let path = info["resource"].as_str().unwrap();
    let id = path.rsplit('/').next().unwrap();
    let resource = format!("{base}{path}");
    let get = || client.get(&resource).headers(headers.clone());
    let meta = client
        .head(&resource)
        .headers(headers.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(meta.status(), 200);
    assert_eq!(meta.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(
        meta.headers()[header::CONTENT_LENGTH],
        (2u64 << 30).to_string()
    );
    assert!(meta.bytes().await.unwrap().is_empty());
    assert_eq!(client.get(&resource).send().await.unwrap().status(), 401);
    let mut b = repo.authorization.device.clone();
    b.id = "second-device".into();
    b.token_hash = elves_core::sha256_hex("test-second-cookie");
    state.controller.auth.lock_state().await.devices.push(b);
    let mut bh = HeaderMap::new();
    bh.insert(
        header::COOKIE,
        format!("{}=test-second-cookie", crate::COOKIE_NAME)
            .parse()
            .unwrap(),
    );
    let second_info = fixture_response_json(
        preview::read(State(state.clone()), bh.clone(), Json(query.clone()))
            .await
            .unwrap(),
    )
    .await;
    let second_path = second_info["resource"].as_str().unwrap();
    assert_ne!(second_path, path);
    assert_eq!(
        client
            .get(&resource)
            .header(
                header::COOKIE,
                format!("{}=test-second-cookie", crate::COOKIE_NAME)
            )
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    let tail = get()
        .header(header::RANGE, "bytes=-4")
        .send()
        .await
        .unwrap();
    assert_eq!(tail.status(), 206);
    assert_eq!(
        tail.headers()[header::CONTENT_RANGE],
        "bytes 2147483644-2147483647/2147483648"
    );
    assert_eq!(tail.bytes().await.unwrap().as_ref(), b"TAIL");
    for bad in [
        "bytes=2147483648-",
        "bytes=4-1",
        "bytes=0-1,5-9",
        "bytes=-0",
    ] {
        assert_eq!(
            get()
                .header(header::RANGE, bad)
                .send()
                .await
                .unwrap()
                .status(),
            416
        );
    }
    let get_stream = || {
        preview::media::content(
            State(state.clone()),
            AxumPath(id.to_owned()),
            axum::http::Method::GET,
            headers.clone(),
        )
    };
    let mut first = get_stream().await.unwrap().into_body().into_data_stream();
    let second = get_stream().await.unwrap();
    assert_eq!(get_stream().await.unwrap_err().status_code(), 429);
    assert_eq!(first.next().await.unwrap().unwrap().len(), 64 * 1024);
    drop(second);
    let third = get_stream().await.unwrap();
    drop(third);
    let mut local = state.clone();
    local.desktop = true;
    state.controller.auth.set_desktop_running_for_test(true);
    let connected = crate::desktop::connect(local.clone()).await.unwrap();
    let cookie = connected.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let mut lh = HeaderMap::new();
    lh.insert(
        header::HOST,
        format!("127.0.0.1:{}", local.settings.port)
            .parse()
            .unwrap(),
    );
    lh.insert(header::COOKIE, cookie.parse().unwrap());
    assert_eq!(
        preview::media::content(
            State(local.clone()),
            AxumPath(id.into()),
            axum::http::Method::HEAD,
            lh.clone()
        )
        .await
        .unwrap_err()
        .status_code(),
        404
    );
    let local_info = fixture_response_json(
        preview::read(State(local.clone()), lh.clone(), Json(query.clone()))
            .await
            .unwrap(),
    )
    .await;
    let local_id = local_info["resource"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap();
    assert_ne!(id, local_id);
    let mut wire = get().send().await.unwrap();
    assert_eq!(wire.status(), 200);
    assert!(!wire.chunk().await.unwrap().unwrap().is_empty());
    state
        .controller
        .auth
        .lock_state()
        .await
        .devices
        .retain(|d| d.id != repo.authorization.device.id);
    assert!(first.next().await.unwrap().is_err());
    drop(first);
    // TCP 已交给客户端的缓冲不可能撤回；验证撤权后的真实 HTTP 响应不能正常收齐整个 2 GiB 原件。
    let interrupted = tokio::time::timeout(Duration::from_secs(10), async {
        let mut pending = 0usize;
        loop {
            match wire.chunk().await {
                Ok(Some(b)) => {
                    pending += b.len();
                    assert!(pending < 64 * 1024 * 1024, "撤权后仍持续发送");
                }
                Err(_) => return true,
                Ok(None) => return false,
            }
        }
    })
    .await
    .unwrap();
    assert!(interrupted);
    assert_eq!(get().send().await.unwrap().status(), 401);
    assert_eq!(
        client
            .head(format!("{base}{second_path}"))
            .headers(bh)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    state.controller.tunnel.set_running(false);
    lh.insert(header::RANGE, "bytes=-4".parse().unwrap());
    let lr = preview::media::content(
        State(local.clone()),
        AxumPath(local_id.into()),
        axum::http::Method::GET,
        lh.clone(),
    )
    .await
    .unwrap();
    assert_eq!(
        axum::body::to_bytes(lr.into_body(), 4)
            .await
            .unwrap()
            .as_ref(),
        b"TAIL"
    );
    std::fs::write(repo.root.join("sample.mp4"), b"replaced").unwrap();
    assert_eq!(
        preview::media::content(
            State(local),
            AxumPath(local_id.into()),
            axum::http::Method::GET,
            lh
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    server.shutdown().await;
}

async fn fixture_child_repo(root: &Path, relative: &str, text: &str) -> PathBuf {
    let child = root.join(relative);
    std::fs::create_dir_all(&child).unwrap();
    assert!(
        git_unchecked(&child, &["init", "--quiet"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    std::fs::write(child.join("same.txt"), text).unwrap();
    child
}

#[tokio::test]
async fn workspace_branch_context_tracks_unborn_switch_detached_and_authorization() {
    let (_fixture, _state_dir, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    let request = json!({"projectId": "branch-project"});
    assert!(
        git_unchecked(
            &repo.root,
            &["symbolic-ref", "HEAD", "refs/heads/feature/新建会话"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    let current = fixture_response_json(
        context(State(state.clone()), headers.clone(), Json(request.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        current["root"],
        elves_core::strip_verbatim_prefix(&repo.root, false)
            .to_string_lossy()
            .replace('\\', "/")
    );
    assert_eq!(current["git"]["branch"], "feature/新建会话");
    assert!(current["git"]["detachedHead"].is_null());
    let listing = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(request.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert!(
        git_unchecked(
            &repo.root,
            &["symbolic-ref", "HEAD", "refs/heads/release/next"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    let mut conditional = request.clone();
    conditional["ifRevision"] = listing["revision"].clone();
    let changed = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(changed["git"]["branch"], "release/next");
    assert_ne!(changed["revision"], listing["revision"]);
    assert_ne!(changed["notModified"], true);

    // 只在自动清理的夹具仓库创建提交对象，验证分离 HEAD，不提交当前工作仓库。
    let commit = git_commit_tree_to_head(&repo.root, "Workspace branch fixture", true).await;
    let detached = fixture_response_json(
        context(State(state.clone()), headers.clone(), Json(request.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert!(detached["git"]["branch"].is_null());
    assert_eq!(detached["git"]["detachedHead"], commit);
    // 普通夹具位于仓库内的 temp，会继承父仓库；本用例必须在仓库外创建真正的非 Git 目录。
    let non_git = tempfile::Builder::new()
        .prefix("elves-non-git-")
        .tempdir()
        .unwrap();
    assert!(
        !git_unchecked(non_git.path(), &["rev-parse", "--show-toplevel"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    assert_eq!(
        branch_metadata(non_git.path(), &repo.authorization).await,
        json!({"branch": null, "detachedHead": null})
    );
    assert_eq!(
        context(State(state.clone()), HeaderMap::new(), Json(request))
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    assert_eq!(
        context(
            State(state),
            headers,
            Json(json!({"projectId": "branch-project", "cwd": "C:/outside"})),
        )
        .await
        .unwrap_err()
        .status_code(),
        400
    );
}

#[tokio::test]
async fn workspace_multirepo_routes_include_ignored_children_and_scope_same_named_details() {
    let (_fixture, _state_dir, repo) = fixture_repo().await;
    std::fs::write(repo.root.join(".gitignore"), "web/\n").unwrap();
    std::fs::write(repo.root.join("same.txt"), "outer repository\n").unwrap();
    fixture_child_repo(&repo.root, "web/alpha", "alpha contents\n").await;
    fixture_child_repo(&repo.root, "web/beta", "beta contents\n").await;
    fixture_child_repo(&repo.root, "web/alpha/vendor/nested", "nested contents\n").await;
    for (relative, branch) in [
        ("", "main"),
        ("web/alpha", "feature/alpha"),
        ("web/beta", "release/beta"),
    ] {
        assert!(
            git_unchecked(
                &repo.root.join(relative),
                &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
    }
    let (state, headers) = fixture_web_state(&repo);
    let request = json!({"threadId":"multi-repo-thread","allRepositories":true});
    let list = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(request.clone()))
            .await
            .unwrap(),
    )
    .await;
    let paths: Vec<_> = list["repositories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|repository| repository["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        paths,
        ["", "web/alpha", "web/alpha/vendor/nested", "web/beta"]
    );
    assert_eq!(list["truncated"], false);
    assert_eq!(list["files"].as_array().unwrap().len(), 5);
    assert_eq!(list["git"]["branch"], "main");
    for (relative, branch) in [("web/alpha", "feature/alpha"), ("web/beta", "release/beta")] {
        let repository = list["repositories"]
            .as_array()
            .unwrap()
            .iter()
            .find(|repository| repository["path"] == relative)
            .unwrap();
        assert_eq!(repository["git"]["branch"], branch);
        let preview = fixture_response_json(
            file(State(state.clone()), headers.clone(),
                Json(json!({"threadId": "multi-repo-thread", "path": format!("{relative}/same.txt")})))
                .await.unwrap(),
        ).await;
        assert_eq!(preview["git"]["branch"], branch);
    }
    for (repository, expected) in [
        ("", "outer repository"),
        ("web/alpha", "alpha contents"),
        ("web/beta", "beta contents"),
        ("web/alpha/vendor/nested", "nested contents"),
    ] {
        let detail = fixture_response_json(
            change(
                State(state.clone()),
                headers.clone(),
                Json(json!({
                    "threadId":"multi-repo-thread", "repository":repository,
                    "path":"same.txt", "section":"untracked"
                })),
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(detail["root"], list["root"]);
        assert_eq!(detail["repository"], repository);
        assert!(detail["diff"].as_str().unwrap().contains(expected));
        if repository == "web/alpha" {
            assert_eq!(detail["git"]["branch"], "feature/alpha");
        }
        if repository == "web/beta" {
            assert_eq!(detail["git"]["branch"], "release/beta");
        }
    }
    let mut conditional = request.clone();
    conditional["ifRevision"] = list["revision"].clone();
    let unchanged = fixture_response_json(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(conditional.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(unchanged["notModified"], true);
    std::fs::write(repo.root.join("web/beta/new.txt"), "new child file").unwrap();
    let changed = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_ne!(changed["revision"], list["revision"]);
    assert_eq!(changed["files"].as_array().unwrap().len(), 6);
    let legacy = fixture_response_json(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"multi-repo-thread"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert!(legacy.get("repositories").is_none());
    assert_eq!(legacy["files"].as_array().unwrap().len(), 2);
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        changes(State(state), headers, Json(request))
            .await
            .unwrap_err()
            .status_code(),
        401
    );
}

#[tokio::test]
async fn workspace_multirepo_supports_git_files_and_isolates_broken_repositories() {
    let (_fixture, state_dir, repo) = fixture_repo().await;
    std::fs::write(
        repo.root.join(".gitignore"),
        "children/\nmetadata/\n.claude/worktrees/\n.agents/worktrees/\n",
    )
    .unwrap();
    let child = repo.root.join("children/worktree");
    let metadata = repo.root.join("metadata");
    std::fs::create_dir_all(&child).unwrap();
    assert!(
        git_unchecked(
            &repo.root,
            &[
                "init",
                "--quiet",
                "--separate-git-dir",
                metadata.to_str().unwrap(),
                child.to_str().unwrap(),
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    assert!(child.join(".git").is_file());
    assert!(
        git_unchecked(
            &child,
            &["symbolic-ref", "HEAD", "refs/heads/worktree-current"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    std::fs::write(child.join("same.txt"), "worktree file\n").unwrap();
    for (index, relative) in [".claude/worktrees/hidden", ".agents/worktrees/hidden"]
        .into_iter()
        .enumerate()
    {
        let ignored = repo.root.join(relative);
        let git_dir = state_dir.path().join(format!("agent-git-{index}"));
        std::fs::create_dir_all(&ignored).unwrap();
        assert!(
            git_unchecked(
                &repo.root,
                &[
                    "init",
                    "--quiet",
                    "--separate-git-dir",
                    git_dir.to_str().unwrap(),
                    ignored.to_str().unwrap(),
                ],
                16 * 1024,
            )
            .await
            .unwrap()
            .success
        );
        assert!(ignored.join(".git").is_file());
        std::fs::write(ignored.join("same.txt"), "agent worktree file\n").unwrap();
    }
    for path in [".claude/settings.json", ".agents/README.md"] {
        std::fs::write(repo.root.join(path), "agent configuration\n").unwrap();
    }
    let broken = repo.root.join("children/broken");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(broken.join(".git"), "gitdir: missing-git-directory\n").unwrap();
    let (state, headers) = fixture_web_state(&repo);
    let list = fixture_response_json(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"multi-repo-thread","allRepositories":true})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(list["repositories"].as_array().unwrap().len(), 3);
    assert_eq!(list["truncated"], true);
    assert!(list["repositories"][1]["error"].is_string());
    assert_eq!(list["repositories"][2]["error"], Value::Null);
    for path in [".claude/settings.json", ".agents/README.md"] {
        assert!(
            list["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["repository"] == "" && entry["path"] == path),
            "排除工具 worktree 不应隐藏主仓库的普通配置文件变更"
        );
    }
    let directory = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"multi-repo-thread","path":"children"})),
        )
        .await
        .unwrap(),
    )
    .await;
    let worktree = directory["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "worktree")
        .unwrap();
    assert_eq!(worktree["kind"], "directory");
    assert_eq!(worktree["repository"]["name"], "worktree");
    assert_eq!(worktree["repository"]["git"]["branch"], "worktree-current");
    let broken = directory["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "broken")
        .unwrap();
    assert_eq!(broken["repository"]["git"]["unavailable"], true);
    let detail = fixture_response_json(
        change(
            State(state),
            headers,
            Json(json!({
                "threadId":"multi-repo-thread", "repository":"children/worktree",
                "path":"same.txt", "section":"untracked"
            })),
        )
        .await
        .unwrap(),
    )
    .await;
    assert!(detail["diff"].as_str().unwrap().contains("worktree file"));
}

#[tokio::test]
async fn workspace_multirepo_discovery_handles_containers_and_skips_build_directories() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let container = repo.root.join("container");
    fixture_child_repo(&container, "group/visible", "visible\n").await;
    fixture_child_repo(&container, "node_modules/hidden", "dependency\n").await;
    for path in [
        ".claude/worktrees/hidden",
        ".agents/worktrees/hidden",
        "group/visible/.CLAUDE/worktrees/hidden",
        "group/.AGENTS/worktrees/hidden",
    ] {
        fixture_child_repo(&container, path, "agent worktree\n").await;
    }
    fixture_child_repo(
        &container,
        "group/.claude-backup/visible",
        "ordinary repo\n",
    )
    .await;
    fixture_child_repo(
        &container,
        "group/.agents-backup/visible",
        "ordinary repo\n",
    )
    .await;
    let workspace = WorkspaceRepositories::scan(container).unwrap();
    assert_eq!(
        workspace.paths,
        [
            "group/.agents-backup/visible",
            "group/.claude-backup/visible",
            "group/visible"
        ]
    );
    assert!(!workspace.truncated);
    let list = workspace.listing(&repo.authorization).await.unwrap();
    assert_eq!(list["repositories"].as_array().unwrap().len(), 3);
    assert!(
        list["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["repository"] == "group/visible" && entry["path"] == "same.txt")
    );
}

#[tokio::test]
async fn workspace_multirepo_details_reject_external_and_non_repository_paths() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::create_dir(repo.root.join("ordinary-directory")).unwrap();
    let (state, headers) = fixture_web_state(&repo);
    for repository in [
        json!("../outside"),
        json!("/outside"),
        json!("C:/outside"),
        json!("child/.git/objects"),
        json!(false),
        Value::Null,
    ] {
        assert_eq!(
            change(
                State(state.clone()),
                headers.clone(),
                Json(json!({
                    "threadId":"multi-repo-thread", "repository":repository,
                    "path":"same.txt", "section":"untracked"
                })),
            )
            .await
            .unwrap_err()
            .status_code(),
            400
        );
    }
    assert_eq!(
        change(
            State(state.clone()),
            headers.clone(),
            Json(json!({
                "threadId":"multi-repo-thread", "repository":"ordinary-directory",
                "path":"same.txt", "section":"untracked"
            })),
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    assert_eq!(
        changes(
            State(state),
            headers,
            Json(json!({"threadId":"multi-repo-thread","allRepositories":"true"})),
        )
        .await
        .unwrap_err()
        .status_code(),
        400
    );
    let snapshot = parse_status(b"?? child-repository/\0?? normal.txt\0", false).unwrap();
    assert!(!snapshot.truncated);
    assert_eq!(snapshot.files.len(), 1);
    assert_eq!(snapshot.files[0].path, "normal.txt");
}

#[tokio::test]
async fn project_files_read_content_and_revalidate_without_git_changes() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::create_dir(repo.root.join("docs")).unwrap();
    std::fs::write(repo.root.join("docs/说明.md"), "# 文件预览\n第二行\n").unwrap();
    std::fs::write(repo.root.join("empty.txt"), "").unwrap();
    let (state, headers) = fixture_web_state(&repo);
    let directory = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"thread-1","path":"","live":true})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(directory["files"][0]["kind"], "directory");
    assert_eq!(directory["files"][0]["name"], "docs");
    assert_eq!(directory["files"].as_array().unwrap().len(), 2);
    assert!(directory["watchId"].is_string());
    let payload = json!({"threadId":"thread-1","path":"docs/说明.md","live":true});
    let preview = fixture_response_json(
        preview::read(State(state.clone()), headers.clone(), Json(payload.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(preview["watchId"], directory["watchId"]);
    let mut probe = payload.clone();
    probe["ifFileVersion"] = preview["fileVersion"].clone();
    let same = fixture_response_json(
        preview::read(State(state.clone()), headers.clone(), Json(probe.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(same["notModified"], true);
    assert_eq!(same["watchId"], directory["watchId"]);
    assert!(same.get("text").is_none());
    let first = fixture_response_json(
        file(State(state.clone()), headers.clone(), Json(payload.clone()))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(first["kind"], "text");
    assert_eq!(first["text"], "# 文件预览\n第二行\n");
    let mut conditional = payload;
    conditional["ifRevision"] = first["revision"].clone();
    let unchanged = fixture_response_json(
        file(
            State(state.clone()),
            headers.clone(),
            Json(conditional.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(unchanged["notModified"], true);
    assert_eq!(unchanged["watchId"], directory["watchId"]);
    assert!(unchanged.get("text").is_none());
    std::fs::write(repo.root.join("docs/说明.md"), "修改后的内容").unwrap();
    let next = fixture_response_json(
        preview::read(State(state.clone()), headers.clone(), Json(probe))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(next["text"], "修改后的内容");
    assert_ne!(next["fileVersion"], preview["fileVersion"]);
    let changed = fixture_response_json(
        file(State(state.clone()), headers.clone(), Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(changed["text"], "修改后的内容");
    assert_ne!(changed["revision"], first["revision"]);
    let absolute = fixture_response_json(file(State(state.clone()), headers.clone(),
        Json(json!({"threadId":"thread-1","path":elves_core::strip_verbatim_prefix(&repo.root.join("docs/说明.md"), false).to_string_lossy().replace('\\', "/")})))
        .await.unwrap()).await;
    assert_eq!(absolute["path"], "docs/说明.md");
    assert_eq!(absolute["text"], changed["text"]);
    let empty = fixture_response_json(
        file(
            State(state),
            headers,
            Json(json!({"threadId":"thread-1","path":"empty.txt"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(empty["text"], "");
}

#[tokio::test]
async fn project_files_mark_repository_roots_and_invalidate_directory_cache() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let core = fixture_child_repo(&repo.root, "core", "core file").await;
    let web = fixture_child_repo(&repo.root, "group/web", "web file").await;
    for (path, branch) in [
        (&repo.root, "refs/heads/workspace-main"),
        (&core, "refs/heads/pre-production"),
        (&web, "refs/heads/feature/web/界面"),
    ] {
        assert!(
            git_unchecked(path, &["symbolic-ref", "HEAD", branch], 16 * 1024)
                .await
                .unwrap()
                .success
        );
    }
    std::fs::create_dir(repo.root.join("docs")).unwrap();
    std::fs::create_dir(core.join("src")).unwrap();
    let (state, headers) = fixture_web_state(&repo);
    let request = json!({"threadId":"thread-1","path":""});
    let root = fixture_response_json(
        files(State(state.clone()), headers.clone(), Json(request.clone()))
            .await
            .unwrap(),
    )
    .await;
    let entries = root["files"].as_array().unwrap();
    let core_entry = entries.iter().find(|file| file["name"] == "core").unwrap();
    assert_eq!(core_entry["kind"], "directory");
    assert_eq!(
        core_entry["repository"],
        json!({"name": "core", "git": {"branch": "pre-production", "detachedHead": null}})
    );
    assert_eq!(root["git"]["branch"], "workspace-main");
    for name in ["docs", "group"] {
        assert!(
            entries
                .iter()
                .find(|file| file["name"] == name)
                .unwrap()
                .get("repository")
                .is_none()
        );
    }
    for (path, name, expected) in [
        (
            "group",
            "web",
            Some(
                json!({"name": "web", "git": {"branch": "feature/web/界面", "detachedHead": null}}),
            ),
        ),
        ("core", "src", None),
        ("core", "same.txt", None),
    ] {
        let directory = fixture_response_json(
            files(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":path})),
            )
            .await
            .unwrap(),
        )
        .await;
        let entry = directory["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| file["name"] == name)
            .unwrap();
        assert_eq!(entry.get("repository"), expected.as_ref());
    }
    let mut conditional = request.clone();
    conditional["ifRevision"] = root["revision"].clone();
    let unchanged = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(conditional.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(unchanged["notModified"], true);
    assert!(
        git_unchecked(
            &core,
            &["symbolic-ref", "HEAD", "refs/heads/release/next"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    let switched = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(conditional.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_ne!(switched["notModified"], true);
    assert_ne!(switched["revision"], root["revision"]);
    let core_entry = switched["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "core")
        .unwrap();
    assert_eq!(core_entry["repository"]["git"]["branch"], "release/next");
    assert_eq!(switched["git"]["branch"], "workspace-main");

    // 仅在自动清理的夹具中生成提交对象，验证仓库行的分离 HEAD，不提交当前工作仓库。
    let commit = git_commit_tree_to_head(&core, "Repository branch fixture", true).await;
    conditional["ifRevision"] = switched["revision"].clone();
    let detached = fixture_response_json(
        files(State(state.clone()), headers.clone(), Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_ne!(detached["revision"], switched["revision"]);
    let core_entry = detached["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "core")
        .unwrap();
    assert_eq!(
        core_entry["repository"]["git"],
        json!({"branch": null, "detachedHead": commit})
    );

    let docs = fixture_child_repo(&repo.root, "docs", "new repository").await;
    assert!(
        git_unchecked(
            &docs,
            &["symbolic-ref", "HEAD", "refs/heads/docs-current"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    let mut conditional = request;
    conditional["ifRevision"] = root["revision"].clone();
    let updated = fixture_response_json(
        files(State(state), headers, Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_ne!(updated["notModified"], true);
    assert_ne!(updated["revision"], root["revision"]);
    let docs = updated["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|file| file["name"] == "docs")
        .unwrap();
    assert_eq!(
        docs["repository"],
        json!({"name": "docs", "git": {"branch": "docs-current", "detachedHead": null}})
    );
}

#[test]
fn project_file_browser_native_target_uses_original_file_url() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let relative = "预览 页面 #1.html";
    let path = root.join(relative);
    std::fs::write(&path, "<!doctype html>").unwrap();
    let target = local_browser_file_url(&root, relative).unwrap();
    assert_eq!(target.scheme(), "file");
    assert_eq!(
        std::fs::canonicalize(target.to_file_path().unwrap()).unwrap(),
        path
    );
    assert!(target.query().is_none() && target.fragment().is_none());
    // 只交给系统浏览器打开原文件；不能复用 HTTP 预览的大小限制或接受项目外路径。
    let file = OpenOptions::new().write(true).open(&path).unwrap();
    file.set_len(MAX_TEXT_BYTES as u64 + 1).unwrap();
    assert_eq!(local_browser_file_url(&root, relative).unwrap(), target);
    for invalid in [
        "../private.html",
        ".git/config",
        "https://example.invalid/a.html",
    ] {
        assert!(local_browser_file_url(&root, invalid).is_err(), "{invalid}");
    }
    assert_eq!(
        local_browser_file_url(&root, "missing.html")
            .unwrap_err()
            .status_code(),
        404
    );
}

#[test]
fn open_in_file_paths_keep_preview_boundaries_and_reject_non_files() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/app.ts"), "export {};").unwrap();
    assert_eq!(
        open_in_file_path(&root, "src/app.ts").unwrap(),
        root.join("src/app.ts")
    );
    for invalid in ["../private.txt", ".git/config", "src"] {
        assert!(open_in_file_path(&root, invalid).is_err(), "{invalid}");
    }
    assert_eq!(
        open_in_file_path(&root, "src/missing.ts")
            .unwrap_err()
            .status_code(),
        404
    );
}

#[tokio::test]
async fn project_file_browser_native_open_preserves_device_and_read_only_policy() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    let request = json!({"threadId": "thread-1", "path": "AGENTS.md"});
    assert_eq!(
        open_browser(
            State(state.clone()),
            HeaderMap::new(),
            Json(request.clone())
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    assert_eq!(
        open_browser(State(state), headers, Json(request))
            .await
            .unwrap_err()
            .status_code(),
        403
    );
}

#[tokio::test]
async fn project_file_browser_view_serves_sandboxed_html() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::create_dir(repo.root.join("docs")).unwrap();
    let html = "<!doctype html><style>body{display:grid}</style>\
            <script>document.title='local'</script><p>preview</p>";
    std::fs::write(repo.root.join("docs/index.html"), html).unwrap();
    std::fs::write(repo.root.join("docs/style.css"), "body{color:green}").unwrap();
    std::fs::write(repo.root.join("docs/script.js"), "window.preview=true").unwrap();
    let (state, headers) = fixture_web_state(&repo);
    // 安卓文件必须经过完整中间件后仍保留内联样式、脚本及沙箱；
    // 直接调用 view 会漏掉全局 CSP 对文件响应的二次覆盖。
    let server = spawn_workspace_http_server(&state).await;
    let base = server.origin.clone();
    let client = crate::tests::local_no_proxy_client();
    let file_url = format!("{base}/api/workspace/view/thread-1/docs/index.html");
    let response = client
        .get(&file_url)
        .headers(headers.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        response.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    assert_eq!(response.headers()[header::X_FRAME_OPTIONS], "DENY");
    assert_eq!(
        response
            .headers()
            .get_all(header::CONTENT_SECURITY_POLICY)
            .iter()
            .count(),
        1,
        "不能追加全局 CSP；多个策略同时生效仍会阻止内联样式和脚本"
    );
    let policy = response.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    for directive in [
        "sandbox allow-scripts",
        "style-src 'self' 'unsafe-inline' data:",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "connect-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
    ] {
        assert!(
            policy.split("; ").any(|part| part == directive),
            "{directive}: {policy}"
        );
    }
    assert!(!policy.contains("allow-same-origin"));
    assert_eq!(response.text().await.unwrap(), html);

    // 关联文件继续要求自己的授权，服务端不因支持 HTML 内联效果放开文件读取。
    for (file, mime, body) in [
        ("style.css", "text/css; charset=utf-8", "body{color:green}"),
        (
            "script.js",
            "application/javascript; charset=utf-8",
            "window.preview=true",
        ),
    ] {
        let response = client
            .get(format!("{base}/api/workspace/view/thread-1/docs/{file}"))
            .headers(headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()[header::CONTENT_TYPE], mime);
        assert!(
            !response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("'unsafe-inline'")
        );
        assert_eq!(response.text().await.unwrap(), body);
    }

    let response = client.get(format!("{base}/")).send().await.unwrap();
    assert_eq!(response.status(), 200);
    let policy = response.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(policy.contains("script-src 'self';"));
    assert!(policy.contains("style-src 'self';"));
    assert!(policy.contains("frame-ancestors 'none'"));
    assert!(!policy.contains("'unsafe-inline'"));
    assert!(!policy.contains("sandbox allow-scripts"));
    for (url, authorized, status) in [
        (file_url.clone(), false, 401),
        (
            format!("{base}/api/workspace/view/thread-1/docs/missing.html"),
            true,
            404,
        ),
    ] {
        let mut request = client.get(url);
        if authorized {
            request = request.headers(headers.clone());
        }
        let response = request.send().await.unwrap();
        assert_eq!(response.status(), status);
        assert!(
            !response.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("'unsafe-inline'")
        );
    }
    assert!(
        view(
            State(state),
            headers,
            AxumPath(("thread-1".to_owned(), "../secret.txt".to_owned())),
        )
        .await
        .is_err()
    );
    server.shutdown().await;
}

#[tokio::test]
async fn project_files_search_returns_relative_paths_without_reordering_directory_entries() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::create_dir(repo.root.join("src")).unwrap();
    std::fs::create_dir(repo.root.join("src/components")).unwrap();
    std::fs::write(repo.root.join("src/app.ts"), "app").unwrap();
    std::fs::write(repo.root.join("src/components/App.tsx"), "component").unwrap();
    std::fs::write(repo.root.join("README.md"), "readme").unwrap();
    let (state, headers) = fixture_web_state(&repo);
    let result = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"thread-1","path":"","query":"app"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(result["query"], "app");
    let paths: Vec<_> = result["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"src/app.ts"));
    assert!(paths.contains(&"src/components/App.tsx"));
    assert!(!paths.contains(&"README.md"));
    assert!(paths.iter().all(|path| !path.starts_with('/')));
    assert!(paths.iter().all(|path| !path.contains('\\')));
}

#[tokio::test]
async fn project_files_reject_outside_paths_and_revoked_devices() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    for path in [
        "../secret.txt",
        "docs/../../secret.txt",
        ".git/config",
        "a.txt:secret",
        "//server/share/private.txt",
    ] {
        assert!(
            file(
                State(state.clone()),
                headers.clone(),
                Json(json!({"threadId":"thread-1","path":path}))
            )
            .await
            .is_err(),
            "{path}"
        );
    }
    let outside = fixture_dir();
    std::fs::write(outside.path().join("secret.txt"), "must not leak").unwrap();
    let error = file(State(state.clone()), headers.clone(),
        Json(json!({"threadId":"thread-1","path":elves_core::strip_verbatim_prefix(&outside.path().join("secret.txt"), false).to_string_lossy().replace('\\', "/")})))
        .await.unwrap_err();
    assert_eq!(error.status_code(), 403);
    assert_eq!(
        files(
            State(state.clone()),
            HeaderMap::new(),
            Json(json!({"threadId":"thread-1","path":""}))
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    assert_eq!(
        file(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"thread-1","path":"missing.txt"}))
        )
        .await
        .unwrap_err()
        .status_code(),
        404
    );
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        file(
            State(state),
            headers,
            Json(json!({"threadId":"thread-1","path":"missing.txt"}))
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
}

#[test]
fn project_files_office_spreadsheet_reads_sheets_values_dates_and_sparse_rows() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let archive = office_fixture(&[
        (
            "_rels/.rels",
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
        ),
        (
            "[Content_Types].xml",
            r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#,
        ),
        (
            "xl/workbook.xml",
            r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="数据" sheetId="1" r:id="r1"/><sheet name="空表" sheetId="2" r:id="r2"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="r2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>"#,
        ),
        (
            "xl/styles.xml",
            r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="22"/></cellXfs></styleSheet>"#,
        ),
        (
            "xl/sharedStrings.xml",
            r#"<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>00123456789</t></si></sst>"#,
        ),
        (
            "xl/worksheets/sheet1.xml",
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C1048576"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>手机号</t></is></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" s="1"><v>45943.5</v></c><c r="C2"><f>1+25</f><v>26</v></c></row><row r="1048576" ht="45"><c r="A1048576" t="inlineStr"><is><t>尾行</t></is></c></row></sheetData></worksheet>"#,
        ),
        (
            "xl/worksheets/sheet2.xml",
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>"#,
        ),
    ]);
    {
        use std::io::{Cursor, Write};
        let mut z = zip::ZipWriter::new_append(Cursor::new(archive.clone())).unwrap();
        for name in ["xl/media/a.bin", "xl/media/b.bin"] {
            z.start_file(
                name,
                zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Stored),
            )
            .unwrap();
            for _ in 0..160 {
                z.write_all(&[0; 65536]).unwrap();
            }
        }
        let bytes = z.finish().unwrap().into_inner();
        let size = bytes.len() as u64;
        assert!(size >= 20 * 1024 * 1024);
        let path = root.join("twenty.xlsx");
        std::fs::write(&path, bytes).unwrap();
        let mut f = File::open(path).unwrap();
        let v = crate::document_preview::file_window(&mut f, size, "xlsx", 1, 0).unwrap();
        assert_eq!(v["paging"]["names"], json!(["数据", "空表"]));
        assert_eq!(v["sheets"].as_array().unwrap().len(), 1);
        assert_eq!(v["sheets"][0]["name"], "空表");
        assert!(!v.to_string().contains("手机号"));
    }
    std::fs::write(root.join("report.xlsx"), archive).unwrap();
    let result = project_file_content(&root, "report.xlsx").unwrap();
    assert_eq!(result["kind"], "spreadsheet", "{result}");
    assert_eq!(result["sheets"].as_array().unwrap().len(), 2);
    assert_eq!(result["sheets"][0]["rows"][1]["cells"][0], "00123456789");
    assert_eq!(
        result["sheets"][0]["rows"][1]["cells"][1],
        "2025-10-13 12:00:00"
    );
    assert_eq!(result["sheets"][0]["rows"][1]["cells"][2], "26");
    assert_eq!(result["sheets"][0]["rows"][2]["number"], 1048576);
    assert_eq!(result["sheets"][0]["rows"][2]["height"], 60);
    assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 3);
    assert_eq!(result["sheets"][0]["defaultRowHeight"], 20);
    assert!(result["sheets"][0]["rows"][0].get("height").is_none());
    assert_eq!(result["sheets"][1]["rows"], json!([]));
    assert_eq!(result["sheets"][1]["defaultRowHeight"], 20);
    assert_eq!(result["truncated"], false);
}

#[test]
fn project_files_office_merged_layout_keeps_blank_rows_widths_and_rejects_overlap() {
    use super::super::document_preview::preview;
    let workbook =
        r#"<workbook xmlns:r="urn:r"><sheets><sheet name="合并表" r:id="r1"/></sheets></workbook>"#;
    let worksheet = r#"<worksheet><sheetFormatPr defaultRowHeight="18"/><cols><col min="1" max="1" width="7"/><col min="2" max="2" width="18"/></cols><sheetData><row r="1" ht="30"><c r="A1" s="1" t="inlineStr"><is><t>横向标题</t></is></c></row><row r="2" ht="24"/><row r="4"><c r="A4" t="inlineStr"><is><t>纵向内容</t></is></c><c r="B4"><v>26</v></c></row><row r="6" ht="15"/></sheetData><mergeCells><mergeCell ref="A1:B1"/><mergeCell ref="A4:A6"/></mergeCells></worksheet>"#;
    let make = |source: &str| {
        office_fixture(&[
            (
                "_rels/.rels",
                r#"<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            ("xl/workbook.xml", workbook),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="r1" Type="urn:relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            ("xl/worksheets/sheet1.xml", source),
            (
                "xl/styles.xml",
                r#"<styleSheet><fonts count="2"><font><sz val="11"/></font><font><sz val="16"/><b/><i/><color rgb="00FFFFFF"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="0017365D"/></patternFill></fill></fills><cellXfs count="2"><xf fontId="0" fillId="0" numFmtId="0"/><xf fontId="1" fillId="1" numFmtId="0"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs></styleSheet>"#,
            ),
        ])
    };
    let result = preview("merged.xlsx", &make(worksheet)).unwrap();
    assert_eq!(result["kind"], "spreadsheet", "{result}");
    let sheet = &result["sheets"][0];
    assert_eq!(sheet["columnCount"], 2);
    assert_eq!(sheet["columnWidths"], json!([54, 131]));
    assert_eq!(sheet["defaultRowHeight"], 24);
    assert_eq!(sheet["rows"].as_array().unwrap().len(), 6);
    assert_eq!(sheet["rows"][0]["height"], 40);
    assert_eq!(sheet["rows"][1]["height"], 32);
    assert_eq!(sheet["rows"][2]["number"], 3);
    assert!(sheet["rows"][2].get("height").is_none());
    assert_eq!(sheet["rows"][3]["cells"], json!(["纵向内容", "26"]));
    assert_eq!(sheet["rows"][5]["height"], 20);
    assert_eq!(
        sheet["merges"][0],
        json!({"startRow":1,"endRow":1,"startColumn":0,"endColumn":1})
    );
    assert_eq!(sheet["merges"][1]["endRow"], 6);
    let style = &sheet["styles"][sheet["rows"][0]["styleIds"][0].as_u64().unwrap() as usize];
    assert_eq!(style["background"], "#17365D");
    assert_eq!(style["color"], "#FFFFFF");
    assert_eq!(style["fontSize"], 16.0);
    assert_eq!(style["bold"], true);
    assert_eq!(style["italic"], true);
    assert_eq!(style["horizontal"], "center");
    let overlap = worksheet.replace("A4:A6", "A1:A6");
    assert_eq!(
        preview("overlap.xlsx", &make(&overlap)).unwrap()["kind"],
        "unsupported"
    );
}

#[test]
fn project_files_office_spreadsheet_dimensions_use_defaults_and_bound_invalid_values() {
    use super::super::document_preview::preview;
    let make = |format: &str, columns: &str, rows: &str| {
        let worksheet = format!(
            "<worksheet>{format}<cols>{columns}</cols><sheetData>{rows}</sheetData></worksheet>"
        );
        office_fixture(&[
            (
                "_rels/.rels",
                r#"<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>"#,
            ),
            (
                "xl/workbook.xml",
                r#"<workbook xmlns:r="urn:r"><sheets><sheet name="尺寸" r:id="r1"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="r1" Type="urn:relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>"#,
            ),
            ("xl/worksheets/sheet1.xml", &worksheet),
        ])
    };
    let result = preview(
        "dimensions.xlsx",
        &make(
            r#"<sheetFormatPr defaultRowHeight="18" defaultColWidth="9.5"/>"#,
            r#"<col min="1" max="1" width="1"/><col min="3" max="3" width="1e308"/><col min="4" max="4" width="NaN"/><col min="5" max="5" width="-3"/><col min="6" max="6" width="0"/><col min="7" max="7" width="inf"/>"#,
            r#"<row r="1" ht="0.1"><c r="H1"><v>1</v></c></row><row r="2" ht="1e308"><c r="A2"><v>2</v></c></row><row r="3" ht="NaN"><c r="A3"><v>3</v></c></row>"#,
        ),
    )
    .unwrap();
    assert_eq!(result["kind"], "spreadsheet", "{result}");
    let sheet = &result["sheets"][0];
    assert_eq!(
        sheet["columnWidths"],
        json!([12, 72, 480, 72, 72, 72, 72, 72])
    );
    assert_eq!(sheet["defaultRowHeight"], 24);
    assert_eq!(sheet["rows"][0]["height"], 1);
    assert_eq!(sheet["rows"][1]["height"], 2048);
    assert!(sheet["rows"][2].get("height").is_none());
    assert_eq!(sheet["rows"][0]["cells"][7], "1");
    assert_eq!(sheet["rows"].as_array().unwrap().len(), 3);

    // 非有限值、负数、零与错误文本不能进入尺寸协议；有效的超大值必须封顶。
    for invalid in ["NaN", "inf", "-1", "0", "1e999", "bad"] {
        let result = preview(
            "invalid-dimensions.xlsx",
            &make(
                &format!(
                    r#"<sheetFormatPr defaultRowHeight="{invalid}" defaultColWidth="{invalid}"/>"#
                ),
                &format!(r#"<col min="1" max="2" width="{invalid}"/>"#),
                &format!(r#"<row r="1" ht="{invalid}"><c r="B1"><v>1</v></c></row>"#),
            ),
        )
        .unwrap();
        assert_eq!(result["kind"], "spreadsheet", "{invalid}: {result}");
        let sheet = &result["sheets"][0];
        assert_eq!(sheet["defaultRowHeight"], 20, "{invalid}");
        assert_eq!(sheet["columnWidths"], json!([120, 120]), "{invalid}");
        assert!(sheet["rows"][0].get("height").is_none(), "{invalid}");
    }
    let result = preview(
        "large-defaults.xlsx",
        &make(
            r#"<sheetFormatPr defaultRowHeight="1e308" defaultColWidth="1e308"/>"#,
            "",
            r#"<row r="1"><c r="A1"><v>1</v></c></row>"#,
        ),
    )
    .unwrap();
    assert_eq!(result["kind"], "spreadsheet", "{result}");
    assert_eq!(result["sheets"][0]["defaultRowHeight"], 2048);
    assert_eq!(result["sheets"][0]["columnWidths"], json!([480]));
}

fn office_fixture(entries: &[(&str, &str)]) -> Vec<u8> {
    use std::io::{Cursor, Write};
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, text) in entries {
        zip.start_file(
            path,
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[tokio::test]
async fn workspace_preview_remote_document_archive_and_image_limits() {
    use std::io::{Cursor, Write};
    let (_fixture, _dir, repo) = fixture_repo().await;
    let (s, h) = fixture_web_state(&repo);
    let get = |path: &str, w: Value| read_preview_window(&s, &h, path, w);
    let zip = office_fixture(&[]);
    std::fs::write(repo.root.join("empty.zip"), zip).unwrap();
    let empty = fixture_response_json(get("empty.zip", json!({})).await.unwrap()).await;
    assert_eq!(empty["kind"], "archive");
    assert_eq!(empty["count"], 0);
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..57 {
        zip.start_file(
            format!("item{i}.txt"),
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(b"private-entry-content").unwrap();
    }
    std::fs::write(
        repo.root.join("test.zip"),
        zip.finish().unwrap().into_inner(),
    )
    .unwrap();
    let first = fixture_response_json(get("test.zip", json!({})).await.unwrap()).await;
    assert_eq!(first["items"].as_array().unwrap().len(), 50);
    assert!(!first.to_string().contains("private-entry-content"));
    assert!(first.get("resource").is_none());
    let second = fixture_response_json(
        get("test.zip", json!({"version":first["fileVersion"],"page":1}))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(second["items"].as_array().unwrap().len(), 7);
    let word = (0..54)
        .map(|i| format!("<p><r><t>paragraph-{i}</t></r></p>"))
        .collect::<String>();
    std::fs::write(
        repo.root.join("text.docx"),
        office_fixture(&[(
            "word/document.xml",
            &format!("<document><body>{word}</body></document>"),
        )]),
    )
    .unwrap();
    let first = fixture_response_json(get("text.docx", json!({})).await.unwrap()).await;
    assert_eq!(first["sections"][0]["blocks"].as_array().unwrap().len(), 50);
    assert_eq!(first["paging"]["more"], true);
    let next = fixture_response_json(
        get(
            "text.docx",
            json!({"version":first["fileVersion"],"page":1}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(next["sections"][0]["blocks"][0]["text"], "paragraph-50");
    std::fs::write(
        repo.root.join("budget.docx"),
        office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]),
    )
    .unwrap();
    assert_eq!(
        fixture_response_json(get("budget.docx", json!({})).await.unwrap()).await["kind"],
        "unsupported"
    );
    let mut png = Cursor::new(Vec::new());
    image::RgbImage::from_pixel(2, 2, image::Rgb([120, 31, 44]))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    std::fs::write(repo.root.join("small.png"), png.get_ref()).unwrap();
    let picture = fixture_response_json(get("small.png", json!({})).await.unwrap()).await;
    assert_eq!(picture["kind"], "picture");
    assert_eq!(picture["localOriginal"], false);
    assert_eq!(picture["width"], 2);
    assert!(
        picture["thumbnail"]
            .as_str()
            .unwrap()
            .starts_with("data:image/webp;base64,")
    );
    std::fs::write(
        repo.root.join("oversize.png"),
        crate::tests::test_png_with_dimensions(16_385, 2),
    )
    .unwrap();
    let large_image = fixture_response_json(get("oversize.png", json!({})).await.unwrap()).await;
    assert_eq!(large_image["kind"], "unsupported");
    assert!(large_image.get("resource").is_none());
    let rows = (0..1101).map(|i| format!("{i},data\n")).collect::<String>();
    std::fs::write(repo.root.join("many.csv"), rows).unwrap();
    let limited = fixture_response_json(get("many.csv", json!({})).await.unwrap()).await;
    assert_eq!(limited["tableTextAvailable"], true);
    let text = fixture_response_json(
        get(
            "many.csv",
            json!({"version":limited["fileVersion"],"representation":"text"}),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(text["kind"], "textWindow");
    assert!(text["text"].as_str().unwrap().contains("1100,data"));
    std::fs::write(
        repo.root.join("bad.svg"),
        "<svg><script>alert(1)</script></svg>",
    )
    .unwrap();
    let svg = fixture_response_json(get("bad.svg", json!({})).await.unwrap()).await;
    assert_eq!(svg["kind"], "unsupported");
    assert!(svg.get("resource").is_none());
    std::fs::write(repo.root.join("binary.psd"), b"8BPS\0\0").unwrap();
    let bin = fixture_response_json(get("binary.psd", json!({})).await.unwrap()).await;
    assert_eq!(bin["size"], 6);
    assert!(bin.get("resource").is_none());
}

#[cfg(windows)]
#[tokio::test]
async fn workspace_preview_windows_scan_pdf_returns_raster_not_original() {
    use pdf_extract::{Dictionary, Document, Object, Stream};
    let (_fixture, _dir, repo) = fixture_repo().await;
    let (s, h) = fixture_web_state(&repo);
    let mut doc = Document::with_version("1.4");
    let pages = doc.new_object_id();
    let mut img = Dictionary::new();
    img.set("Type", "XObject");
    img.set("Subtype", "Image");
    img.set("Width", 1);
    img.set("Height", 1);
    img.set("ColorSpace", "DeviceRGB");
    img.set("BitsPerComponent", 8);
    let img = doc.add_object(Stream::new(img, vec![246, 12, 26]));
    let mut images = Dictionary::new();
    images.set("Picture", img);
    let mut res = Dictionary::new();
    res.set("XObject", images);
    let mut kids = Vec::new();
    for _ in 0..2 {
        let contents = doc.add_object(Stream::new(
            Dictionary::new(),
            b"q 64 0 0 64 0 0 cm /Picture Do Q".to_vec(),
        ));
        let mut page = Dictionary::new();
        page.set("Type", "Page");
        page.set("Parent", pages);
        page.set("Resources", res.clone());
        page.set("MediaBox", vec![0.into(), 0.into(), 64.into(), 64.into()]);
        page.set("Contents", contents);
        kids.push(Object::Reference(doc.add_object(page)));
    }
    let mut tree = Dictionary::new();
    tree.set("Type", "Pages");
    tree.set("Count", 2);
    tree.set("Kids", kids);
    doc.objects.insert(pages, tree.into());
    let mut catalog = Dictionary::new();
    catalog.set("Type", "Catalog");
    catalog.set("Pages", pages);
    let cid = doc.add_object(catalog);
    doc.trailer.set("Root", cid);
    doc.save(repo.root.join("scan.pdf")).unwrap();
    let get = |win: Value| {
        preview::read(
            State(s.clone()),
            h.clone(),
            Json(json!({"threadId":"t","path":"scan.pdf","window":win})),
        )
    };
    let first = fixture_response_json(get(json!({})).await.unwrap()).await;
    assert_eq!(first["kind"], "pdfPage", "{}", first["message"]);
    assert_eq!(first["pages"], 2);
    assert!(first.get("resource").is_none());
    let raw = STANDARD
        .decode(
            first["dataUrl"]
                .as_str()
                .unwrap()
                .strip_prefix("data:image/png;base64,")
                .unwrap(),
        )
        .unwrap();
    let im = image::load_from_memory(&raw).unwrap().to_rgb8();
    let center = im.get_pixel(im.width() / 2, im.height() / 2).0;
    assert!(
        center[0] > 180 && center[1] < 80,
        "页图不能是空白页: {center:?}"
    );
    assert_eq!(
        fixture_response_json(
            get(json!({"version":first["fileVersion"],"page":1}))
                .await
                .unwrap()
        )
        .await["page"],
        1
    );
}

#[test]
fn project_files_office_documents_preserve_paragraphs_tables_and_slide_order() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let word = office_fixture(&[(
        "word/document.xml",
        r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t>段落 &lt;script&gt; &amp; 文字</w:t><w:br/><w:t>换行</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>测试</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>"#,
    )]);
    std::fs::write(root.join("read.docx"), word).unwrap();
    let result = project_file_content(&root, "read.docx").unwrap();
    assert_eq!(result["kind"], "document", "{result}");
    assert!(result["message"].is_null());
    let blocks = &result["sections"][0]["blocks"];
    assert_eq!(blocks[0]["kind"], "heading");
    assert_eq!(blocks[1]["text"], "段落 <script> & 文字\n换行");
    assert_eq!(blocks[2]["rows"][0], json!(["姓名", "测试"]));
    let ppt = office_fixture(&[
        (
            "ppt/presentation.xml",
            r#"<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst><p:sldId id="1" r:id="second"/><p:sldId id="2" r:id="first"/></p:sldIdLst></p:presentation>"#,
        ),
        (
            "ppt/_rels/presentation.xml.rels",
            r#"<Relationships><Relationship Id="first" Type="urn:relationships/slide" Target="slides/slide1.xml"/><Relationship Id="second" Type="urn:relationships/slide" Target="slides/slide2.xml"/></Relationships>"#,
        ),
        (
            "ppt/slides/slide1.xml",
            "<slide><p><t>第一页文件</t></p></slide>",
        ),
        (
            "ppt/slides/slide2.xml",
            "<slide><p><t>实际第一张</t></p></slide>",
        ),
    ]);
    std::fs::write(root.join("slides.pptx"), ppt).unwrap();
    let result = project_file_content(&root, "slides.pptx").unwrap();
    assert_eq!(result["sections"][0]["blocks"][0]["text"], "实际第一张");
    assert_eq!(result["sections"][1]["blocks"][0]["text"], "第一页文件");
}

#[test]
fn project_files_office_delimited_and_open_document_formats_are_bounded() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    // 与网页兼容性用例同步验证真实序列化形状：无原始布局的文件必须仍可按默认列宽预览。
    let assert_default_layout = |value: &Value| {
        assert_eq!(value["kind"], "spreadsheet");
        let sheet = &value["sheets"][0];
        assert_eq!(sheet["columnWidths"], json!([]));
        assert!(sheet.get("defaultRowHeight").is_none());
        assert_eq!(sheet["merges"], json!([]));
        assert_eq!(sheet["styles"], json!([]));
        for row in sheet["rows"].as_array().unwrap() {
            assert!(row.get("height").is_none());
            assert!(row.get("styleIds").is_none());
        }
    };
    std::fs::write(
        root.join("data.csv"),
        "\u{feff}名称,号码,说明\n测试,001234,\"换行\n逗号,引号\"",
    )
    .unwrap();
    let result = project_file_content(&root, "data.csv").unwrap();
    assert_default_layout(&result);
    assert_eq!(
        result["sheets"][0]["rows"][1]["cells"],
        json!(["测试", "001234", "换行\n逗号,引号"])
    );
    std::fs::write(root.join("data.tsv"), "名称\t值\n测试\t00123").unwrap();
    let result = project_file_content(&root, "data.tsv").unwrap();
    assert_default_layout(&result);
    assert_eq!(result["sheets"][0]["rows"][1]["cells"][1], "00123");
    let ods = office_fixture(&[(
        "content.xml",
        r#"<office:document-content xmlns:office="urn:office" xmlns:table="urn:table" xmlns:text="urn:text"><office:body><office:spreadsheet><table:table table:name="中文表"><table:table-row><table:table-cell><text:p>第一行</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1000000000"/></table:table-row><table:table-row><table:table-cell><text:p>第二行</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="1000000000"/></table:table></office:spreadsheet></office:body></office:document-content>"#,
    )]);
    std::fs::write(root.join("data.ods"), ods).unwrap();
    let result = project_file_content(&root, "data.ods").unwrap();
    assert_default_layout(&result);
    assert_eq!(result["sheets"][0]["name"], "中文表");
    assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 2);
    assert_eq!(result["sheets"][0]["rows"][1]["cells"][0], "第二行");
    let odt = office_fixture(&[(
        "content.xml",
        r#"<office:document-content xmlns:office="urn:office" xmlns:text="urn:text"><office:body><office:text><text:h>文档</text:h><text:p>正文</text:p></office:text></office:body></office:document-content>"#,
    )]);
    std::fs::write(root.join("data.odt"), odt).unwrap();
    assert_eq!(
        project_file_content(&root, "data.odt").unwrap()["sections"][0]["blocks"][1]["text"],
        "正文"
    );
    std::fs::write(root.join("many.csv"), "a,b\n".repeat(1100)).unwrap();
    let result = project_file_content(&root, "many.csv").unwrap();
    assert_eq!(result["sheets"][0]["rows"].as_array().unwrap().len(), 1000);
    assert_eq!(result["truncated"], true);
}

#[test]
fn project_files_office_pdf_extracts_readable_pages() {
    use pdf_extract::{Dictionary, Document, Object, Stream};
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let mut font = Dictionary::new();
    font.set("Type", "Font");
    font.set("Subtype", "Type1");
    font.set("BaseFont", "Helvetica");
    let font = doc.add_object(font);
    let mut fonts = Dictionary::new();
    fonts.set("F1", font);
    let mut resources = Dictionary::new();
    resources.set("Font", fonts);
    let content = doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 12 Tf 40 40 Td (Online preview) Tj ET".to_vec(),
    ));
    let mut page = Dictionary::new();
    page.set("Type", "Page");
    page.set("Parent", pages);
    page.set("Resources", resources);
    page.set("MediaBox", vec![0.into(), 0.into(), 600.into(), 800.into()]);
    page.set("Contents", content);
    let page = doc.add_object(page);
    let mut page_tree = Dictionary::new();
    page_tree.set("Type", "Pages");
    page_tree.set("Count", 1);
    page_tree.set("Kids", vec![Object::Reference(page)]);
    doc.objects.insert(pages, page_tree.into());
    let mut catalog = Dictionary::new();
    catalog.set("Type", "Catalog");
    catalog.set("Pages", pages);
    let catalog = doc.add_object(catalog);
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    std::fs::write(root.join("read.pdf"), bytes).unwrap();
    let result = project_file_content(&root, "read.pdf").unwrap();
    assert_eq!(result["kind"], "document", "{result}");
    assert!(result["message"].is_null());
    assert!(
        result["sections"][0]["blocks"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Online preview")
    );
}

#[tokio::test]
async fn project_files_office_keep_authorization_revisions_and_safe_failures() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::write(repo.root.join("read.csv"), "A,B\n00123,测试").unwrap();
    let (state, headers) = fixture_web_state(&repo);
    let value = fixture_response_json(
        file(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"thread-1","path":"read.csv"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(value["kind"], "spreadsheet");
    let revision = value["revision"].as_str().unwrap();
    let unchanged = fixture_response_json(
        file(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId":"thread-1","path":"read.csv","ifRevision":revision})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(unchanged["notModified"], true);
    assert_eq!(
        file(
            State(state),
            HeaderMap::new(),
            Json(json!({"threadId":"thread-1","path":"read.csv"}))
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    for name in ["broken.xlsx", "broken.docx", "broken.pdf", "old.doc"] {
        std::fs::write(repo.root.join(name), b"\0broken").unwrap();
        assert_eq!(
            project_file_content(&repo.root, name).unwrap()["kind"],
            "unsupported"
        );
    }
    let entity = office_fixture(&[(
        "word/document.xml",
        r#"<!DOCTYPE document [<!ENTITY secret SYSTEM "file:///private.txt">]><document><body><p>&secret;</p></body></document>"#,
    )]);
    std::fs::write(repo.root.join("entity.docx"), entity).unwrap();
    assert_eq!(
        project_file_content(&repo.root, "entity.docx").unwrap()["kind"],
        "unsupported"
    );
    let huge = "x".repeat(16 * 1024 * 1024 + 1);
    let archive = office_fixture(&[("word/document.xml", &huge)]);
    std::fs::write(repo.root.join("large.docx"), archive).unwrap();
    assert_eq!(
        project_file_content(&repo.root, "large.docx").unwrap()["kind"],
        "unsupported"
    );
}

#[test]
fn project_files_log_preview_reads_utf8_utf16_and_rejects_binary() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let text = "2026-11-11 INFO 日志预览 😀\r\n第二行\n";
    let utf16 = |little_endian: bool| {
        let mut bytes = if little_endian {
            vec![0xff, 0xfe]
        } else {
            vec![0xfe, 0xff]
        };
        for unit in text.encode_utf16() {
            bytes.extend(if little_endian {
                unit.to_le_bytes()
            } else {
                unit.to_be_bytes()
            });
        }
        bytes
    };
    for (name, bytes) in [
        ("utf8.log", text.as_bytes().to_vec()),
        (
            "bom.LOG",
            [b"\xef\xbb\xbf".as_slice(), text.as_bytes()].concat(),
        ),
        ("utf16-le.log", utf16(true)),
        ("utf16-be.log", utf16(false)),
        ("empty.log", Vec::new()),
    ] {
        std::fs::write(root.join(name), &bytes).unwrap();
        let result = project_file_content(&root, name).unwrap();
        assert_eq!(result["kind"], "text", "{name}: {result}");
        assert_eq!(result["text"], if bytes.is_empty() { "" } else { text });
        assert_eq!(result["size"], bytes.len());
        assert_eq!(result["truncated"], false);
    }
    for (name, bytes) in [
        ("binary.log", b"a\0b".as_slice()),
        ("invalid.log", b"\xff\x00".as_slice()),
        ("broken-utf16.log", b"\xff\xfe\x41".as_slice()),
        ("broken-surrogate.log", b"\xff\xfe\x3d\xd8".as_slice()),
    ] {
        std::fs::write(root.join(name), bytes).unwrap();
        let result = project_file_content(&root, name).unwrap();
        assert_eq!(result["kind"], "binary", "{name}: {result}");
        assert!(result.get("text").is_none());
    }
}

#[test]
fn project_files_log_preview_bounds_large_files_and_keeps_character_boundaries() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let text = format!("{}中文", "a".repeat(MAX_TEXT_BYTES - 1));
    std::fs::write(root.join("large.log"), &text).unwrap();
    let result = project_file_content(&root, "large.log").unwrap();
    assert_eq!(result["kind"], "text");
    assert_eq!(result["size"], text.len());
    assert_eq!(result["truncated"], true);
    assert_eq!(
        result["text"].as_str().unwrap(),
        &text[..MAX_TEXT_BYTES - 1]
    );
    assert!(result["message"].as_str().unwrap().contains("4 MiB"));

    // UTF-16 前缀恰好切在 emoji 的高代理之后，不能补乱码或拒绝整份日志。
    let unit_count = (MAX_TEXT_BYTES - 4) / 2;
    let mut utf16 = vec![0xff, 0xfe];
    for _ in 0..unit_count {
        utf16.extend([b'A', 0]);
    }
    utf16.extend([0x3d, 0xd8, 0x00, 0xde]);
    std::fs::write(root.join("large-utf16.log"), &utf16).unwrap();
    let result = project_file_content(&root, "large-utf16.log").unwrap();
    assert_eq!(result["kind"], "text");
    assert_eq!(result["truncated"], true);
    assert_eq!(result["text"].as_str().unwrap(), "A".repeat(unit_count));

    // UTF-16 转成 UTF-8 后也受 4 MiB 展示上限约束，不能超过网页允许的正文总量。
    let mut utf16 = vec![0xff, 0xfe];
    for _ in 0..MAX_TEXT_BYTES / 3 + 1 {
        utf16.extend([0x2d, 0x4e]);
    }
    std::fs::write(root.join("expanded.log"), &utf16).unwrap();
    let result = project_file_content(&root, "expanded.log").unwrap();
    assert_eq!(result["kind"], "text");
    assert_eq!(result["truncated"], true);
    assert_eq!(
        result["text"].as_str().unwrap().len(),
        MAX_TEXT_BYTES / 3 * 3
    );
    assert!(read_local(&root, "large.log").unwrap().bytes().is_empty());
}

#[test]
fn project_files_preview_limits_and_binary_types() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    std::fs::write(root.join("binary.dat"), b"a\0b").unwrap();
    assert_eq!(
        project_file_content(&root, "binary.dat").unwrap()["kind"],
        "binary"
    );
    let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=").unwrap();
    std::fs::write(root.join("image.png"), &png).unwrap();
    let image = project_file_content(&root, "image.png").unwrap();
    assert_eq!(image["kind"], "image");
    assert!(
        image["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    std::fs::write(
        root.join("design.svg"),
        br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>"#,
    )
    .unwrap();
    let svg = project_file_content(&root, "design.svg").unwrap();
    assert_eq!(svg["kind"], "image");
    assert_eq!(svg["mime"], "image/svg+xml");
    assert!(
        svg["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,")
    );
    let text = "中".repeat(MAX_TEXT_BYTES / 3 - 50);
    std::fs::write(root.join("large.txt"), text).unwrap();
    let large = project_file_content(&root, "large.txt").unwrap();
    assert_eq!(large["kind"], "text");
    assert_eq!(large["truncated"], false);
    assert_eq!(
        large["text"].as_str().unwrap().len(),
        MAX_TEXT_BYTES / 3 * 3 - 150
    );
    File::create(root.join("huge.txt"))
        .unwrap()
        .set_len(MAX_IMAGE_BYTES as u64 + 1)
        .unwrap();
    assert_eq!(
        project_file_content(&root, "huge.txt").unwrap()["kind"],
        "unsupported"
    );
    std::fs::write(root.join("page.html"), "<script>alert(1)</script>").unwrap();
    assert_eq!(
        project_file_content(&root, "page.html").unwrap()["kind"],
        "text"
    );
}

async fn fixture_conflict_index(repo: &Repository, path: &str, stages: &[(u8, &str)]) {
    use tokio::io::AsyncWriteExt;
    let mut entries = Vec::new();
    for (stage, content) in stages {
        let source = format!("conflict-stage-{stage}.txt");
        std::fs::write(repo.root.join(&source), content.as_bytes()).unwrap();
        let output = git_unchecked(&repo.root, &["hash-object", "-w", "--", &source], 256)
            .await
            .unwrap();
        assert!(output.success);
        let oid = String::from_utf8(output.bytes).unwrap().trim().to_owned();
        assert!(valid_oid(&oid));
        entries.push((*stage, oid));
    }
    // The initial zero-mode entry removes earlier stages when the same
    // fixture is changed from UU to a delete/modify conflict.
    let mut input = format!("0 {}\t{path}\0", "0".repeat(entries[0].1.len()));
    for (stage, oid) in entries {
        input.push_str(&format!("100644 {oid} {stage}\t{path}\0"));
    }
    let mut command = crate::process::hidden_tokio_command("git");
    command
        .args(["-c", "core.fsmonitor=false", "-c"])
        .arg(if cfg!(windows) {
            "core.hooksPath=NUL"
        } else {
            "core.hooksPath=/dev/null"
        })
        .args(["update-index", "-z", "--index-info"])
        .current_dir(&repo.root)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, _) in std::env::vars_os().filter(|(key, _)| {
        key.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
    }) {
        command.env_remove(key);
    }
    command.env("GIT_CONFIG_NOSYSTEM", "1").env(
        "GIT_CONFIG_GLOBAL",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
    );
    let mut child = command.spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(input.as_bytes()).await.unwrap();
    drop(stdin);
    let output = tokio::time::timeout(GIT_TIMEOUT, child.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn workspace_status_preserves_nul_paths_and_both_sections() {
    let snapshot = parse_status(
        b"MM \xe4\xb8\xad\xe6\x96\x87 file.txt\0R  new\nname.txt\0old name.txt\0?? literal[1].txt\0UU conflict.txt\0",
        false,
    ).unwrap();
    assert_eq!(snapshot.files.len(), 5);
    assert_eq!(snapshot.files[0].path, "中文 file.txt");
    assert_eq!(snapshot.files[0].section, "staged");
    assert_eq!(snapshot.files[1].section, "unstaged");
    assert_eq!(snapshot.files[2].path, "new\nname.txt");
    assert_eq!(snapshot.files[2].old_path.as_deref(), Some("old name.txt"));
    assert_eq!(snapshot.files[3].section, "untracked");
    assert_eq!(snapshot.files[4].status, "U");
}

#[test]
fn workspace_git_path_config_preserves_priority_empty_values_and_path_text() {
    let config = parse_git_path_config(
        b"core.attributesfile\n/first\0core.excludesfile\nignore\nrules\0core.attributesfile\n/final attrs\0",
    )
    .unwrap();
    assert_eq!(
        config,
        [
            "core.excludesfile=ignore\nrules",
            "core.attributesfile=/final attrs",
        ]
    );
    assert_eq!(
        parse_git_path_config(b"core.attributesfile\n\0").unwrap(),
        ["core.attributesfile="]
    );
    assert!(parse_git_path_config(b"filter.test.clean\ncommand\0").is_err());
    assert!(parse_git_path_config(b"core.attributesfile\0").is_err());
    assert!(parse_git_path_config(b"core.attributesfile\n\xff\0").is_err());
}

#[tokio::test]
async fn workspace_global_ignores_match_git_in_an_isolated_home() {
    run_isolated_home_child_test(
        "workspace::tests::workspace_global_ignore_fixture_child",
        "ELVES_WORKSPACE_IGNORE_TEST_ROOT",
        "隔离忽略规则回归失败",
    )
    .await;
}

#[tokio::test]
#[ignore = "仅由隔离 HOME 的父测试调用，不改宿主 Git 配置"]
async fn workspace_global_ignore_fixture_child() {
    let Ok(fixture) = std::env::var("ELVES_WORKSPACE_IGNORE_TEST_ROOT") else {
        return;
    };
    let fixture = PathBuf::from(fixture);
    let root = fixture.join("repo");
    let home = fixture.join("home");
    let ignore_directory = home.join("ignore rules");
    let xdg_git = fixture.join("xdg/git");
    for directory in [&root, &ignore_directory, &xdg_git] {
        std::fs::create_dir_all(directory).unwrap();
    }
    std::fs::write(
        home.join(".gitconfig"),
        "[include]\npath = ignore-settings.gitconfig\n[core]\nautocrlf = false\n",
    )
    .unwrap();
    let included = home.join("ignore-settings.gitconfig");
    std::fs::write(
        &included,
        "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\n",
    )
    .unwrap();
    std::fs::write(ignore_directory.join("global.ignore"), ".factorypath\n").unwrap();
    assert!(
        git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    std::fs::write(root.join(".factorypath"), "ignored editor configuration").unwrap();
    std::fs::write(root.join("Visible.java"), "before\n").unwrap();
    std::fs::write(root.join("local-only.tmp"), "local ignore candidate").unwrap();

    async fn compare_status(root: &Path) -> Vec<ChangeEntry> {
        let args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
        let normal = git_process_with_config_sources(root, &args, MAX_STATUS_BYTES, &[], true)
            .await
            .unwrap();
        let remote = git_unchecked(root, &args, MAX_STATUS_BYTES).await.unwrap();
        assert!(normal.success && remote.success);
        let normal = parse_status(&normal.bytes, normal.truncated).unwrap().files;
        let remote = parse_status(&remote.bytes, remote.truncated).unwrap().files;
        assert_eq!(remote, normal);
        remote
    }
    let files = compare_status(&root).await;
    assert!(files.iter().all(|file| file.path != ".factorypath"));
    assert!(files.iter().any(|file| file.path == "Visible.java"));

    // 仓库的显式设置优先于全局设置，不能把全局忽略文件直接强加到所有仓库。
    let local_ignore = fixture.join("local.ignore");
    std::fs::write(&local_ignore, "local-only.tmp\n").unwrap();
    assert!(
        git_unchecked(
            &root,
            &[
                "config",
                "core.excludesFile",
                local_ignore.to_str().unwrap()
            ],
            16 * 1024
        )
        .await
        .unwrap()
        .success
    );
    let files = compare_status(&root).await;
    assert!(files.iter().any(|file| file.path == ".factorypath"));
    assert!(files.iter().all(|file| file.path != "local-only.tmp"));
    assert!(
        git_unchecked(
            &root,
            &["config", "--unset", "core.excludesFile"],
            16 * 1024
        )
        .await
        .unwrap()
        .success
    );

    // 未配置路径时保留 Git 默认的 XDG 忽略规则；显式空值同样按 Git 原生行为处理。
    std::fs::write(&included, "[core]\n").unwrap();
    std::fs::write(xdg_git.join("ignore"), ".factorypath\n").unwrap();
    compare_status(&root).await;
    std::fs::write(&included, "[core]\nexcludesFile = \"\"\n").unwrap();
    compare_status(&root).await;
    assert!(
        git_safe_read_config(&root)
            .await
            .unwrap()
            .contains(&"core.excludesfile=".to_owned())
    );

    // 全局 binary 属性必须保留；否则 autocrlf 会使未改动的 CRLF 资源被误判为修改。
    let attribute_directory = home.join("attribute rules");
    std::fs::create_dir_all(&attribute_directory).unwrap();
    let global_attributes = attribute_directory.join("global.attributes");
    std::fs::write(&global_attributes, "*.asset binary\n").unwrap();
    std::fs::write(
        home.join(".gitconfig"),
        "[core]\nautocrlf = true\n[include]\npath = ignore-settings.gitconfig\n",
    )
    .unwrap();
    std::fs::write(
        &included,
        "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\nattributesFile = \"~/attribute rules/global.attributes\"\n",
    )
    .unwrap();
    let asset = root.join("font.asset");
    std::fs::write(&asset, "font header\r\nfont payload\r\n").unwrap();
    assert!(
        git_process_with_config_sources(&root, &["add", "--", "font.asset"], 16 * 1024, &[], true,)
            .await
            .unwrap()
            .success
    );
    let original_index = std::fs::read(root.join(".git/index")).unwrap();
    let files = compare_status(&root).await;
    assert!(
        files
            .iter()
            .any(|file| file.path == "font.asset" && file.section == "staged")
    );
    assert!(
        files
            .iter()
            .all(|file| file.path != "font.asset" || file.section != "unstaged")
    );
    assert_eq!(
        git_safe_read_config(&root)
            .await
            .unwrap()
            .into_iter()
            .find_map(|value| value
                .strip_prefix("core.attributesfile=")
                .map(PathBuf::from))
            .unwrap(),
        global_attributes
    );

    // 保留 binary 规则不能漏报真实内容变化。
    std::fs::write(&asset, "changed font header\r\nfont payload\r\n").unwrap();
    let files = compare_status(&root).await;
    assert!(
        files.iter().any(|file| file.path == "font.asset"
            && file.section == "unstaged"
            && file.status == "M")
    );

    // 仓库配置优先于全局属性文件；取消显式配置后继续保留 Git 的 XDG 默认规则。
    let local_attributes = fixture.join("repository.attributes");
    std::fs::write(&local_attributes, "*.asset text\n").unwrap();
    assert!(
        git_unchecked(
            &root,
            &[
                "config",
                "core.attributesFile",
                local_attributes.to_str().unwrap(),
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    compare_status(&root).await;
    assert_eq!(
        git_safe_read_config(&root)
            .await
            .unwrap()
            .into_iter()
            .find_map(|value| value
                .strip_prefix("core.attributesfile=")
                .map(PathBuf::from))
            .unwrap(),
        local_attributes
    );
    assert!(
        git_unchecked(
            &root,
            &["config", "--unset", "core.attributesFile"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    std::fs::write(&included, "[core]\n").unwrap();
    std::fs::write(xdg_git.join("attributes"), "*.asset binary\n").unwrap();
    compare_status(&root).await;
    std::fs::write(&included, "[core]\nattributesFile = \"\"\n").unwrap();
    compare_status(&root).await;
    assert!(
        git_safe_read_config(&root)
            .await
            .unwrap()
            .contains(&"core.attributesfile=".to_owned())
    );
    assert_eq!(
        std::fs::read(root.join(".git/index")).unwrap(),
        original_index,
        "状态读取不能更新用户的暂存索引"
    );

    // 恢复属性和忽略规则不能恢复会执行命令的全局过滤器。
    std::fs::write(
        &included,
        "[core]\nexcludesFile = \"~/ignore rules/global.ignore\"\nattributesFile = \"~/attribute rules/global.attributes\"\n[filter \"guard-test\"]\nclean = workspace-global-filter-that-must-not-execute\nrequired = true\n",
    )
    .unwrap();
    std::fs::write(root.join(".gitattributes"), "* filter=guard-test\n").unwrap();
    assert!(
        git_unchecked(&root, &["add", "--", "Visible.java"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    std::fs::write(root.join("Visible.java"), "after\n").unwrap();
    let diff = git_unchecked(
        &root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            "Visible.java",
        ],
        16 * 1024,
    )
    .await
    .unwrap();
    assert!(diff.success);
    assert!(String::from_utf8_lossy(&diff.bytes).contains("+after"));
}

#[test]
fn workspace_content_identifiers_preserve_paths_and_truncation() {
    let oid = "1".repeat(40);
    let other = "2".repeat(40);
    let zero = "0".repeat(40);
    let raw = format!(
        ":100644 100755 {oid} {oid} M\0权限 [1].sh\0\
             :100644 100755 {oid} {oid} M\0path\twith\ncontrols.txt\0\
             :100644 100644 {oid} {other} M\0modified.bin\0\
             :000000 100644 {zero} {oid} A\0new.txt\0\
             :100644 120000 {oid} {oid} T\0type-change.txt\0\
             :100644 100755 {zero} {zero} M\0unknown.txt\0\
             :100644 100755 {oid} {oid} M\0incomplete"
    );
    let paths = contentless_index_paths(raw.as_bytes());
    assert_eq!(
        paths,
        HashSet::from([
            "权限 [1].sh".to_owned(),
            "path\twith\ncontrols.txt".to_owned()
        ])
    );
}

#[tokio::test]
async fn workspace_lists_omit_permission_only_modifications() {
    let (_fixture, _state, mut repo) = fixture_repo().await;
    for (path, content) in [
        ("权限 [1].sh", b"same\n".as_slice()),
        ("mode-binary.bin", b"\0same"),
        ("mode-and-content.sh", b"before\n"),
        ("both-sections.sh", b"before\n"),
        ("binary.bin", b"\0before"),
        ("empty-deleted.txt", b""),
    ] {
        std::fs::write(repo.root.join(path), content).unwrap();
    }
    for args in [&["add", "--all"][..], &["write-tree"][..]] {
        let output = git_unchecked(&repo.root, args, 16 * 1024).await.unwrap();
        assert!(output.success);
        if args[0] == "write-tree" {
            repo.head = Some(git_commit_tree_to_head(&repo.root, "Workspace fixture", false).await);
        }
    }
    std::fs::write(repo.root.join("mode-and-content.sh"), b"after\n").unwrap();
    assert!(
        git_unchecked(&repo.root, &["add", "--", "mode-and-content.sh"], 16 * 1024,)
            .await
            .unwrap()
            .success
    );
    assert!(
        git_unchecked(
            &repo.root,
            &[
                "update-index",
                "--chmod=+x",
                "--",
                "权限 [1].sh",
                "mode-binary.bin",
                "mode-and-content.sh",
                "both-sections.sh",
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    std::fs::write(repo.root.join("both-sections.sh"), b"working\n").unwrap();
    std::fs::write(repo.root.join("binary.bin"), b"\0after").unwrap();
    std::fs::write(repo.root.join("empty-new.txt"), b"").unwrap();
    std::fs::remove_file(repo.root.join("empty-deleted.txt")).unwrap();
    // 临时仓库的文件为非可执行状态，因此还覆盖 index 与工作目录之间的权限差异。
    assert!(
        git_unchecked(&repo.root, &["config", "core.filemode", "true"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    let index = std::fs::read(repo.root.join(".git/index")).unwrap();
    let snapshot = repo.snapshot().await.unwrap();
    let contains = |path: &str, section: &str| {
        snapshot
            .files
            .iter()
            .any(|entry| entry.path == path && entry.section == section)
    };
    assert!(!contains("权限 [1].sh", "staged"));
    assert!(!contains("权限 [1].sh", "unstaged"));
    assert!(!contains("mode-binary.bin", "staged"));
    assert!(!contains("mode-binary.bin", "unstaged"));
    assert!(!contains("both-sections.sh", "staged"));
    assert!(contains("both-sections.sh", "unstaged"));
    assert!(contains("mode-and-content.sh", "staged"));
    assert!(!contains("mode-and-content.sh", "unstaged"));
    assert!(contains("binary.bin", "unstaged"));
    assert!(contains("empty-deleted.txt", "unstaged"));
    assert!(contains("empty-new.txt", "untracked"));
    assert_eq!(std::fs::read(repo.root.join(".git/index")).unwrap(), index);
}

#[test]
fn workspace_if_revision_requires_lowercase_sha256() {
    assert_eq!(requested_revision(&json!({})).unwrap(), None);
    let valid = "0123456789abcdef".repeat(4);
    let payload = json!({"ifRevision": valid});
    assert_eq!(requested_revision(&payload).unwrap(), Some(valid.as_str()));
    for invalid in [
        Value::Null,
        json!(0),
        json!(true),
        json!([]),
        json!({}),
        json!(""),
        json!("a".repeat(63)),
        json!("a".repeat(65)),
        json!("A".repeat(64)),
        json!("g".repeat(64)),
        json!(format!("{} ", "a".repeat(63))),
        json!("中".repeat(64)),
    ] {
        assert_eq!(
            requested_revision(&json!({"ifRevision": invalid}))
                .unwrap_err()
                .status_code(),
            400
        );
    }
}

#[test]
fn workspace_revision_is_stable_root_scoped_and_compact() {
    let payload = json!({
        "ok": true,
        "root": "repo-one",
        "path": "large.txt",
        "section": "unstaged",
        "kind": "text",
        "diff": "+content\n".repeat(1_000),
        "before": {"exists": true, "size": 7},
        "after": {"exists": true, "size": 8},
        "truncated": false,
        "message": null,
    });
    let full = revision_payload(payload.clone(), None).unwrap();
    let revision = full["revision"].as_str().unwrap();
    assert!(requested_revision(&json!({"ifRevision": revision})).is_ok());
    assert_eq!(revision_payload(payload.clone(), None).unwrap(), full);
    assert_eq!(revision_payload(full.clone(), None).unwrap(), full);
    let compact = revision_payload(payload.clone(), Some(revision)).unwrap();
    assert_eq!(
        compact,
        json!({"ok":true,"notModified":true,"revision":revision,"root":"repo-one"})
    );
    assert!(serde_json::to_vec(&compact).unwrap().len() < 180);
    let mut other_root = payload;
    other_root["root"] = json!("repo-two");
    let changed = revision_payload(other_root, Some(revision)).unwrap();
    assert_ne!(changed["revision"], full["revision"]);
    assert!(changed.get("notModified").is_none());
    assert!(changed["diff"].is_string());
}

#[test]
fn workspace_paths_reject_escape_and_git_metadata() {
    for path in [
        "/etc/passwd",
        "C:/secret",
        "../secret",
        "a/../b",
        ".git/config",
        "a/.GIT/index",
        "a\\b",
        "a:b",
        "a//b",
        "a./b",
    ] {
        assert!(!safe_relative_path(path), "{path}");
    }
    assert!(safe_relative_path("目录/a b\n[1].txt"));
}

#[test]
fn workspace_status_drops_incomplete_truncated_rename() {
    let snapshot = parse_status(b" M first.txt\0R  second.txt\0old", true).unwrap();
    assert_eq!(snapshot.files.len(), 1);
    assert!(snapshot.truncated);
}

#[test]
fn workspace_raster_mime_and_svg_preview_are_restricted() {
    assert_eq!(raster_mime(b"\x89PNG\r\n\x1a\nrest"), Some("image/png"));
    assert_eq!(raster_mime(b"<svg onload='alert(1)'>"), None);
    assert_eq!(raster_mime(b"<html>"), None);
    assert!(
        svg_preview_bytes(
            "safe.svg",
            br#"<svg viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>"#
        )
        .is_some()
    );
    assert!(svg_preview_bytes("unsafe.svg", br#"<svg><script>alert(1)</script></svg>"#).is_none());
    assert!(
        svg_preview_bytes(
            "unsafe.svg",
            br#"<svg><image href="https://example.com/a.png"/></svg>"#
        )
        .is_none()
    );
    assert!(svg_preview_bytes("safe.txt", br#"<svg></svg>"#).is_none());
    assert!(!is_text(b"a\0b"));
}

#[test]
fn workspace_ico_preview_supports_png_and_dib_frames_and_rejects_corrupt_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();

    // 1. 真实多帧 PNG 压缩 ICO（官方 elves-app-icon.ico，含 16..256 八档）
    let app_ico = std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/elves/src-tauri/icons/elves-app-icon.ico"),
    )
    .unwrap();
    std::fs::write(root.join("app.ico"), &app_ico).unwrap();
    assert_eq!(raster_mime(&app_ico), Some("image/x-icon"));
    assert_eq!(
        browser_file_mime("app.ico", &app_ico),
        ("image/x-icon", false)
    );
    let mut f = File::open(root.join("app.ico")).unwrap();
    let caps = preview::probe_disk_file(&mut f, "app.ico").unwrap();
    assert!(caps.can_preview);
    assert!(caps.can_open_browser_desktop);
    assert!(caps.can_open_browser_android);
    assert!(!caps.is_text_like);
    let inspected = preview::inspect_default_for_test(root, "app.ico", true).unwrap();
    assert_eq!(inspected["kind"], "picture");
    assert_eq!(inspected["mime"], "image/x-icon");
    assert_eq!(inspected["width"], 256);
    assert_eq!(inspected["height"], 256);

    // 2. 传统 BMP/DIB 帧 ICO（32×32，DIB biHeight=64）
    let mut dib_ico = vec![0u8; 6 + 16 + 40];
    dib_ico[2] = 1; // idType = ICO
    dib_ico[4] = 1; // idCount = 1
    dib_ico[6] = 32; // width
    dib_ico[7] = 32; // height
    dib_ico[12..14].copy_from_slice(&32u16.to_le_bytes()); // bpp
    dib_ico[14..18].copy_from_slice(&40u32.to_le_bytes()); // dwBytesInRes
    dib_ico[18..22].copy_from_slice(&22u32.to_le_bytes()); // dwImageOffset
    dib_ico[22..26].copy_from_slice(&40u32.to_le_bytes()); // biSize
    dib_ico[26..30].copy_from_slice(&32i32.to_le_bytes()); // biWidth
    dib_ico[30..34].copy_from_slice(&64i32.to_le_bytes()); // biHeight = 2*32
    dib_ico[34..36].copy_from_slice(&1u16.to_le_bytes()); // biPlanes
    std::fs::write(root.join("classic.ico"), &dib_ico).unwrap();
    let mut df = File::open(root.join("classic.ico")).unwrap();
    let dcaps = preview::probe_disk_file(&mut df, "classic.ico").unwrap();
    assert!(dcaps.can_preview);
    let dinspected = preview::inspect_default_for_test(root, "classic.ico", false).unwrap();
    assert_eq!(dinspected["kind"], "picture");
    assert_eq!(dinspected["mime"], "image/x-icon");
    assert_eq!(dinspected["width"], 32);
    assert_eq!(dinspected["height"], 32);
    assert!(dinspected["thumbnail"].is_null());

    // 3. Git 变更两侧支持 ICO 图片差异预览与 data:image/x-icon;base64,...
    let before = Side::absent();
    let after = Side::regular(dib_ico.len() as u64, dib_ico.clone(), false, None);
    assert!(matches!(
        classify_change_sides(&before, &after, "classic.ico", "classic.ico"),
        ChangeDiffClass::ImagePreview
    ));
    let side_json = after.public(true, "classic.ico");
    assert_eq!(side_json["mime"], "image/x-icon");
    assert!(
        side_json["dataUrl"]
            .as_str()
            .is_some_and(|v| v.starts_with("data:image/x-icon;base64,"))
    );

    // 4. 拒绝损坏/伪造 ICO 与 .cur 光标头
    std::fs::write(root.join("fake.ico"), b"not an icon").unwrap();
    assert_eq!(
        browser_file_mime("fake.ico", b"not an icon"),
        ("application/octet-stream", false)
    );
    let mut ff = File::open(root.join("fake.ico")).unwrap();
    assert!(
        !preview::probe_disk_file(&mut ff, "fake.ico")
            .unwrap()
            .can_preview
    );

    let mut oob_ico = dib_ico.clone();
    oob_ico[14..18].copy_from_slice(&9999u32.to_le_bytes());
    std::fs::write(root.join("oob.ico"), &oob_ico).unwrap();
    let mut of = File::open(root.join("oob.ico")).unwrap();
    assert!(
        !preview::probe_disk_file(&mut of, "oob.ico")
            .unwrap()
            .can_preview
    );

    let mut cur = dib_ico.clone();
    cur[2] = 2; // CUR
    assert_eq!(raster_mime(&cur), None);
}

#[test]
fn workspace_added_diff_is_bounded() {
    let bytes = vec![b'a'; MAX_DIFF_BYTES];
    let diff = added_diff("large.txt", &bytes);
    assert!(diff.truncated);
    assert!(diff.bytes.len() <= MAX_DIFF_BYTES);
    let diff = added_diff("new.txt", b"one\ntwo");
    let text = String::from_utf8(diff.bytes).unwrap();
    assert!(text.contains("@@ -0,0 +1,2 @@"));
    assert!(text.contains("+one\n+two\n\\ No newline at end of file"));
}

#[tokio::test]
async fn git_output_is_truncated_at_limit() {
    let fixture = fixture_dir();
    let output = git_process(fixture.path(), &["--version"], 3, &[])
        .await
        .unwrap();
    assert_eq!(output.bytes, b"git");
    assert!(output.truncated);
    assert!(output.success);
}

#[test]
fn workspace_local_reads_are_bounded_and_detect_missing_files() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    assert!(!read_local(&root, "missing.txt").unwrap().exists());
    std::fs::write(root.join("small.txt"), b"content").unwrap();
    assert_eq!(read_local(&root, "small.txt").unwrap().bytes(), b"content");
    let file = File::create(root.join("large.bin")).unwrap();
    file.set_len(MAX_IMAGE_BYTES as u64 + 1).unwrap();
    let side = read_local(&root, "large.bin").unwrap();
    assert!(side.is_truncated());
    assert!(side.bytes().is_empty());
}

#[test]
fn workspace_image_sides_preserve_missing_and_actual_mime() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    std::fs::write(root.join("image.png"), b"\x89PNG\r\n\x1a\npayload").unwrap();
    let side = read_local(&root, "image.png").unwrap();
    let value = side.public(true, "image.png");
    assert_eq!(value["mime"], "image/png");
    assert!(
        value["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,")
    );
    let value = Side::absent().public(true, "image.png");
    assert_eq!(value["exists"], false);
    assert!(value["dataUrl"].is_null());
}

#[tokio::test]
async fn workspace_git_empty_head_index_and_literal_paths() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let output = git_unchecked(&root, &["init", "--quiet"], 16 * 1024)
        .await
        .unwrap();
    assert!(output.success);
    let name = "中文 [1] name.txt";
    std::fs::write(root.join(name), b"before\n").unwrap();
    let snapshot = git_status_snapshot(&root).await;
    assert_eq!(snapshot.files[0].path, name);
    assert_eq!(snapshot.files[0].section, "untracked");
    let output = git_unchecked(&root, &["add", "--", name], 16 * 1024)
        .await
        .unwrap();
    assert!(output.success);
    let original_index = std::fs::read(root.join(".git/index")).unwrap();
    std::fs::write(root.join(name), b"after\n").unwrap();
    // A failing configured clean driver must never execute during remote reads.
    std::fs::write(root.join(".gitattributes"), b"* filter=workspace-test\n").unwrap();
    for (key, value) in [
        (
            "filter.workspace-test.clean",
            "workspace-filter-that-must-not-execute",
        ),
        ("filter.workspace-test.required", "true"),
    ] {
        let output = git_unchecked(&root, &["config", key, value], 16 * 1024)
            .await
            .unwrap();
        assert!(output.success);
    }
    let snapshot = git_status_snapshot(&root).await;
    assert!(
        snapshot
            .files
            .iter()
            .any(|entry| entry.path == name && entry.section == "staged" && entry.status == "A")
    );
    assert!(
        snapshot
            .files
            .iter()
            .any(|entry| entry.path == name && entry.section == "unstaged" && entry.status == "M")
    );
    let output = git_unchecked(
        &root,
        &[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            name,
        ],
        MAX_DIFF_BYTES,
    )
    .await
    .unwrap();
    assert!(output.success);
    assert!(String::from_utf8_lossy(&output.bytes).contains("+before"));
    assert_eq!(
        std::fs::read(root.join(".git/index")).unwrap(),
        original_index
    );
    std::fs::remove_file(root.join(name)).unwrap();
    let snapshot = git_status_snapshot(&root).await;
    assert!(
        snapshot
            .files
            .iter()
            .any(|entry| entry.path == name && entry.section == "unstaged" && entry.status == "D")
    );
}

#[tokio::test]
async fn workspace_details_use_index_worktree_images_deletions_and_binary() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::write(repo.root.join("notes.txt"), b"index version\n").unwrap();
    std::fs::write(repo.root.join("deleted.txt"), b"deleted index content\n").unwrap();
    std::fs::write(repo.root.join("binary.bin"), b"\0index").unwrap();
    image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 0, 255, 255]))
        .save(repo.root.join("picture.png"))
        .unwrap();
    let added = git_unchecked(
        &repo.root,
        &[
            "add",
            "--",
            "notes.txt",
            "deleted.txt",
            "binary.bin",
            "picture.png",
        ],
        16 * 1024,
    )
    .await
    .unwrap();
    assert!(added.success);
    let original_index = std::fs::read(repo.root.join(".git/index")).unwrap();
    std::fs::write(repo.root.join("notes.txt"), b"working version\n").unwrap();
    std::fs::write(repo.root.join("binary.bin"), b"\0working").unwrap();
    std::fs::remove_file(repo.root.join("deleted.txt")).unwrap();
    image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 255, 0, 255]))
        .save(repo.root.join("picture.png"))
        .unwrap();

    let staged = fixture_detail(&repo, "notes.txt", "staged").await;
    assert_eq!(staged["kind"], "text");
    assert_eq!(staged["before"]["exists"], false);
    assert!(staged["diff"].as_str().unwrap().contains("+index version"));
    assert!(!staged["diff"].as_str().unwrap().contains("working version"));
    let unstaged = fixture_detail(&repo, "notes.txt", "unstaged").await;
    assert!(
        unstaged["diff"]
            .as_str()
            .unwrap()
            .contains("-index version")
    );
    assert!(
        unstaged["diff"]
            .as_str()
            .unwrap()
            .contains("+working version")
    );

    let unstaged_image = fixture_detail(&repo, "picture.png", "unstaged").await;
    assert_eq!(unstaged_image["kind"], "image");
    let pixel = |value: &Value| {
        let encoded = value["dataUrl"]
            .as_str()
            .unwrap()
            .split_once(',')
            .unwrap()
            .1;
        let bytes = STANDARD.decode(encoded).unwrap();
        image::load_from_memory(&bytes)
            .unwrap()
            .to_rgba8()
            .get_pixel(0, 0)
            .0
    };
    assert_eq!(pixel(&unstaged_image["before"]), [0, 0, 255, 255]);
    assert_eq!(pixel(&unstaged_image["after"]), [0, 255, 0, 255]);
    let staged_image = fixture_detail(&repo, "picture.png", "staged").await;
    assert_eq!(staged_image["before"]["exists"], false);
    assert_eq!(pixel(&staged_image["after"]), [0, 0, 255, 255]);

    std::fs::write(
        repo.root.join("design.svg"),
        br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>"#,
    )
    .unwrap();
    let svg = fixture_detail(&repo, "design.svg", "untracked").await;
    assert_eq!(svg["kind"], "image");
    assert_eq!(svg["after"]["mime"], "image/svg+xml");
    assert!(
        svg["after"]["dataUrl"]
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,")
    );

    let deleted = fixture_detail(&repo, "deleted.txt", "unstaged").await;
    assert_eq!(deleted["before"]["exists"], true);
    assert_eq!(deleted["after"]["exists"], false);
    assert!(
        deleted["diff"]
            .as_str()
            .unwrap()
            .contains("-deleted index content")
    );
    let binary = fixture_detail(&repo, "binary.bin", "unstaged").await;
    assert_eq!(binary["kind"], "binary");
    assert_eq!(binary["before"]["size"], 6);
    assert_eq!(binary["after"]["size"], 8);
    assert_eq!(binary["after"]["mime"], "application/octet-stream");
    assert!(binary["after"]["dataUrl"].is_null());
    assert_eq!(
        std::fs::read(repo.root.join(".git/index")).unwrap(),
        original_index
    );
}

#[tokio::test]
async fn workspace_large_text_and_replaced_directory_are_explicit() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::write(repo.root.join("large.txt"), vec![b'a'; 700 * 1024]).unwrap();
    let detail = fixture_detail(&repo, "large.txt", "untracked").await;
    assert_eq!(detail["kind"], "text");
    assert_eq!(detail["truncated"], false);
    assert!(detail["diff"].as_str().unwrap().len() > 512 * 1024);
    assert!(detail["diff"].as_str().unwrap().len() <= MAX_DIFF_BYTES);

    std::fs::write(
        repo.root.join("too-large.txt"),
        vec![b'a'; MAX_TEXT_BYTES + 1],
    )
    .unwrap();
    let detail = fixture_detail(&repo, "too-large.txt", "untracked").await;
    assert_eq!(detail["kind"], "unsupported");
    assert_eq!(detail["truncated"], true);
    assert_eq!(detail["diff"], "");
    assert!(detail["message"].as_str().unwrap().contains("4 MiB"));

    std::fs::write(repo.root.join("replaced.txt"), b"index content\n").unwrap();
    assert!(
        git_unchecked(&repo.root, &["add", "--", "replaced.txt"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    let index = git_unchecked(
        &repo.root,
        &["ls-files", "--stage", "-z", "--", "replaced.txt"],
        16 * 1024,
    )
    .await
    .unwrap();
    let index = String::from_utf8(index.bytes).unwrap();
    let oid = index.split_whitespace().nth(1).unwrap();
    assert!(valid_oid(oid));
    // 用户要求放开符号链接预览限制：Git 120000 符号链接暂存变更可按文本差异预览，
    // 而被替换为目录的工作树文件在差异视图仍显式标为不支持并保留“目录”原因说明。
    let link = format!("120000,{oid},staged-link");
    assert!(
        git_unchecked(
            &repo.root,
            &["update-index", "--add", "--cacheinfo", &link],
            16 * 1024
        )
        .await
        .unwrap()
        .success
    );
    let symlink = fixture_detail(&repo, "staged-link", "staged").await;
    assert_eq!(symlink["kind"], "text");
    assert!(symlink["diff"].as_str().unwrap().contains("index content"));
    assert!(symlink["after"]["dataUrl"].is_null());
    // 带图片/SVG 扩展名的 Git 120000 符号链接同样按链接目标文本差异预览，不误报损坏图片或不安全 SVG。
    for image_link in ["staged-logo.png", "staged-icon.svg"] {
        let entry = format!("120000,{oid},{image_link}");
        assert!(
            git_unchecked(
                &repo.root,
                &["update-index", "--add", "--cacheinfo", &entry],
                16 * 1024
            )
            .await
            .unwrap()
            .success
        );
        let detail = fixture_detail(&repo, image_link, "staged").await;
        assert_eq!(detail["kind"], "text", "{image_link} 应按文本差异预览");
        assert_eq!(detail["after"]["mime"], "text/plain");
        assert!(detail["diff"].as_str().unwrap().contains("index content"));
    }
    std::fs::remove_file(repo.root.join("replaced.txt")).unwrap();
    std::fs::create_dir(repo.root.join("replaced.txt")).unwrap();
    let detail = fixture_detail(&repo, "replaced.txt", "unstaged").await;
    assert_eq!(detail["kind"], "unsupported");
    assert!(detail["message"].as_str().unwrap().contains("目录"));
}

#[test]
fn workspace_symlinks_and_directory_preview_follow_allowed_targets_and_block_unsafe() {
    let fixture = fixture_dir();
    let root = std::fs::canonicalize(fixture.path()).unwrap();
    let external_fixture = fixture_dir();
    let external = std::fs::canonicalize(external_fixture.path()).unwrap();

    std::fs::create_dir_all(root.join("docs/sub")).unwrap();
    std::fs::write(root.join("docs/readme.md"), "# 内部文档\n").unwrap();
    std::fs::write(root.join("docs/sub/note.txt"), "nested").unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".git/config"), "[core]\n").unwrap();

    std::fs::create_dir_all(external.join("shared-dir/inner")).unwrap();
    std::fs::write(external.join("outside.txt"), "external file content").unwrap();
    std::fs::write(external.join("shared-dir/guide.md"), "# 共享目录文档\n").unwrap();
    std::fs::write(external.join("shared-dir/inner/deep.txt"), "deep text").unwrap();

    // 1. 普通目录可直接按目录列表预览（兼容 legacy 与 preview 两套入口），能力探测标记为可预览但不可按文件打开。
    let dir_preview = preview::inspect_default_for_test(&root, "docs", true).unwrap();
    assert_eq!(dir_preview["kind"], "directory");
    assert_eq!(dir_preview["format"], "目录");
    assert_eq!(dir_preview["count"], 2);
    assert!(
        dir_preview["fileVersion"]
            .as_str()
            .is_some_and(|v| v.len() == 64)
    );
    let legacy_dir = project_file_content(&root, "docs").unwrap();
    assert_eq!(legacy_dir["kind"], "directory");
    assert_eq!(legacy_dir["count"], 2);
    let dir_caps = probe_disk_capabilities_json(&root, "docs").unwrap();
    assert_eq!(dir_caps["exists"], true);
    assert_eq!(dir_caps["canPreview"], true);
    assert_eq!(dir_caps["canOpenIn"], false);
    assert_eq!(dir_caps["canReveal"], false);

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(external.join("outside.txt"), root.join("link-file.txt")).unwrap();
        symlink(external.join("shared-dir"), root.join("link-dir")).unwrap();
        symlink(root.join("docs"), root.join("link-loop-dir")).unwrap();
        symlink(root.join(".git/config"), root.join("link-git-config")).unwrap();
        symlink(
            external.join("does-not-exist.txt"),
            root.join("link-broken.txt"),
        )
        .unwrap();
        // 在外部共享目录内构造指向项目根的循环链接，验证 project_search 防环不死循环。
        symlink(&root, external.join("shared-dir/back-to-root")).unwrap();

        // 2. 文件树将合法符号链接按真实目标归类为 file / directory，将 .git 与断链归类为 unsupported。
        let listing = project_directory(&root, "").unwrap();
        let entries = listing["files"].as_array().unwrap();
        let find_entry = |name: &str| {
            entries
                .iter()
                .find(|item| item["name"] == name)
                .unwrap_or_else(|| panic!("missing entry {name}"))
        };
        assert_eq!(find_entry("link-file.txt")["kind"], "file");
        assert_eq!(
            find_entry("link-file.txt")["size"],
            "external file content".len()
        );
        assert_eq!(find_entry("link-dir")["kind"], "directory");
        assert_eq!(find_entry("link-git-config")["kind"], "unsupported");
        assert_eq!(find_entry("link-broken.txt")["kind"], "unsupported");

        // 3. 符号链接文件（指向项目外本机文件）支持内容预览、preview、浏览器与 Open in。
        let linked_legacy = project_file_content(&root, "link-file.txt").unwrap();
        assert_eq!(linked_legacy["kind"], "text");
        assert_eq!(linked_legacy["text"], "external file content");
        let linked_preview =
            preview::inspect_default_for_test(&root, "link-file.txt", true).unwrap();
        assert_eq!(linked_preview["kind"], "text");
        assert_eq!(linked_preview["text"], "external file content");
        assert!(open_in_file_path(&root, "link-file.txt").is_ok());
        assert!(local_browser_file_url(&root, "link-file.txt").is_ok());

        // 4. 符号链接目录支持展开、目录列表预览与子文件预览。
        let linked_dir_list = project_directory(&root, "link-dir").unwrap();
        assert!(
            linked_dir_list["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["name"] == "guide.md" && item["kind"] == "file")
        );

        // 5. project_search 跟随合法符号链接并防环，且任意深度常规目录均优先于浅层符号链接（避免 latest -> docs/sub 抢占原路径）。
        symlink(root.join("docs/sub"), root.join("latest-sub")).unwrap();
        assert_linked_dir_preview_search_and_harness_target(&root);
        let regular_search = project_search(&root, "docs/sub/note.txt").unwrap();
        assert!(
            regular_search["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["path"] == "docs/sub/note.txt"),
            "浅层符号链接不得抢占深层常规目录的搜索路径"
        );

        // 6. 指向 .git 的符号链接仍严格 403，断链返回 404。
        assert_eq!(
            open_local(&root, "link-git-config")
                .unwrap_err()
                .status_code(),
            403
        );
        assert_eq!(
            preview::inspect_default_for_test(&root, "link-git-config", true)
                .unwrap_err()
                .status_code(),
            403
        );
        assert_eq!(
            preview::inspect_default_for_test(&root, "link-broken.txt", true)
                .unwrap_err()
                .status_code(),
            404
        );

        // 7. Unix 管道（FIFO）等 OS 特殊文件继续以 422 拦截，不阻塞打开。
        let fifo_path = root.join("test.fifo");
        assert!(
            elves_core::process::hidden_command("mkfifo")
                .arg(&fifo_path)
                .status()
                .is_ok_and(|status| status.success()),
            "Unix 测试环境必须成功创建 FIFO，不得静默跳过 422 安全拦截断言"
        );
        assert_eq!(
            open_local(&root, "test.fifo").unwrap_err().status_code(),
            422
        );
        assert_eq!(
            preview::inspect_default_for_test(&root, "test.fifo", true)
                .unwrap_err()
                .status_code(),
            422
        );
    }

    #[cfg(windows)]
    {
        // Windows 目录联接（重解析点 0x400）无需管理员权限，可真实覆盖重解析点目录展开、目录预览、文件预览、防环搜索与 .git 拦截。
        let link_dir = root.join("link-dir");
        let link_git = root.join("link-git-dir");
        let back_loop = external.join("shared-dir").join("back-to-root");
        let make_junction = |link: &Path, target: &Path| {
            elves_core::process::hidden_command("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &link.to_string_lossy(),
                    &target.to_string_lossy(),
                ])
                .status()
                .is_ok_and(|status| status.success())
        };
        assert!(
            make_junction(&link_dir, &external.join("shared-dir")),
            "Windows 下必须成功创建 link-dir 目录联接，不得静默跳过目录重解析点安全断言"
        );
        assert!(
            make_junction(&back_loop, &root),
            "Windows 下必须成功创建 back-to-root 防环目录联接"
        );
        let listing = project_directory(&root, "").unwrap();
        let entries = listing["files"].as_array().unwrap();
        let entry = entries
            .iter()
            .find(|item| item["name"] == "link-dir")
            .expect("missing link-dir");
        assert_eq!(entry["kind"], "directory");

        assert_linked_dir_preview_search_and_harness_target(&root);

        let _ = std::fs::remove_dir(&back_loop);
        let _ = std::fs::remove_dir(&link_dir);

        // 浅层目录联接指向深层常规目录 docs/sub，验证搜索优先返回常规路径 docs/sub/note.txt 而非被浅层联接抢占。
        let shallow_junction = root.join("latest-sub");
        assert!(
            make_junction(&shallow_junction, &root.join("docs/sub")),
            "Windows 下必须成功创建 latest-sub 浅层目录联接"
        );
        let regular_search = project_search(&root, "docs/sub/note.txt").unwrap();
        assert!(
            regular_search["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["path"] == "docs/sub/note.txt"),
            "浅层目录联接不得抢占深层常规目录的搜索路径"
        );
        let _ = std::fs::remove_dir(&shallow_junction);

        assert!(
            make_junction(&link_git, &root.join(".git")),
            "Windows 下必须成功创建 link-git-dir 目录联接，不得静默跳过 .git 403 拦截断言"
        );
        let listing = project_directory(&root, "").unwrap();
        let entries = listing["files"].as_array().unwrap();
        let git_entry = entries
            .iter()
            .find(|item| item["name"] == "link-git-dir")
            .expect("missing link-git-dir");
        assert_eq!(git_entry["kind"], "unsupported");
        assert_eq!(
            open_local(&root, "link-git-dir/config")
                .unwrap_err()
                .status_code(),
            403
        );
        let _ = std::fs::remove_dir(&link_git);
    }

    // 8. 统一路径策略与 SideKind 强类型原语测试：
    // 核对逻辑/物理路径分离、目录与文件分支解析基准、以及图片/SVG 扩展名的 SymlinkTarget 永不走图片魔数分支。
    let resolved_doc = ResolvedWorkspacePath::resolve(&root, "docs/readme.md").unwrap();
    assert_eq!(resolved_doc.logical_root(), root.as_path());
    assert_eq!(resolved_doc.relative(), "docs/readme.md");
    assert_eq!(
        resolved_doc.physical_path(),
        Some(
            std::fs::canonicalize(root.join("docs/readme.md"))
                .unwrap()
                .as_path()
        )
    );
    assert_eq!(
        resolve_branch_dir(&root, "docs/readme.md", false),
        std::fs::canonicalize(root.join("docs")).unwrap()
    );
    assert_eq!(
        resolve_branch_dir(&root, "docs", true),
        std::fs::canonicalize(root.join("docs")).unwrap()
    );
    assert!(matches!(
        classify_entry(&root, &root.join("docs"), true).unwrap(),
        EntryTarget::Directory {
            canonical: Some(_),
            is_symlink: false
        }
    ));
    let symlink_png = Side::symlink_target(14, b"../assets/a.png".to_vec(), false);
    assert!(matches!(
        classify_change_sides(&Side::absent(), &symlink_png, "logo.png", "logo.png"),
        ChangeDiffClass::TextDiff
    ));
    assert_eq!(symlink_png.public(true, "logo.png")["mime"], "text/plain");
    assert!(symlink_png.public(true, "logo.png")["dataUrl"].is_null());
    let symlink_svg = Side::symlink_target(14, b"../assets/a.svg".to_vec(), false);
    assert!(matches!(
        classify_change_sides(&Side::absent(), &symlink_svg, "icon.svg", "icon.svg"),
        ChangeDiffClass::TextDiff
    ));
    assert_eq!(symlink_svg.public(true, "icon.svg")["mime"], "text/plain");

    #[cfg(target_os = "linux")]
    {
        // Linux 下字面以 " (deleted)" 结尾的未删除普通文件应经 (dev, ino) 核对放行，不误报 409。
        std::fs::write(root.join("notes (deleted)"), "literal deleted suffix").unwrap();
        let literal = project_file_content(&root, "notes (deleted)").unwrap();
        assert_eq!(literal["kind"], "text");
        assert_eq!(literal["text"], "literal deleted suffix");
    }
}

#[tokio::test]
async fn workspace_conflict_diff_uses_ours_and_standard_two_sided_hunks() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let path = "冲突 [1].txt";
    let stages = [
        (1, "common\nbase\n"),
        (2, "common\nours\n"),
        (3, "common\ntheirs\n"),
    ];
    fixture_conflict_index(&repo, path, &stages).await;
    std::fs::write(repo.root.join(path), b"common\nresolved\n").unwrap();
    let index = std::fs::read(repo.root.join(".git/index")).unwrap();

    // Reproduce the rejected combined format against a real multistage
    // index, then verify the API's replacement uses the stage-2 old side.
    let combined = git_unchecked(
        &repo.root,
        &["diff", "--cc", "--no-ext-diff", "--no-textconv", "--", path],
        MAX_DIFF_BYTES,
    )
    .await
    .unwrap();
    assert!(combined.success);
    assert!(String::from_utf8_lossy(&combined.bytes).contains("@@@ "));
    let detail = fixture_detail(&repo, path, "unstaged").await;
    assert_eq!(detail["kind"], "text");
    assert_eq!(detail["before"]["exists"], true);
    assert_eq!(detail["before"]["size"], stages[1].1.len());
    assert_eq!(detail["after"]["exists"], true);
    let diff = detail["diff"].as_str().unwrap();
    assert!(diff.lines().any(|line| line.starts_with("@@ -")));
    assert!(diff.lines().any(|line| line == "-ours"));
    assert!(diff.lines().any(|line| line == "+resolved"));
    assert!(!diff.contains("@@@"));
    assert!(!diff.contains("diff --cc"));
    assert!(!diff.contains("theirs"));
    assert_eq!(std::fs::read(repo.root.join(".git/index")).unwrap(), index);

    // Ours can be absent in a delete/modify conflict. Its preview must have
    // the same missing before side and addition semantics as its metadata.
    fixture_conflict_index(&repo, path, &[(1, stages[0].1), (3, stages[2].1)]).await;
    let detail = fixture_detail(&repo, path, "unstaged").await;
    assert_eq!(detail["before"]["exists"], false);
    let diff = detail["diff"].as_str().unwrap();
    assert!(diff.lines().any(|line| line.starts_with("@@ -0,0 ")));
    assert!(diff.lines().any(|line| line == "+common"));
    assert!(diff.lines().any(|line| line == "+resolved"));
    assert!(!diff.contains("@@@"));

    fixture_conflict_index(&repo, path, &stages).await;
    std::fs::remove_file(repo.root.join(path)).unwrap();
    let detail = fixture_detail(&repo, path, "unstaged").await;
    assert_eq!(detail["after"]["exists"], false);
    let diff = detail["diff"].as_str().unwrap();
    assert!(diff.lines().any(|line| line.starts_with("@@ -")));
    assert!(diff.lines().any(|line| line == "-ours"));
    assert!(!diff.contains("@@@"));
}

#[tokio::test]
async fn workspace_live_reads_keep_content_versions_and_recheck_authorization() {
    let (_fixture, _state_dir, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    std::fs::write(repo.root.join("live.txt"), b"first\n").unwrap();
    let query = json!({"threadId":"thread-1","live":true,"fresh":true,"allRepositories":true});
    let listing = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(query.clone()))
            .await
            .unwrap(),
    )
    .await;
    let detail_query = json!({"threadId":"thread-1","live":true,"fresh":true,"path":"live.txt","section":"untracked","repository":""});
    let before = fixture_response_json(
        change(
            State(state.clone()),
            headers.clone(),
            Json(detail_query.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(listing["watchId"], before["watchId"]);
    std::fs::write(repo.root.join("live.txt"), b"other\n").unwrap();
    let mut conditional = detail_query.clone();
    conditional["ifRevision"] = before["revision"].clone();
    let after = fixture_response_json(
        change(State(state.clone()), headers.clone(), Json(conditional))
            .await
            .unwrap(),
    )
    .await;
    assert_ne!(before["revision"], after["revision"]);
    assert!(after["diff"].as_str().unwrap().contains("+other"));
    let mut list_query = query.clone();
    list_query["ifRevision"] = listing["revision"].clone();
    let same = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(list_query))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(same["notModified"], true, "正文改变不伪造列表改变");
    assert!(same["watchId"].is_string(), "小响应仍续租同一目录监听");
    assert!(
        git_unchecked(&repo.root, &["add", "live.txt"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    assert_eq!(
        change(
            State(state.clone()),
            headers.clone(),
            Json(detail_query.clone())
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    let moved = fixture_response_json(
        changes(State(state.clone()), headers.clone(), Json(query))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(moved["files"][0]["section"], "staged");
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        change(State(state), headers, Json(detail_query))
            .await
            .unwrap_err()
            .status_code(),
        401
    );
}

#[tokio::test]
async fn workspace_live_native_notifications_invalidate_shared_reads() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let (_fixture, _state_dir, repo) = fixture_repo().await;
    let controller = &repo.authorization.controller;
    let registry = &controller.workspace.changes();
    let mut events = controller.tunnel.subscribe_events();
    let file = repo.root.join("live.txt");
    std::fs::write(&file, b"first\n").unwrap();
    let calls = AtomicUsize::new(0);
    let read = || {
        registry.read(repo.root.clone(), "probe".into(), false, Arc::downgrade(controller), || async {
        calls.fetch_add(1, Ordering::Relaxed);
        Ok(json!({"ok":true,"root":repo.root,"text":std::fs::read_to_string(&file).unwrap()}))
    })
    };
    let first = read().await.unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        while read().await.unwrap()["watchIntervalMs"] != 15000 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    std::fs::write(&file, b"other\n").unwrap();
    let after = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let value = read().await.unwrap();
            if value["text"] == "other\n" {
                break value;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(after["watchId"], first["watchId"]);
    assert_ne!(after["watchVersion"], first["watchVersion"]);
    let notification = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let event = events.recv().await.unwrap();
            if event["method"] == "workspace/changed" {
                break event;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(notification["params"]["watchId"], first["watchId"]);
    assert_eq!(
        notification["params"].as_object().unwrap().len(),
        1,
        "通知不泄漏文件或工作目录"
    );
}

#[tokio::test]
async fn workspace_live_concurrent_reads_share_work_and_errors_are_not_cached() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let fixture = fixture_dir();
    let registry = live::Registry::default();
    let calls = AtomicUsize::new(0);
    let read = || {
        registry.read(
            fixture.path().into(),
            "same".into(),
            false,
            Default::default(),
            || async {
                calls.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(30)).await;
                Ok(json!({"ok":true,"root":fixture.path(),"files":[]}))
            },
        )
    };
    let (a, b) = tokio::join!(read(), read());
    assert_eq!(a.unwrap()["watchId"], b.unwrap()["watchId"]);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert!(
        registry
            .read(
                fixture.path().into(),
                "same".into(),
                true,
                Default::default(),
                || async { Err(ApiError::new(503, "临时读取失败")) }
            )
            .await
            .is_err()
    );
    read().await.unwrap();
    assert_eq!(
        calls.load(Ordering::Relaxed),
        2,
        "主动核对失败后不复用旧成功缓存"
    );
    for _ in 0..2 {
        assert!(
            registry
                .read(
                    fixture.path().into(),
                    "error".into(),
                    false,
                    Default::default(),
                    || async {
                        calls.fetch_add(1, Ordering::Relaxed);
                        Err(ApiError::new(403, "已撤销"))
                    }
                )
                .await
                .is_err()
        );
    }
    assert_eq!(calls.load(Ordering::Relaxed), 4);
}

#[tokio::test]
async fn workspace_revisions_track_visible_lists_and_same_length_content() {
    let (_fixture, _state, repo) = fixture_repo().await;
    std::fs::write(repo.root.join("notes.txt"), b"first\n").unwrap();
    image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 0, 255, 255]))
        .save(repo.root.join("picture.png"))
        .unwrap();
    let list = revision_payload(repo.listing().await.unwrap(), None).unwrap();
    assert_eq!(
        list,
        revision_payload(repo.listing().await.unwrap(), None).unwrap()
    );
    let text =
        revision_payload(fixture_detail(&repo, "notes.txt", "untracked").await, None).unwrap();
    let image = revision_payload(
        fixture_detail(&repo, "picture.png", "untracked").await,
        None,
    )
    .unwrap();
    assert_eq!(text["root"], list["root"]);
    assert_eq!(
        image,
        revision_payload(
            fixture_detail(&repo, "picture.png", "untracked").await,
            None
        )
        .unwrap()
    );
    let original_size = std::fs::metadata(repo.root.join("notes.txt"))
        .unwrap()
        .len();
    std::fs::write(repo.root.join("notes.txt"), b"other\n").unwrap();
    assert_eq!(
        std::fs::metadata(repo.root.join("notes.txt"))
            .unwrap()
            .len(),
        original_size
    );
    let changed_text = revision_payload(
        fixture_detail(&repo, "notes.txt", "untracked").await,
        text["revision"].as_str(),
    )
    .unwrap();
    assert_ne!(changed_text["revision"], text["revision"]);
    assert!(changed_text["diff"].as_str().unwrap().contains("+other"));
    assert_eq!(
        list,
        revision_payload(repo.listing().await.unwrap(), None).unwrap()
    );

    image::RgbaImage::from_pixel(1, 1, image::Rgba([0u8, 255, 0, 255]))
        .save(repo.root.join("picture.png"))
        .unwrap();
    let changed_image = revision_payload(
        fixture_detail(&repo, "picture.png", "untracked").await,
        image["revision"].as_str(),
    )
    .unwrap();
    assert_ne!(changed_image["after"]["dataUrl"], image["after"]["dataUrl"]);
    assert_ne!(changed_image["revision"], image["revision"]);
    assert_eq!(
        list,
        revision_payload(repo.listing().await.unwrap(), None).unwrap()
    );
    std::fs::write(repo.root.join("new.txt"), b"new\n").unwrap();
    let changed_list =
        revision_payload(repo.listing().await.unwrap(), list["revision"].as_str()).unwrap();
    assert_ne!(changed_list["revision"], list["revision"]);
    assert!(changed_list["files"].is_array());
}

#[tokio::test]
async fn workspace_conditional_handlers_still_validate_resource_and_authorization() {
    let (fixture, _state_dir, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    std::fs::write(repo.root.join("notes.txt"), b"first\n").unwrap();
    let identity = json!({"threadId":"workspace-test-thread"});
    let list = fixture_response_json(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(identity.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    let mut conditional_list = identity.clone();
    conditional_list["ifRevision"] = list["revision"].clone();
    let unchanged = fixture_response_json(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(conditional_list.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(
        unchanged,
        json!({
            "ok": true,
            "notModified": true,
            "revision": list["revision"],
            "root": list["root"],
        })
    );
    let detail_request = json!({
        "threadId":"workspace-test-thread",
        "path":"notes.txt",
        "section":"untracked",
    });
    let detail = fixture_response_json(
        change(
            State(state.clone()),
            headers.clone(),
            Json(detail_request.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    let mut conditional_detail = detail_request.clone();
    conditional_detail["ifRevision"] = detail["revision"].clone();
    let unchanged = fixture_response_json(
        change(
            State(state.clone()),
            headers.clone(),
            Json(conditional_detail.clone()),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(unchanged.as_object().unwrap().len(), 4);
    assert_eq!(unchanged["notModified"], true);
    assert_eq!(unchanged["root"], list["root"]);
    for field in ["files", "diff", "before", "after"] {
        assert!(unchanged.get(field).is_none());
    }
    for invalid in [Value::Null, json!("A".repeat(64)), json!(7)] {
        let mut request = conditional_list.clone();
        request["ifRevision"] = invalid.clone();
        assert_eq!(
            changes(State(state.clone()), headers.clone(), Json(request))
                .await
                .unwrap_err()
                .status_code(),
            400
        );
        let mut request = conditional_detail.clone();
        request["ifRevision"] = invalid;
        assert_eq!(
            change(State(state.clone()), headers.clone(), Json(request))
                .await
                .unwrap_err()
                .status_code(),
            400
        );
    }
    let mut injected = conditional_detail.clone();
    injected["cwd"] = json!(repo.root);
    assert_eq!(
        change(State(state.clone()), headers.clone(), Json(injected))
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    std::fs::remove_file(repo.root.join("notes.txt")).unwrap();
    assert_eq!(
        change(
            State(state.clone()),
            headers.clone(),
            Json(conditional_detail.clone())
        )
        .await
        .unwrap_err()
        .status_code(),
        409
    );
    fixture.close().unwrap();
    assert_eq!(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(conditional_list.clone())
        )
        .await
        .unwrap_err()
        .status_code(),
        404
    );
    state.controller.auth.lock_state().await.devices.clear();
    assert_eq!(
        changes(
            State(state.clone()),
            headers.clone(),
            Json(conditional_list)
        )
        .await
        .unwrap_err()
        .status_code(),
        401
    );
    assert_eq!(
        change(State(state), headers, Json(conditional_detail))
            .await
            .unwrap_err()
            .status_code(),
        401
    );
}

#[test]
fn parse_safe_directory_config_respects_order_reset_and_validation() {
    let entries = parse_safe_directory_config(
        b"C:/system repo\0",
        b"E:/code/\xe4\xb8\xad\xe6\x96\x87 repo\0*\0",
    )
    .unwrap();
    assert_eq!(
        entries,
        vec![
            "safe.directory=C:/system repo",
            "safe.directory=E:/code/中文 repo",
            "safe.directory=*",
        ]
    );

    // 全局空值条目必须遵循 Git 原生重置语义，清空此前系统与全局已累积的条目。
    let reset = parse_safe_directory_config(
        b"C:/system-a\0C:/system-b\0",
        b"D:/before-reset\0\0E:/after-reset\0",
    )
    .unwrap();
    assert_eq!(reset, vec!["safe.directory=E:/after-reset"]);

    let cleared = parse_safe_directory_config(b"C:/system-a\0", b"\0").unwrap();
    assert!(cleared.is_empty());

    // 拒绝控制字符和非 UTF-8 内容。
    assert!(parse_safe_directory_config(b"", b"E:/bad\npath\0").is_err());
    assert!(parse_safe_directory_config(b"", b"E:/bad\tpath\0").is_err());
    assert!(parse_safe_directory_config(b"\xff\0", b"").is_err());

    // 恰好达到上限允许，超出上限拒绝。
    let at_limit = (0..MAX_SAFE_DIRECTORIES)
        .map(|idx| format!("E:/repo-{idx}\0"))
        .collect::<String>();
    assert_eq!(
        parse_safe_directory_config(b"", at_limit.as_bytes())
            .unwrap()
            .len(),
        MAX_SAFE_DIRECTORIES
    );
    let over_limit = (0..=MAX_SAFE_DIRECTORIES)
        .map(|idx| format!("E:/repo-{idx}\0"))
        .collect::<String>();
    assert!(parse_safe_directory_config(b"", over_limit.as_bytes()).is_err());
}

#[test]
fn dubious_ownership_detection_distinguishes_ownership_from_non_git() {
    let dubious = GitOutput {
        bytes: Vec::new(),
        stderr: b"fatal: detected dubious ownership in repository at 'E:/code/repo'\n".to_vec(),
        success: false,
        exit_code: Some(128),
        truncated: false,
    };
    assert!(is_dubious_ownership_error(&dubious));

    let mixed_case = GitOutput {
        bytes: Vec::new(),
        stderr: b"fatal: Detected Dubious Ownership in repository".to_vec(),
        success: false,
        exit_code: Some(128),
        truncated: false,
    };
    assert!(is_dubious_ownership_error(&mixed_case));

    let non_git = GitOutput {
        bytes: Vec::new(),
        stderr: b"fatal: not a git repository (or any of the parent directories): .git\n".to_vec(),
        success: false,
        exit_code: Some(128),
        truncated: false,
    };
    assert!(!is_dubious_ownership_error(&non_git));

    let success = GitOutput {
        bytes: b"main\n".to_vec(),
        stderr: b"dubious ownership".to_vec(),
        success: true,
        exit_code: Some(0),
        truncated: false,
    };
    assert!(!is_dubious_ownership_error(&success));

    let other_code = GitOutput {
        bytes: Vec::new(),
        stderr: b"fatal: detected dubious ownership".to_vec(),
        success: false,
        exit_code: Some(1),
        truncated: false,
    };
    assert!(!is_dubious_ownership_error(&other_code));
}

#[tokio::test]
async fn workspace_safe_directory_whitelist_and_filter_isolation_in_isolated_home() {
    run_isolated_home_child_test(
        "workspace::tests::workspace_safe_directory_fixture_child",
        "ELVES_WORKSPACE_SAFE_DIR_TEST_ROOT",
        "safe.directory 隔离测试失败",
    )
    .await;
}

#[tokio::test]
#[ignore = "仅由隔离 HOME 的父测试调用，不改宿主 Git 配置"]
async fn workspace_safe_directory_fixture_child() {
    let Ok(fixture) = std::env::var("ELVES_WORKSPACE_SAFE_DIR_TEST_ROOT") else {
        return;
    };
    let fixture = PathBuf::from(fixture);
    let home = fixture.join("home");
    let xdg_git = fixture.join("xdg/git");
    let repo_dir = fixture.join("repo");
    for directory in [&home, &xdg_git, &repo_dir] {
        std::fs::create_dir_all(directory).unwrap();
    }

    // 1. 仅配置全局与 include 中的 safe.directory，且先写一条空值重置屏蔽系统配置干扰。
    std::fs::write(
        home.join("included-safe.gitconfig"),
        "[safe]\n\tdirectory = E:/trusted/from-include\n",
    )
    .unwrap();
    std::fs::write(
        home.join(".gitconfig"),
        "[safe]\n\tdirectory =\n\tdirectory = E:/trusted/first repo\n[include]\n\tpath = included-safe.gitconfig\n",
    )
    .unwrap();
    let initial = git_safe_directory_config().await.unwrap();
    assert_eq!(
        initial,
        vec![
            "safe.directory=E:/trusted/first repo",
            "safe.directory=E:/trusted/from-include",
        ]
    );

    // 2. 更新 .gitconfig 后，缓存键文件指纹立刻触发刷新，无需等待 5 秒 TTL。
    std::fs::write(
        home.join(".gitconfig"),
        "[safe]\n\tdirectory =\n\tdirectory = E:/trusted/updated-after-change\n",
    )
    .unwrap();
    let refreshed = git_safe_directory_config().await.unwrap();
    assert_eq!(
        refreshed,
        vec!["safe.directory=E:/trusted/updated-after-change"]
    );

    // 3. 空值重置必须清空此前所有条目，且目标仓库本地 .git/config 中的 safe.directory 绝不能被采纳。
    std::fs::write(home.join(".gitconfig"), "[safe]\n\tdirectory =\n").unwrap();
    assert!(git_safe_directory_config().await.unwrap().is_empty());

    assert!(
        git_unchecked(&repo_dir, &["init", "--quiet"], 16 * 1024)
            .await
            .unwrap()
            .success
    );
    assert!(
        git_unchecked(
            &repo_dir,
            &["config", "--local", "safe.directory", "*"],
            16 * 1024
        )
        .await
        .unwrap()
        .success
    );
    assert!(
        git_safe_directory_config().await.unwrap().is_empty(),
        "目标仓库 .git/config 中的 safe.directory 绝不能进入全局白名单"
    );

    // 4. 全局启用 safe.directory=* 后，仓库本地恶意 filter.* 仍须被 git_configured 清除不执行。
    std::fs::write(
        home.join(".gitconfig"),
        "[safe]\n\tdirectory =\n\tdirectory = *\n",
    )
    .unwrap();
    assert_eq!(
        git_safe_directory_config().await.unwrap(),
        vec!["safe.directory=*"]
    );
    assert!(
        git_unchecked(
            &repo_dir,
            &[
                "config",
                "--local",
                "filter.guard-local.clean",
                "workspace-local-filter-that-must-not-execute",
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    assert!(
        git_unchecked(
            &repo_dir,
            &["config", "--local", "filter.guard-local.required", "true"],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    std::fs::write(repo_dir.join(".gitattributes"), "* filter=guard-local\n").unwrap();
    std::fs::write(repo_dir.join("tracked.txt"), "before\n").unwrap();
    assert!(
        git_unchecked(
            &repo_dir,
            &[
                "-c",
                "filter.guard-local.clean=",
                "-c",
                "filter.guard-local.required=false",
                "add",
                "--",
                "tracked.txt",
            ],
            16 * 1024,
        )
        .await
        .unwrap()
        .success
    );
    std::fs::write(repo_dir.join("tracked.txt"), "after\n").unwrap();
    let diff = git_unchecked(
        &repo_dir,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--",
            "tracked.txt",
        ],
        16 * 1024,
    )
    .await
    .unwrap();
    assert!(
        diff.success,
        "带 safe.directory=* 读取 diff 时仍应清除本地 filter，stderr={}",
        String::from_utf8_lossy(&diff.stderr)
    );
    assert!(String::from_utf8_lossy(&diff.bytes).contains("+after"));
}

#[test]
fn ui005_probe_disk_capabilities_distinguishes_formats_sizes_and_content() {
    let dir = fixture_dir();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    // 最小合法 1×1 PNG
    let valid_png = crate::tests::TEST_PNG_1X1;
    let valid_zip = office_fixture(&[("hello.txt", "world")]);
    let valid_xlsx = office_fixture(&[
        ("_rels/.rels", "<Relationships/>"),
        ("[Content_Types].xml", "<Types/>"),
        ("xl/workbook.xml", "<workbook/>"),
    ]);
    let fake_xlsx = office_fixture(&[("[Content_Types].xml", "<Types/>")]);
    // 合法 5000×4000（2000 万像素 > 16MP 解码预算，但文件头与 IHDR CRC 有效且体积很小）的 PNG
    let highres_png = crate::tests::test_png_with_dimensions(5000, 4000);
    // 合法 ZIP 封装但单成员解压超过 16 MiB 办公预算的 .docx
    let huge_docx = office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]);

    // 合法 >256 KiB 且带 EXIF 标志的 Extended WebP (VP8X，图像数据后才是 EXIF，截断前 256 KiB 仍可从前 30 字节读出宽高)
    let ext_webp = test_extended_webp_800x600();
    // >4 MiB 含 ANSI ESC 的大日志
    let mut big_ansi_log = b"\x1b[32mINFO\x1b[0m start\n".to_vec();
    big_ansi_log.resize(MAX_TEXT_BYTES + 256, b'a');
    // <=4 MiB 有效 UTF-16LE BOM HTML 与 TXT
    let utf16_html = utf16le_bom("<!doctype html><p>hi</p>");
    // 含 NUL 字节的伪 CSV 与伪 SVG
    let nul_csv = b"a,b\n1,\x002\n";
    let nul_svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\">\x00</svg>";

    std::fs::write(root.join("app.ts"), "export const x = 1;\n").unwrap();
    std::fs::write(root.join("build.log"), "\x1b[32mINFO\x1b[0m build ok\n").unwrap();
    std::fs::write(root.join("big_ansi.log"), &big_ansi_log).unwrap();
    std::fs::write(root.join("index.html"), "<!doctype html><h1>ok</h1>").unwrap();
    std::fs::write(root.join("utf16.html"), &utf16_html).unwrap();
    std::fs::write(root.join("ok.png"), valid_png).unwrap();
    std::fs::write(root.join("bad.png"), b"not a real png").unwrap();
    std::fs::write(root.join("camera.png"), &highres_png).unwrap();
    std::fs::write(root.join("photo_exif.webp"), &ext_webp).unwrap();
    // 畸形 WebP：VP8L chunk_size=0 与 VP8L version_number!=0 均须被拒绝
    let mut bad_vp8l_size = vec![0u8; 40];
    bad_vp8l_size[0..4].copy_from_slice(b"RIFF");
    bad_vp8l_size[4..8].copy_from_slice(&32u32.to_le_bytes());
    bad_vp8l_size[8..12].copy_from_slice(b"WEBP");
    bad_vp8l_size[12..16].copy_from_slice(b"VP8L");
    bad_vp8l_size[20] = 0x2f;
    let mut bad_vp8l_ver = bad_vp8l_size.clone();
    bad_vp8l_ver[16..20].copy_from_slice(&12u32.to_le_bytes());
    bad_vp8l_ver[21..25].copy_from_slice(&(1u32 << 29).to_le_bytes());
    std::fs::write(root.join("bad_vp8l_size.webp"), &bad_vp8l_size).unwrap();
    std::fs::write(root.join("bad_vp8l_ver.webp"), &bad_vp8l_ver).unwrap();
    std::fs::write(root.join("nul.csv"), nul_csv).unwrap();
    std::fs::write(root.join("nul.svg"), nul_svg).unwrap();
    std::fs::write(root.join("png_as_txt.txt"), valid_png).unwrap();
    std::fs::write(root.join("png_as_svg.svg"), valid_png).unwrap();
    std::fs::write(root.join("png_as_mp4.mp4"), valid_png).unwrap();
    let mut big_png = valid_png.to_vec();
    big_png.resize(MAX_IMAGE_BYTES + 32, 0);
    std::fs::write(root.join("big.png"), &big_png).unwrap();
    std::fs::write(
        root.join("safe.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>"#,
    )
    .unwrap();
    std::fs::write(
        root.join("xss.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
    )
    .unwrap();
    std::fs::write(root.join("spec.pdf"), b"%PDF-1.7\n1 0 obj\n<<>>\nendobj\n").unwrap();
    std::fs::write(root.join("bad.pdf"), b"not a pdf").unwrap();
    std::fs::write(root.join("report.xlsx"), &valid_xlsx).unwrap();
    std::fs::write(root.join("fake.xlsx"), &fake_xlsx).unwrap();
    std::fs::write(root.join("huge.docx"), &huge_docx).unwrap();
    std::fs::write(root.join("bundle.zip"), &valid_zip).unwrap();
    std::fs::write(root.join("bad.zip"), b"broken zip").unwrap();
    std::fs::write(
        root.join("demo.mp4"),
        b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00",
    )
    .unwrap();
    std::fs::write(root.join("utf8.csv"), "a,b\n1,2\n").unwrap();
    let mut gbk_csv = vec![b'a'; 4100];
    gbk_csv.extend_from_slice(&[0xD6, 0xD0, 0xCE, 0xC4]); // 4 KiB 之后出现非法 UTF-8 (GBK)
    std::fs::write(root.join("gbk.csv"), &gbk_csv).unwrap();
    std::fs::write(root.join("bad_utf16.csv"), &[0xff, 0xfe, b'a', 0x00, b'b']).unwrap(); // 奇数长度 UTF-16
    std::fs::write(root.join("old.doc"), b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1").unwrap();
    std::fs::write(root.join("archive.7z"), b"7z\xBC\xAF\x27\x1C\x00\x04").unwrap();
    std::fs::write(root.join("setup.exe"), b"MZ\x90\x00\x03\x00\x00\x00").unwrap();
    std::fs::write(root.join("Makefile"), "all:\n\techo hi\n").unwrap();
    std::fs::write(root.join("rawbin"), b"\x00\x01\x02\x03\x04\x00").unwrap();

    let probe = |name: &str| probe_disk_capabilities_json(&root, name).unwrap();

    let ts = probe("app.ts");
    assert_eq!(ts["exists"], true);
    assert_eq!(ts["canPreview"], true);
    assert_eq!(ts["canOpenBrowserDesktop"], false);
    assert_eq!(ts["canOpenBrowserAndroid"], false);
    assert_eq!(ts["openInCategory"], "text");

    let ansi_log = probe("build.log");
    assert_eq!(ansi_log["canPreview"], true, "含 ANSI ESC 的 .log 应可预览");
    assert_eq!(
        ansi_log["openInCategory"], "text",
        "含 ANSI ESC 的 .log 应归为文本类"
    );

    let big_log = probe("big_ansi.log");
    assert_eq!(
        big_log["canPreview"], true,
        "> 4 MiB 含 ANSI ESC 的 .log 应与小日志一致可预览"
    );
    assert_eq!(
        big_log["openInCategory"], "text",
        "> 4 MiB 含 ANSI ESC 的 .log 应归为文本类"
    );

    let html = probe("index.html");
    assert_eq!(html["canPreview"], true);
    assert_eq!(html["canOpenBrowserDesktop"], true);
    assert_eq!(html["canOpenBrowserAndroid"], true);
    assert_eq!(html["openInCategory"], "text");

    let u16_html = probe("utf16.html");
    assert_eq!(
        u16_html["canPreview"], false,
        "<= 4 MiB UTF-16 HTML 暂不在线源码预览，与 file_content_from_side 一致"
    );
    assert_eq!(
        u16_html["canOpenBrowserDesktop"], true,
        "UTF-16 BOM HTML 允许浏览器打开"
    );
    assert_eq!(
        u16_html["openInCategory"], "text",
        "UTF-16 BOM HTML 归为文本编辑器类"
    );

    let ext_webp_caps = probe("photo_exif.webp");
    assert_eq!(
        ext_webp_caps["canPreview"], true,
        "> 256 KiB 含 EXIF 的 Extended WebP 应可预览"
    );
    assert_eq!(ext_webp_caps["canOpenBrowserDesktop"], true);
    assert_eq!(ext_webp_caps["canOpenBrowserAndroid"], true);
    assert_eq!(
        probe("bad_vp8l_size.webp")["canPreview"],
        false,
        "chunk_size=0 的畸形 VP8L 须拒判"
    );
    assert_eq!(
        probe("bad_vp8l_ver.webp")["canPreview"],
        false,
        "version_number!=0 的畸形 VP8L 须拒判"
    );

    assert_eq!(
        probe("nul.csv")["canPreview"],
        false,
        "含 NUL 的 CSV 不可预览"
    );
    assert_eq!(
        probe("nul.csv")["openInCategory"],
        "nonText",
        "含 NUL 的 CSV 不归为文本类"
    );
    assert_eq!(
        probe("nul.svg")["canPreview"],
        false,
        "含 NUL 的 SVG 不可预览"
    );
    assert_eq!(probe("nul.svg")["canOpenBrowserDesktop"], false);

    let ok_png = probe("ok.png");
    assert_eq!(ok_png["canPreview"], true);
    assert_eq!(ok_png["canOpenBrowserDesktop"], true);
    assert_eq!(ok_png["canOpenBrowserAndroid"], true);
    assert_eq!(ok_png["openInCategory"], "nonText");

    let bad_png = probe("bad.png");
    assert_eq!(bad_png["canPreview"], false);
    assert_eq!(bad_png["canOpenBrowserDesktop"], false);
    assert_eq!(bad_png["canOpenBrowserAndroid"], false);

    let camera_png = probe("camera.png");
    assert_eq!(camera_png["canPreview"], false, "超 16MP 图片内置解码受限");
    assert_eq!(
        camera_png["canOpenBrowserDesktop"], true,
        "超 16MP 真图仍允许桌面浏览器打开"
    );
    assert_eq!(
        camera_png["canOpenBrowserAndroid"], true,
        "超 16MP 但 <= 4 MiB 真图仍允许 Android 浏览器打开"
    );

    let png_txt = probe("png_as_txt.txt");
    assert_eq!(png_txt["canPreview"], true);
    assert_eq!(
        png_txt["canOpenBrowserDesktop"], false,
        "非图片后缀桌面 file:// 不误开放浏览器打开"
    );
    assert_eq!(
        png_txt["canOpenBrowserAndroid"], true,
        "Android 按签名下发 image/png"
    );

    let png_svg = probe("png_as_svg.svg");
    assert_eq!(
        png_svg["canPreview"], true,
        "PNG 内容 + .svg 后缀与 inspect() 顺序对齐"
    );

    let png_mp4 = probe("png_as_mp4.mp4");
    assert_eq!(
        png_mp4["canPreview"], false,
        "媒体扩展名优先于位图签名，与 inspect() 顺序对齐"
    );
    assert_eq!(png_mp4["canOpenBrowserDesktop"], false);

    let over_png = probe("big.png");
    assert_eq!(over_png["canPreview"], true);
    assert_eq!(over_png["canOpenBrowserDesktop"], true);
    assert_eq!(
        over_png["canOpenBrowserAndroid"], false,
        "Android 超过 4 MiB 隐藏浏览器打开"
    );

    let safe_svg = probe("safe.svg");
    assert_eq!(safe_svg["canPreview"], true);
    assert_eq!(safe_svg["canOpenBrowserDesktop"], true);
    assert_eq!(safe_svg["canOpenBrowserAndroid"], true);
    assert_eq!(safe_svg["openInCategory"], "text");

    let xss_svg = probe("xss.svg");
    assert_eq!(xss_svg["canPreview"], false);
    assert_eq!(xss_svg["canOpenBrowserDesktop"], false);
    assert_eq!(xss_svg["canOpenBrowserAndroid"], false);
    assert_eq!(xss_svg["openInCategory"], "text");

    let pdf = probe("spec.pdf");
    assert_eq!(pdf["canPreview"], true);
    assert_eq!(pdf["canOpenBrowserDesktop"], true);
    assert_eq!(
        pdf["canOpenBrowserAndroid"], false,
        "Android WebView 不支持内联 PDF"
    );
    assert_eq!(pdf["openInCategory"], "nonText");

    let bad_pdf = probe("bad.pdf");
    assert_eq!(bad_pdf["canPreview"], false);
    assert_eq!(bad_pdf["canOpenBrowserDesktop"], false);

    let xlsx = probe("report.xlsx");
    assert_eq!(xlsx["canPreview"], true);
    assert_eq!(xlsx["canOpenBrowserDesktop"], false);
    assert_eq!(xlsx["openInCategory"], "nonText");

    let fake_xlsx_caps = probe("fake.xlsx");
    assert_eq!(
        fake_xlsx_caps["canPreview"], false,
        "缺少 _rels/.rels 的伪装 xlsx 应隐藏预览"
    );
    assert_eq!(
        probe("huge.docx")["canPreview"],
        false,
        "单成员解压超 16 MiB 的 docx 应隐藏预览"
    );

    let utf8_csv = probe("utf8.csv");
    assert_eq!(utf8_csv["canPreview"], true);
    assert_eq!(utf8_csv["openInCategory"], "text");
    assert_eq!(
        probe("gbk.csv")["canPreview"],
        false,
        "4 KiB 后出现非 UTF-8 的 GBK CSV 应隐藏预览"
    );
    assert_eq!(
        probe("bad_utf16.csv")["canPreview"],
        false,
        "奇数长度坏 UTF-16 CSV 应隐藏预览"
    );

    let zip = probe("bundle.zip");
    assert_eq!(zip["canPreview"], true);
    assert_eq!(zip["canOpenBrowserDesktop"], false);
    assert_eq!(zip["openInCategory"], "nonText");

    let bad_zip = probe("bad.zip");
    assert_eq!(bad_zip["canPreview"], false);

    let mp4 = probe("demo.mp4");
    assert_eq!(mp4["canPreview"], true);
    assert_eq!(mp4["canOpenBrowserDesktop"], false);
    assert_eq!(mp4["openInCategory"], "nonText");

    for unsupported in ["old.doc", "archive.7z", "setup.exe", "rawbin"] {
        let caps = probe(unsupported);
        assert_eq!(caps["exists"], true, "{unsupported}");
        assert_eq!(caps["canPreview"], false, "{unsupported}");
        assert_eq!(caps["canOpenBrowserDesktop"], false, "{unsupported}");
        assert_eq!(caps["canOpenBrowserAndroid"], false, "{unsupported}");
        assert_eq!(caps["canReveal"], true, "{unsupported}");
        assert_eq!(caps["canOpenIn"], true, "{unsupported}");
        assert_eq!(caps["openInCategory"], "nonText", "{unsupported}");
    }

    let makefile = probe("Makefile");
    assert_eq!(makefile["canPreview"], true);
    assert_eq!(makefile["canOpenBrowserDesktop"], false);
    assert_eq!(makefile["openInCategory"], "text");

    let missing = probe("does-not-exist.html");
    assert_eq!(missing["exists"], false);
    assert_eq!(missing["canPreview"], false);
    assert_eq!(missing["canReveal"], false);
    assert_eq!(missing["canOpenIn"], false);
    assert_eq!(missing["openInCategory"], "none");
}

#[tokio::test]
async fn ui005_change_can_preview_separates_git_diff_from_disk_presence() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    let valid_png = crate::tests::TEST_PNG_1X1;
    let valid_xlsx = office_fixture(&[
        ("_rels/.rels", "<Relationships/>"),
        ("[Content_Types].xml", "<Types/>"),
    ]);

    std::fs::write(root.join("code.ts"), "const a = 1;\n").unwrap();
    std::fs::write(root.join("logo.png"), valid_png).unwrap();
    std::fs::write(
        root.join("icon.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>"#,
    )
    .unwrap();
    std::fs::write(root.join("removed.ts"), "old text\n").unwrap();
    std::fs::write(root.join("removed.bin"), b"\x00\x01\x02\x03").unwrap();
    git_commit_all(root, "init").await;

    // 修改文本、把小 SVG 改成超过 4 MiB 的超大 SVG、新增 Office 二进制、删除文本与删除二进制
    std::fs::write(root.join("code.ts"), "const a = 2;\n").unwrap();
    std::fs::write(root.join("index.html"), "<!doctype html><p>hi</p>").unwrap();
    let mut huge_svg = String::from(r#"<svg xmlns="http://www.w3.org/2000/svg">"#);
    huge_svg.push_str(&" ".repeat(MAX_IMAGE_BYTES + 64));
    huge_svg.push_str("</svg>");
    std::fs::write(root.join("icon.svg"), huge_svg).unwrap();
    std::fs::write(root.join("sheet.xlsx"), &valid_xlsx).unwrap();
    std::fs::remove_file(root.join("removed.ts")).unwrap();
    std::fs::remove_file(root.join("removed.bin")).unwrap();

    assert_eq!(
        repo.change_can_preview("code.ts", "unstaged")
            .await
            .unwrap(),
        true
    );
    assert_eq!(
        repo.change_can_preview("icon.svg", "unstaged")
            .await
            .unwrap(),
        false,
        "SVG 一侧超过 4 MiB 时变更差异预览应返回 false"
    );
    assert_eq!(
        repo.change_can_preview("sheet.xlsx", "untracked")
            .await
            .unwrap(),
        false,
        "变更列表对 Office 二进制不提供差异预览"
    );
    assert_eq!(
        probe_disk_capabilities_json(root, "sheet.xlsx").unwrap()["canPreview"],
        true,
        "同一 Office 文件在文件列表中仍可预览"
    );
    assert_eq!(
        repo.change_can_preview("removed.ts", "unstaged")
            .await
            .unwrap(),
        true,
        "已删除文本变更仍可预览 Git 旧侧差异"
    );
    assert_eq!(
        probe_disk_capabilities_json(root, "removed.ts").unwrap()["exists"],
        false,
        "已删除文本变更磁盘原件不存在，隐藏 Explorer 与打开方式"
    );
    assert_eq!(
        repo.change_can_preview("removed.bin", "unstaged")
            .await
            .unwrap(),
        false,
        "已删除二进制变更不可预览"
    );

    // 直接核验 file_capabilities_value 的越界 400 归一化、projectId 屏蔽 Android 浏览器及互斥参数拒绝
    let (web_state, _) = fixture_web_state(&repo);
    let device = repo.authorization.device.clone();
    for bad_path in ["../escape.html", ".git/config"] {
        let res = file_capabilities_value(
            &web_state,
            device.clone(),
            json!({"threadId": "thread-1", "kind": "file", "path": bad_path}),
        )
        .await
        .unwrap();
        assert_eq!(
            res["ok"], true,
            "{bad_path} 应返回 200 空能力避免前端兜底亮出菜单"
        );
        assert_eq!(res["exists"], false, "{bad_path}");
        assert_eq!(res["canPreview"], false, "{bad_path}");
        assert_eq!(res["canOpenBrowserDesktop"], false, "{bad_path}");
    }
    let thread_html = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "kind": "file", "path": "index.html"}),
    )
    .await
    .unwrap();
    assert_eq!(thread_html["canOpenBrowserDesktop"], true);
    assert_eq!(thread_html["canOpenBrowserAndroid"], true);
    let project_html = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"projectId": "project-1", "kind": "file", "path": "index.html"}),
    )
    .await
    .unwrap();
    assert_eq!(project_html["canOpenBrowserDesktop"], true);
    assert_eq!(
        project_html["canOpenBrowserAndroid"], false,
        "新建页无 threadId 必须声明 canOpenBrowserAndroid=false"
    );
    let bad_param = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "kind": "file", "path": "index.html", "section": "unstaged"}),
    )
    .await
    .unwrap_err();
    assert_eq!(
        bad_param.status_code(),
        400,
        "kind=file 不应接受 section 参数"
    );
    let missing_identity = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"kind": "change", "section": "unstaged", "path": "../escape.ts"}),
    )
    .await
    .unwrap_err();
    assert_eq!(
        missing_identity.status_code(),
        400,
        "缺失 threadId/projectId 时须先于路径校验返回 400"
    );

    // 核验 pathBase="cwd"：支持 file-capabilities 以会话 cwd 为基准解析相对路径，拒绝非法值与 kind="change" 混用
    let sub_dir = root.join("packages").join("app");
    std::fs::create_dir_all(&sub_dir).unwrap();
    std::fs::write(sub_dir.join("page.html"), "<!doctype html><p>sub</p>").unwrap();
    let (resolved_root, resolved_rel) = resolve_file_target_with_base(
        sub_dir.clone(),
        &json!({}),
        "./page.html",
        false,
        PathBase::SessionCwd,
        &repo.authorization,
    )
    .await
    .unwrap();
    assert_eq!(resolved_root, *root);
    assert_eq!(resolved_rel, "packages/app/page.html");
    let escaped = resolve_file_target_with_base(
        sub_dir,
        &json!({}),
        "../../../outside.html",
        false,
        PathBase::SessionCwd,
        &repo.authorization,
    )
    .await
    .unwrap_err();
    assert_eq!(
        escaped.status_code(),
        400,
        "pathBase=cwd 仍须拒绝 .. 路径穿越"
    );
    let cwd_caps = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "kind": "file", "path": "./index.html", "pathBase": "cwd"}),
    )
    .await
    .unwrap();
    assert_eq!(cwd_caps["exists"], true);
    assert_eq!(cwd_caps["canOpenBrowserDesktop"], true);
    // 同步核验 /api/workspace/preview 与 preview::resolve 剥离 pathBase 后能正常通过 workspace_identity 校验
    let preview_cwd = preview::read_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "path": "./index.html", "pathBase": "cwd"}),
    )
    .await
    .unwrap();
    assert_eq!(preview_cwd["ok"], true);
    assert_eq!(preview_cwd["path"], "index.html");
    let bad_base = file_capabilities_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "kind": "file", "path": "index.html", "pathBase": "host"}),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_base.status_code(), 400, "未知 pathBase 须返回 400");
    let change_with_base = file_capabilities_value(
        &web_state,
        device,
        json!({"threadId": "thread-1", "kind": "change", "section": "unstaged", "path": "code.ts", "pathBase": "cwd"}),
    )
    .await
    .unwrap_err();
    assert_eq!(
        change_with_base.status_code(),
        400,
        "kind=change 不应接受 pathBase"
    );
}

#[test]
fn ui005_probe_and_inspect_agree_across_disk_formats() {
    let dir = fixture_dir();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let valid_png = crate::tests::TEST_PNG_1X1;
    let highres_png = crate::tests::test_png_with_dimensions(5000, 4000);
    let ext_webp = test_extended_webp_800x600();

    let mut big_ansi_log = b"\x1b[32mINFO\x1b[0m start\n".to_vec();
    big_ansi_log.resize(MAX_TEXT_BYTES + 256, b'a');
    let utf16_html = utf16le_bom("<!doctype html><p>hi</p>");
    let utf16_csv = utf16le_bom("a,b\n1,2\n");
    let valid_zip = office_fixture(&[("hello.txt", "world")]);
    let fake_xlsx = office_fixture(&[("[Content_Types].xml", "<Types/>")]);
    let huge_docx = office_fixture(&[("word/document.xml", &"x".repeat(16 * 1024 * 1024 + 1))]);

    let cases: &[(&str, &[u8])] = &[
        ("app.ts", b"export const x = 1;\n"),
        ("build.log", b"\x1b[32mINFO\x1b[0m ok\n"),
        ("big_ansi.log", &big_ansi_log),
        ("index.html", b"<!doctype html><h1>ok</h1>"),
        ("utf16.html", &utf16_html),
        ("ok.png", valid_png),
        ("bad.png", b"not a png"),
        ("camera.png", &highres_png),
        ("photo_exif.webp", &ext_webp),
        ("png_as_txt.txt", valid_png),
        ("png_as_svg.svg", valid_png),
        ("png_as_mp4.mp4", valid_png),
        (
            "safe.svg",
            br#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>"#,
        ),
        (
            "xss.svg",
            br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
        ),
        (
            "nul.svg",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\">\x00</svg>",
        ),
        ("bad.pdf", b"not a pdf"),
        ("bundle.zip", &valid_zip),
        ("bad.zip", b"broken zip"),
        ("fake.xlsx", &fake_xlsx),
        ("huge.docx", &huge_docx),
        ("demo.mp4", b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"),
        ("utf8.csv", b"a,b\n1,2\n"),
        ("utf16.csv", &utf16_csv),
        ("nul.csv", b"a,b\n1,\x002\n"),
        ("bad_utf16.csv", &[0xff, 0xfe, b'a', 0x00, b'b']),
        ("old.doc", b"\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"),
        ("setup.exe", b"MZ\x90\x00\x03\x00\x00\x00"),
        ("Makefile", b"all:\n\techo hi\n"),
        ("rawbin", b"\x00\x01\x02\x03\x04\x00"),
    ];
    for (name, bytes) in cases {
        std::fs::write(root.join(name), bytes).unwrap();
        let probed = probe_disk_capabilities_json(&root, name).unwrap();
        let inspected = preview::inspect_default_for_test(&root, name, true);
        let inspect_can_preview = match inspected {
            Ok(value) => {
                let kind = value["kind"].as_str().unwrap_or("unsupported");
                !matches!(kind, "unsupported" | "binary") || value["tableTextAvailable"] == true
            }
            Err(_) => false,
        };
        assert_eq!(
            probed["canPreview"].as_bool().unwrap(),
            inspect_can_preview,
            "probe 与 inspect 结论必须一致: {name}"
        );
    }
}

#[tokio::test]
async fn ui005_p0_svg_xml_sandbox_csp_media_path_base_and_root_paths() {
    // 1. P0：svg_preview_bytes 经真实 XML 解析拦截命名空间脚本、空白事件、动画事件、PI、DTD、外链与恶意样式，同时放行合法 SVG 与官方 logo
    for malicious in [
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script href="pwn.js"/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg" onload = "alert(1)"><rect width="1" height="1"/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><animate onbegin="alert(1)"/></svg>"#,
        r#"<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>"#,
        r#"<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><a href="pwn.html"><rect width="1" height="1"/></a></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.test/a.css);</style></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@im<!-- -->port "https://evil.test/a.css"; rect{fill:u<!-- -->rl(https://evil.test/x)}</style><rect width="1" height="1"/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style><!-- /* -->@import "https://evil.test/a.css"; rect{fill:url(https://evil.test/x)}<!-- */ --></style><rect width="1" height="1"/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@im<!--x-->port "https://evil.test/a.css"; rect{fill:u<!--x-->rl(https://evil.test/x)}</style><rect width="1" height="1"/></svg>"#,
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><style>a{--x:\"\n}b{--y:\"/*\";}rect{fill:url(https://evil.test/leak);}c{--z:\"*/\";}</style><rect width=\"1\" height=\"1\"/></svg>",
        r#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" style='x:url(#");--y:"/*";fill:url(https://evil.test/leak);--z:"*/"'/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"><h:img srcset="https://evil.test/leak 1x"/></svg>"#,
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><style>a{--x:'url("#';}svg{background-image:url(https://evil.test/leak#\");}</style></svg>"##,
        r##"<svg xmlns="http://www.w3.org/2000/svg"><a href="#top" ping="#a https://evil.test/ping-leak"><rect width="1" height="1"/></a></svg>"##,
        r##"<svg xmlns="http://www.w3.org/2000/svg"><style>svg{background-image:url("\80 #x");}</style></svg>"##,
        r##"<svg xmlns="http://www.w3.org/2000/svg"><image href="&#xa0;#x" width="10" height="10"/></svg>"##,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" style='--a:"/*"; background:url(https://evil.test/leak); --b:"*/"'/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:\75rl(https://evil.test/x)"/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style>@\69mport "https://evil.test/a.css";</style><rect/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><style>rect{background-image:image-set("https://evil.test/x.png" 1x)}</style><rect/></svg>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://evil.test/x)"/></svg>"#,
    ] {
        assert!(
            svg_preview_bytes("evil.svg", malicious.as_bytes()).is_none(),
            "恶意 SVG 必须被拦截: {malicious}"
        );
    }
    let xml_decl_svg = br#"<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/></svg>"#;
    assert!(svg_preview_bytes("ok.svg", xml_decl_svg).is_some());
    let logo_bytes = std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../assets/harness/icons/elves-logo.svg"),
    )
    .unwrap();
    assert!(
        svg_preview_bytes("elves-logo.svg", &logo_bytes).is_some(),
        "官方 elves-logo.svg 须通过安全校验"
    );

    // 2. P0：/api/workspace/view 对 SVG 与 XML 下发严格无脚本 sandbox CSP（不回落至 script-src 'self' 全局策略）
    let (_dir, _state_dir, repo) = fixture_repo().await;
    let (state, headers) = fixture_web_state(&repo);
    let root = &repo.root;
    std::fs::write(root.join("safe.svg"), xml_decl_svg).unwrap();
    std::fs::write(
        root.join("unsafe.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
    )
    .unwrap();
    assert!(
        local_browser_file_url(root, "safe.svg").is_ok(),
        "安全 SVG 允许桌面浏览器打开"
    );
    assert_eq!(
        local_browser_file_url(root, "unsafe.svg")
            .unwrap_err()
            .status_code(),
        422,
        "local_browser_file_url 须在服务端二次拦截含脚本的不安全 SVG"
    );
    std::fs::write(
        root.join("doc.xml"),
        r#"<html xmlns="http://www.w3.org/1999/xhtml"><script src="pwn.js"/></html>"#,
    )
    .unwrap();
    for (file, expected_mime) in [
        ("safe.svg", "image/svg+xml"),
        ("doc.xml", "application/xml; charset=utf-8"),
    ] {
        let resp = view(
            State(state.clone()),
            headers.clone(),
            AxumPath(("thread-1".to_owned(), file.to_owned())),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], expected_mime);
        let csp = resp.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        assert!(
            csp.starts_with("sandbox;"),
            "{file} 必须返回 sandbox CSP: {csp}"
        );
        assert!(
            !csp.contains("allow-scripts"),
            "{file} 严禁 allow-scripts: {csp}"
        );
        assert!(
            !csp.contains("allow-same-origin"),
            "{file} 严禁 allow-same-origin: {csp}"
        );
        assert!(!csp.contains("script-src"), "{file} 严禁 script-src: {csp}");
    }

    // 3. P1：带 pathBase="cwd" 预览光栅图并回查注册的 media 资源不返 400/409
    std::fs::write(root.join("shot.png"), crate::tests::TEST_PNG_1X1).unwrap();
    let preview_png = preview::read_value(
        &state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "path": "./shot.png", "pathBase": "cwd"}),
    )
    .await
    .unwrap();
    assert_eq!(preview_png["ok"], true);
    assert_eq!(preview_png["kind"], "picture");
    let resource = preview_png["resource"].as_str().unwrap();
    let media_id = resource
        .strip_prefix("/api/workspace/media/")
        .unwrap()
        .to_owned();
    let media_resp = preview::media::content(
        State(state.clone()),
        AxumPath(media_id),
        axum::http::Method::GET,
        headers.clone(),
    )
    .await
    .unwrap();
    assert_eq!(media_resp.status(), axum::http::StatusCode::OK);

    // 4. P2：盘符根目录与 \\wsl$\ 仓库根在 project_relative_path 下不误返 403
    #[cfg(windows)]
    {
        let drive_root = Path::new(r"\\?\E:\");
        let eff = resolve_relative_against_cwd(drive_root, "src/app.ts");
        assert_eq!(
            project_relative_path(drive_root, &eff, false).unwrap(),
            "src/app.ts"
        );
        let wsl_dollar_root = Path::new(r"\\wsl$\Ubuntu\home\alice\repo");
        let eff_wsl = resolve_relative_against_cwd(wsl_dollar_root, "src/main.rs");
        assert_eq!(
            project_relative_path(wsl_dollar_root, &eff_wsl, false).unwrap(),
            "src/main.rs"
        );
        let wsl_root_only = Path::new(r"\\wsl$\Ubuntu\");
        assert_eq!(
            project_relative_path(wsl_root_only, "/index.html", false).unwrap(),
            "index.html"
        );
    }
    #[cfg(not(windows))]
    {
        let unix_root = Path::new("/");
        let eff = resolve_relative_against_cwd(unix_root, "src/app.ts");
        assert_eq!(
            project_relative_path(unix_root, &eff, false).unwrap(),
            "src/app.ts"
        );
    }
}

#[tokio::test]
async fn paths_exist_batch_checks_regular_files_and_rejects_escape_and_invalid_inputs() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join("packages").join("app")).unwrap();
    std::fs::write(root.join("src").join("app.ts"), "export const x = 1;\n").unwrap();
    std::fs::write(root.join("README.md"), "# readme\n").unwrap();
    std::fs::write(
        root.join("packages").join("app").join("page.md"),
        "# page\n",
    )
    .unwrap();

    let (web_state, _) = fixture_web_state(&repo);
    let device = repo.authorization.device.clone();

    // 真实创建工作区外文件与引擎目录文件，验证不泄露工作区外存在性且相对路径绝不落入引擎目录
    let outside_file = root.parent().unwrap().join("outside-secret-check.md");
    std::fs::write(&outside_file, "secret\n").unwrap();
    let outside_abs = elves_core::strip_verbatim_prefix(&outside_file, false)
        .to_string_lossy()
        .replace('\\', "/");
    let harness_dir = root.parent().unwrap().join("fake-harness-root");
    std::fs::create_dir_all(&harness_dir).unwrap();
    std::fs::write(harness_dir.join("config.toml"), "ok = true\n").unwrap();
    let harness_abs = elves_core::strip_verbatim_prefix(&harness_dir.join("config.toml"), false)
        .to_string_lossy()
        .replace('\\', "/");

    let abs_existing = elves_core::strip_verbatim_prefix(&root.join("src").join("app.ts"), false)
        .to_string_lossy()
        .replace('\\', "/");
    let res = paths_exist_value(
        &web_state,
        device.clone(),
        json!({
            "threadId": "thread-1",
            "pathBase": "cwd",
            "paths": [
                "src/app.ts",
                "src/app.ts",
                "./README.md",
                abs_existing,
                outside_abs,
                "../outside-secret-check.md",
                "antigravity.google/docs/changelog.md",
                "path/to/missing.md",
                "src",
                ".git/config",
                "../outside.md"
            ]
        }),
    )
    .await
    .unwrap();
    assert_eq!(res["ok"], true);
    let results = res["results"].as_object().unwrap();
    assert_eq!(results["src/app.ts"], json!(true));
    assert_eq!(results["./README.md"], json!(true));
    assert_eq!(results[&abs_existing], json!(true));
    assert_eq!(
        results[&outside_abs],
        json!(false),
        "工作区外真实存在的文件必须返回 false 不泄露存在性"
    );
    assert_eq!(
        results["../outside-secret-check.md"],
        json!(false),
        ".. 穿越到工作区外真实文件必须返回 false"
    );
    assert_eq!(
        results["antigravity.google/docs/changelog.md"],
        json!(false)
    );
    assert_eq!(results["path/to/missing.md"], json!(false));
    assert_eq!(results["src"], json!(false), "目录不应被当作可读文件");
    assert_eq!(
        results[".git/config"],
        json!(false),
        ".git 内部路径必须返回 false"
    );
    assert_eq!(
        results["../outside.md"],
        json!(false),
        "越界路径在批量探测中返回 false 且不中断其他项"
    );

    // projectId 身份与默认 pathBase="workspace" 查询
    let project_res = paths_exist_value(
        &web_state,
        device.clone(),
        json!({
            "projectId": "project-1",
            "paths": ["src/app.ts", "packages/app/page.md", "does/not/exist.md"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(project_res["ok"], true);
    assert_eq!(project_res["results"]["src/app.ts"], json!(true));
    assert_eq!(project_res["results"]["packages/app/page.md"], json!(true));
    assert_eq!(project_res["results"]["does/not/exist.md"], json!(false));

    // 子目录会话与引擎目录测试：直接调用生产核心 classify_paths_exist_targets + evaluate_paths_exist_batch，确保与线上零分叉
    let sub_cwd = root.join("packages").join("app");
    let eval_batch = |cwd: &Path, paths: Vec<String>, base: PathBase, roots: Vec<PathBuf>| {
        let (classified, needs) = classify_paths_exist_targets(cwd, root, paths, base);
        let cancelled = AtomicBool::new(false);
        let map = evaluate_paths_exist_batch(
            root,
            roots,
            classified,
            false,
            &cancelled,
            Instant::now() + PATHS_EXIST_TIMEOUT,
        )
        .unwrap();
        (map, needs)
    };
    let (cwd_map, cwd_needs) = eval_batch(
        &sub_cwd,
        vec![
            "./page.md".into(),
            "./README.md".into(),
            harness_abs.clone(),
            "1:foo/bar.md".into(),
            "a:b/c.md".into(),
            "C:config.toml".into(),
        ],
        PathBase::SessionCwd,
        vec![harness_dir.clone()],
    );
    assert!(cwd_needs, "含引擎绝对路径时须按需加载 harness_roots");
    assert_eq!(cwd_map["./page.md"], json!(true));
    assert_eq!(cwd_map["./README.md"], json!(false));
    assert_eq!(
        cwd_map[&harness_abs],
        json!(true),
        "所属引擎目录内的绝对路径在工作区有效时应正常识别"
    );
    assert_eq!(cwd_map["1:foo/bar.md"], json!(false));
    assert_eq!(cwd_map["a:b/c.md"], json!(false));
    assert_eq!(cwd_map["C:config.toml"], json!(false));

    // 仅含非盘符冒号路径时，不得误判为外部绝对路径去触发 harness_file_roots / wsl.exe
    assert!(!is_absolute_workspace_path("1:foo/bar.md"));
    assert!(!is_absolute_workspace_path("a:b/c.md"));
    assert!(!is_absolute_workspace_path("C:config.toml"));
    assert!(is_absolute_workspace_path("C:/repo/a.md"));
    assert!(is_absolute_workspace_path(r"\\?\C:\repo\a.md"));
    assert!(is_absolute_workspace_path("/home/u/a.md"));
    let (_, colon_only_needs) = eval_batch(
        &sub_cwd,
        vec![
            "1:foo/bar.md".into(),
            "a:b/c.md".into(),
            "C:config.toml".into(),
        ],
        PathBase::WorkspaceRoot,
        vec![harness_dir.clone()],
    );
    assert!(!colon_only_needs, "非盘符冒号路径绝不得触发引擎目录探测");

    let (ws_map, ws_needs) = eval_batch(
        &sub_cwd,
        vec!["README.md".into(), "config.toml".into()],
        PathBase::WorkspaceRoot,
        vec![harness_dir.clone()],
    );
    assert!(!ws_needs);
    assert_eq!(ws_map["README.md"], json!(true));
    assert_eq!(
        ws_map["config.toml"],
        json!(false),
        "相对路径绝不能越过工作区落入引擎目录"
    );

    // 引擎目录为符号链接/目录联接时，验证逻辑 raw_root 与 canonical_root 双向对齐 harness_file_target（不反向泄露 canonical 路径）
    #[cfg(unix)]
    {
        let link_root = root.parent().unwrap().join("fake-harness-symlink");
        if std::os::unix::fs::symlink(&harness_dir, &link_root).is_ok() {
            let logical_file =
                elves_core::strip_verbatim_prefix(&link_root.join("config.toml"), false)
                    .to_string_lossy()
                    .replace('\\', "/");
            let (sym_map, _) = eval_batch(
                &sub_cwd,
                vec![logical_file.clone(), harness_abs.clone()],
                PathBase::SessionCwd,
                vec![link_root.clone()],
            );
            assert_eq!(sym_map[&logical_file], json!(true), "逻辑引擎根路径须命中");
            assert_eq!(
                sym_map[&harness_abs],
                json!(false),
                "绕过逻辑根的 canonical 目标路径须拒绝，与 harness_file_target 一致"
            );
            let _ = std::fs::remove_file(&link_root);
        }
    }
    let _ = std::fs::remove_file(&outside_file);
    let _ = std::fs::remove_dir_all(&harness_dir);

    // 校验非法参数：空数组、超上限、含空串、未知字段、非法 pathBase、非法 includeDirectories、缺失身份
    for bad in [
        json!({"threadId": "thread-1", "paths": []}),
        json!({"threadId": "thread-1", "paths": (0..=MAX_PATHS_EXIST_BATCH).map(|i| format!("src/f{i}.ts")).collect::<Vec<_>>()}),
        json!({"threadId": "thread-1", "paths": ["   "]}),
        json!({"threadId": "thread-1", "paths": ["src/app.ts\0"]}),
        json!({"threadId": "thread-1", "paths": ["src/app.ts"], "extra": 1}),
        json!({"threadId": "thread-1", "paths": ["src/app.ts"], "pathBase": "host"}),
        json!({"threadId": "thread-1", "paths": ["src/app.ts"], "includeDirectories": "true"}),
        json!({"paths": ["src/app.ts"]}),
    ] {
        let err = paths_exist_value(&web_state, device.clone(), bad)
            .await
            .unwrap_err();
        assert_eq!(err.status_code(), 400);
    }
}

#[tokio::test]
async fn paths_exist_include_directories_returns_kinds_and_rejects_escapes() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    std::fs::create_dir_all(root.join("src").join("nested")).unwrap();
    std::fs::write(root.join("src").join("app.ts"), "export const x = 1;\n").unwrap();

    let outside_dir = root.parent().unwrap().join("paths-exist-outside-dir");
    std::fs::create_dir_all(&outside_dir).unwrap();
    let outside_file = outside_dir.join("secret.txt");
    std::fs::write(&outside_file, "secret\n").unwrap();

    let escape_dir_link = root.join("escape_dir");
    let escape_file_link = root.join("escape_file.txt");
    let git_link = root.join("git_alias");
    let inside_dir_link = root.join("src_alias");
    #[cfg(unix)]
    let file_symlink_ok = {
        std::os::unix::fs::symlink(&outside_dir, &escape_dir_link).unwrap();
        std::os::unix::fs::symlink(&outside_file, &escape_file_link).unwrap();
        std::os::unix::fs::symlink(root.join(".git"), &git_link).unwrap();
        std::os::unix::fs::symlink(root.join("src"), &inside_dir_link).unwrap();
        true
    };
    #[cfg(windows)]
    let file_symlink_ok = {
        let dir_links_ok = std::os::windows::fs::symlink_dir(&outside_dir, &escape_dir_link)
            .is_ok()
            && std::os::windows::fs::symlink_dir(root.join(".git"), &git_link).is_ok()
            && std::os::windows::fs::symlink_dir(root.join("src"), &inside_dir_link).is_ok();
        if !dir_links_ok {
            let _ = std::fs::remove_dir(&escape_dir_link);
            let _ = std::fs::remove_dir(&git_link);
            let _ = std::fs::remove_dir(&inside_dir_link);
            assert!(
                create_windows_junction(&escape_dir_link, &outside_dir)
                    && create_windows_junction(&git_link, &root.join(".git"))
                    && create_windows_junction(&inside_dir_link, &root.join("src")),
                "Windows 下必须能经 mklink /J 创建目录联接，不得静默跳过越界与 .git 隔离安全断言"
            );
        }
        std::os::windows::fs::symlink_file(&outside_file, &escape_file_link).is_ok()
    };

    let web_state = WebState {
        desktop: true,
        controller: repo.authorization.controller.clone(),
        settings: super::super::RemoteAccessSettings::default(),
    };
    let device = repo.authorization.device.clone();

    // 默认 includeDirectories=false 时保持既有行为：目录为 false 且不返回 kinds
    let default_res = paths_exist_value(
        &web_state,
        device.clone(),
        json!({
            "threadId": "thread-1",
            "paths": ["src", "src/app.ts"]
        }),
    )
    .await
    .unwrap();
    assert_eq!(default_res["results"]["src"], json!(false));
    assert_eq!(default_res["results"]["src/app.ts"], json!(true));
    assert!(default_res.get("kinds").is_none());

    // includeDirectories=true 时对文件/目录返回 kinds，严格拒绝 .git、工作区外路径与越界符号链接/目录联接
    let outside_abs = elves_core::strip_verbatim_prefix(&outside_file, false)
        .to_string_lossy()
        .replace('\\', "/");
    let mut query_paths = vec![
        "src/app.ts".to_owned(),
        "src".to_owned(),
        "./src/nested".to_owned(),
        ".git".to_owned(),
        ".git/config".to_owned(),
        "../paths-exist-outside-dir/secret.txt".to_owned(),
        outside_abs.clone(),
        "does/not/exist".to_owned(),
        "escape_dir".to_owned(),
        "escape_dir/secret.txt".to_owned(),
        "git_alias".to_owned(),
        "src_alias".to_owned(),
    ];
    if file_symlink_ok {
        query_paths.push("escape_file.txt".to_owned());
    }

    let res = paths_exist_value(
        &web_state,
        device,
        json!({
            "threadId": "thread-1",
            "includeDirectories": true,
            "paths": query_paths
        }),
    )
    .await
    .unwrap();
    let results = res["results"].as_object().unwrap();
    let kinds = res["kinds"].as_object().unwrap();
    assert_eq!(results["src/app.ts"], json!(true));
    assert_eq!(kinds["src/app.ts"], json!("file"));
    assert_eq!(results["src"], json!(true));
    assert_eq!(kinds["src"], json!("directory"));
    assert_eq!(results["./src/nested"], json!(true));
    assert_eq!(kinds["./src/nested"], json!("directory"));

    for rejected in [
        ".git",
        ".git/config",
        "../paths-exist-outside-dir/secret.txt",
        outside_abs.as_str(),
        "does/not/exist",
        "escape_dir",
        "escape_dir/secret.txt",
        "git_alias",
    ] {
        assert_eq!(results[rejected], json!(false), "{rejected} 必须返回 false");
        assert!(!kinds.contains_key(rejected), "{rejected} 不得写入 kinds");
    }
    assert_eq!(results["src_alias"], json!(true));
    assert_eq!(kinds["src_alias"], json!("directory"));
    if file_symlink_ok {
        assert_eq!(results["escape_file.txt"], json!(false));
        assert!(!kinds.contains_key("escape_file.txt"));
    }

    let _ = std::fs::remove_dir(&escape_dir_link);
    let _ = std::fs::remove_file(&escape_dir_link);
    let _ = std::fs::remove_file(&escape_file_link);
    let _ = std::fs::remove_dir(&git_link);
    let _ = std::fs::remove_file(&git_link);
    let _ = std::fs::remove_dir(&inside_dir_link);
    let _ = std::fs::remove_file(&inside_dir_link);
    let _ = std::fs::remove_dir_all(&outside_dir);
}

#[tokio::test]
async fn mention_search_supports_empty_query_fuzzy_scoring_ignores_and_symlink_escape() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    std::fs::create_dir_all(root.join("src").join("features")).unwrap();
    std::fs::create_dir_all(root.join("docs")).unwrap();
    std::fs::create_dir_all(root.join("node_modules").join("pkg")).unwrap();
    std::fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
    std::fs::write(root.join("README.md"), "# readme\n").unwrap();
    std::fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    std::fs::write(
        root.join("src").join("features").join("mention_picker.js"),
        "export const ok = true;\n",
    )
    .unwrap();
    std::fs::write(root.join("docs").join("guide.md"), "# guide\n").unwrap();
    std::fs::write(
        root.join("node_modules").join("pkg").join("index.js"),
        "module.exports = 1;\n",
    )
    .unwrap();

    // 提交初始文件后单独修改 src/main.rs，验证 Git 变更项在空查询优先排在最前
    git_commit_all(root, "init").await;
    std::fs::write(
        root.join("src").join("main.rs"),
        "fn main() { println!(\"changed\"); }\n",
    )
    .unwrap();

    // 工作区外文件与指向工作区外的软链接/目录联接不得出现在检索结果中
    let outside_dir = root.parent().unwrap().join("mention-outside-dir");
    std::fs::create_dir_all(&outside_dir).unwrap();
    let outside_file = outside_dir.join("mention-outside-secret.txt");
    std::fs::write(&outside_file, "secret\n").unwrap();
    let escape_dir_link = root.join("escape_dir");
    let escape_link = root.join("escape_link.txt");
    #[cfg(unix)]
    let file_symlink_created = {
        std::os::unix::fs::symlink(&outside_dir, &escape_dir_link).unwrap();
        std::os::unix::fs::symlink(&outside_file, &escape_link).unwrap();
        true
    };
    #[cfg(windows)]
    let file_symlink_created = {
        if std::os::windows::fs::symlink_dir(&outside_dir, &escape_dir_link).is_err() {
            assert!(
                create_windows_junction(&escape_dir_link, &outside_dir),
                "Windows 下必须能经 mklink /J 创建 escape_dir 目录联接，不得静默跳过越界链接过滤断言"
            );
        }
        std::os::windows::fs::symlink_file(&outside_file, &escape_link).is_ok()
    };

    let (web_state, _) = fixture_web_state(&repo);
    let device = repo.authorization.device.clone();

    // 1) 空查询：注入固定的 `git status --porcelain=v1 -z` 字节，脱离 1,200ms 墙钟验证 Git 变更项优先、
    // 顶层目录/文件排序及过滤 .git / node_modules / 越界软链接（真实 git 与超时回退由独立用例验证）。
    let deterministic_budgets = MentionSearchBudgets {
        request_timeout: GIT_TIMEOUT,
        index_build_timeout: GIT_TIMEOUT,
        scan_min_timeout: MENTION_SCAN_MIN_TIMEOUT,
        git_ls_timeout: GIT_TIMEOUT,
        git_status_timeout: GIT_TIMEOUT,
    };
    let empty_res = mention_search_value_with_options(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "query": "", "limit": 60}),
        deterministic_budgets,
        |_, _| async {
            Ok(GitOutput {
                bytes: b" M src/main.rs\0".to_vec(),
                stderr: Vec::new(),
                success: true,
                exit_code: Some(0),
                truncated: false,
            })
        },
    )
    .await
    .unwrap();
    assert_eq!(empty_res["ok"], true);
    let items = empty_res["items"].as_array().unwrap();
    assert!(!items.is_empty());
    assert_eq!(items[0]["path"], "src/main.rs");
    assert_eq!(items[0]["changed"], true);
    assert_eq!(items[0]["changeStatus"], "M");
    assert!(
        items.iter().all(|it| {
            let p = it["path"].as_str().unwrap();
            p != ".git"
                && !p.starts_with(".git/")
                && p != "node_modules"
                && !p.starts_with("node_modules/")
                && p != "escape_dir"
                && !p.starts_with("escape_dir/")
                && p != "escape_link.txt"
        }),
        "结果绝不能包含 .git / node_modules / 越界软链接或目录联接: {items:?}"
    );
    // 顶层目录与文件应在未变更深层文件之前出现
    let src_dir_idx = items
        .iter()
        .position(|it| it["path"] == "src" && it["kind"] == "directory");
    let deep_file_idx = items
        .iter()
        .position(|it| it["path"] == "src/features/mention_picker.js");
    assert!(
        src_dir_idx.is_some() && deep_file_idx.is_some() && src_dir_idx < deep_file_idx,
        "空查询应优先输出顶层目录再输出深层未变更文件"
    );

    // 2) 非空查询：大小写不敏感精确 basename > 前缀 > 子序列模糊匹配，且支持目录检索
    let fuzzy_res = mention_search_value(
        &web_state,
        device.clone(),
        json!({"projectId": "project-1", "query": "MNPK", "limit": 10}),
    )
    .await
    .unwrap();
    let fuzzy_items = fuzzy_res["items"].as_array().unwrap();
    assert!(
        fuzzy_items
            .iter()
            .any(|it| it["path"] == "src/features/mention_picker.js"),
        "子序列模糊匹配应命中 mention_picker.js: {fuzzy_items:?}"
    );

    let exact_res = mention_search_value(
        &web_state,
        device.clone(),
        json!({"threadId": "thread-1", "query": "MAIN.RS", "limit": 10}),
    )
    .await
    .unwrap();
    assert_eq!(exact_res["items"][0]["path"], "src/main.rs");

    // 3) 非 Git 目录回退 BFS 扫描：同样跳过 .git / node_modules / .venv 与越界软链接
    let non_git = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(non_git.path().join("src")).unwrap();
    std::fs::create_dir_all(non_git.path().join("node_modules").join("a")).unwrap();
    std::fs::create_dir_all(non_git.path().join(".venv").join("lib")).unwrap();
    std::fs::write(non_git.path().join("src").join("app.rs"), "fn a() {}\n").unwrap();
    std::fs::write(
        non_git.path().join("node_modules").join("a").join("x.js"),
        "",
    )
    .unwrap();
    std::fs::write(non_git.path().join(".venv").join("lib").join("y.py"), "").unwrap();
    let cancelled = AtomicBool::new(false);
    let bfs_limits = index_service::IndexScanLimits {
        max_primary_entries: MAX_MENTION_INDEX_ENTRIES,
        max_ignored_entries: 0,
        max_directories: MAX_MENTION_BFS_DIRECTORIES,
        max_ignored_directories: 0,
    };
    let bfs_build = index_service::scan_workspace_snapshot(
        non_git.path(),
        bfs_limits,
        &cancelled,
        Instant::now() + Duration::from_secs(4),
    )
    .unwrap();
    assert!(!bfs_build.primary_truncated && !bfs_build.timed_out && !bfs_build.cancelled);
    let bfs_paths: Vec<&str> = bfs_build
        .entries
        .iter()
        .filter(|e| e.is_within_workspace() && !e.is_ignored())
        .map(|e| e.path())
        .collect();
    assert!(bfs_paths.contains(&"src"));
    assert!(bfs_paths.contains(&"src/app.rs"));
    assert!(
        !bfs_paths
            .iter()
            .any(|p| p.contains("node_modules") || p.contains(".venv"))
    );

    // 4) resolve_strict_workspace_targets_batch 单次解析文件与目录并静默跳过不存在/越界项
    let mut batch_inputs = vec![
        ("src/main.rs".to_owned(), None),
        ("src/features".to_owned(), None),
        ("src/missing.rs".to_owned(), None),
        (
            "../mention-outside-dir/mention-outside-secret.txt".to_owned(),
            None,
        ),
        (".git/config".to_owned(), None),
        ("escape_dir".to_owned(), None),
        ("escape_dir/mention-outside-secret.txt".to_owned(), None),
    ];
    if file_symlink_created {
        batch_inputs.push(("escape_link.txt".to_owned(), None));
    }
    let batch_resolved =
        resolve_strict_workspace_targets_batch(root.clone(), batch_inputs, &repo.authorization)
            .await
            .unwrap();
    let resolved_rels: Vec<&str> = batch_resolved.iter().map(|(r, _)| r.as_str()).collect();
    assert_eq!(resolved_rels, vec!["src/main.rs", "src/features"]);

    // 5) 非法参数返回 400
    for bad in [
        json!({"threadId": "thread-1", "query": "a".repeat(257)}),
        json!({"threadId": "thread-1", "limit": -5}),
        json!({"threadId": "thread-1", "limit": "10"}),
        json!({"threadId": "thread-1", "unknown": true}),
        json!({"query": "main"}),
    ] {
        let err = mention_search_value(&web_state, device.clone(), bad)
            .await
            .unwrap_err();
        assert_eq!(err.status_code(), 400);
    }

    let _ = std::fs::remove_dir(&escape_dir_link);
    let _ = std::fs::remove_file(&escape_dir_link);
    let _ = std::fs::remove_file(&escape_link);
    let _ = std::fs::remove_dir_all(&outside_dir);
}

#[tokio::test]
async fn mention_search_real_git_marks_changed_file() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
    git_commit_all(root, "init").await;
    std::fs::write(
        root.join("src").join("main.rs"),
        "fn main() { println!(\"changed\"); }\n",
    )
    .unwrap();

    let (web_state, _) = fixture_web_state(&repo);
    let canonical_root = std::fs::canonicalize(root).unwrap();
    // 走真实 `git status --porcelain=v1 -z` 子进程与生产入口 `load_mention_change_set_with_fetcher` 验证变更标记。
    let changes = load_mention_change_set_with_fetcher(
        &web_state,
        &canonical_root,
        true,
        GIT_TIMEOUT,
        || {
            git(
                &canonical_root,
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=normal",
                    "--ignore-submodules=all",
                ],
                MAX_STATUS_BYTES,
                &repo.authorization,
            )
        },
    )
    .await;
    assert_eq!(changes.status_for("src/main.rs"), Some("M"));

    let entries = vec![
        index_service::IndexedPathEntry::new("README.md".to_owned(), 10, false, false, true, false),
        index_service::IndexedPathEntry::new("src".to_owned(), 0, true, false, true, false),
        index_service::IndexedPathEntry::new(
            "docs/main.rs".to_owned(),
            20,
            false,
            false,
            true,
            false,
        ),
        index_service::IndexedPathEntry::new(
            "src/main.rs".to_owned(),
            20,
            false,
            false,
            true,
            false,
        ),
    ];
    let empty_outcome = index_service::rank_entries(
        &entries,
        index_service::RankSearchParams {
            consumer: index_service::SearchConsumer::MentionPopup,
            query: "",
            limit: 10,
            include_ignored: false,
            is_changed: |path| changes.status_for(path).is_some(),
            is_allowed: |_| true,
            cancelled: None,
        },
    );
    assert!(!empty_outcome.cancelled);
    assert_eq!(empty_outcome.total_matches, entries.len());
    let items: Vec<MentionSearchItem> = empty_outcome
        .indices
        .into_iter()
        .map(|idx| mention_search_item_from_entry(&entries[idx], &changes))
        .collect();
    assert_eq!(
        items[0].path, "src/main.rs",
        "真实 git 变更文件在生产 rank_entries 空查询排序中必须排在首位"
    );
    assert!(items[0].changed, "真实 git 变更文件必须被标记为已变更");
    assert_eq!(items[0].change_status.as_deref(), Some("M"));

    // 同名文件非空查询下，生产 rank_entries 必须为真实 git 变更文件提供加权优先排序。
    let query_outcome = index_service::rank_entries(
        &entries,
        index_service::RankSearchParams {
            consumer: index_service::SearchConsumer::MentionPopup,
            query: "main.rs",
            limit: 10,
            include_ignored: false,
            is_changed: |path| changes.status_for(path).is_some(),
            is_allowed: |_| true,
            cancelled: None,
        },
    );
    assert!(!query_outcome.cancelled);
    assert_eq!(
        entries[query_outcome.indices[0]].path(),
        "src/main.rs",
        "非空查询命中同名文件时，已变更文件应优先于未变更文件"
    );
}

#[tokio::test]
async fn mention_change_set_timeout_falls_back_to_empty_with_paused_clock() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let (web_state, _) = fixture_web_state(&repo);
    let canonical_root = std::fs::canonicalize(&repo.root).unwrap();

    // 注入永不返回的取数来源并按生产常量 MENTION_GIT_STATUS_TIMEOUT（1,200ms）配合暂停时钟，
    // 确认超时回退分支仍稳定返回空变更集。
    tokio::time::pause();
    let changes = load_mention_change_set_with_fetcher(
        &web_state,
        &canonical_root,
        true,
        MENTION_GIT_STATUS_TIMEOUT,
        || std::future::pending::<Result<GitOutput, ApiError>>(),
    )
    .await;
    assert!(
        changes.status_for("src/main.rs").is_none(),
        "超时后必须安全回退为空变更集"
    );
}

#[tokio::test]
async fn mention_search_does_not_cache_timed_out_or_cancelled_partial_index() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = std::fs::canonicalize(&repo.root).unwrap();
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();

    let web_state = WebState {
        desktop: false,
        controller: repo.authorization.controller.clone(),
        settings: super::super::RemoteAccessSettings::default(),
    };
    let path_index = web_state.controller.workspace.path_index();
    let topology = index_service::WorkspaceWatchTopology {
        topology_version: 1,
        generation: 1,
        watch_ready: true,
    };

    // 1) 生产扫描入口显式区分 timed_out / cancelled 与 primary_truncated
    let expired = Instant::now() - Duration::from_millis(1);
    let scan_timed_out = index_service::scan_workspace_snapshot(
        &root,
        index_service::IndexScanLimits::production(),
        &AtomicBool::new(false),
        expired,
    )
    .unwrap();
    assert!(scan_timed_out.timed_out);
    assert!(!scan_timed_out.cancelled);
    assert!(!scan_timed_out.primary_truncated);
    assert!(scan_timed_out.entries.is_empty());

    let cancelled_flag = AtomicBool::new(true);
    let scan_cancelled = index_service::scan_workspace_snapshot(
        &root,
        index_service::IndexScanLimits::production(),
        &cancelled_flag,
        Instant::now() + Duration::from_secs(4),
    )
    .unwrap();
    assert!(scan_cancelled.cancelled);
    assert!(!scan_cancelled.timed_out);
    assert!(!scan_cancelled.primary_truncated);
    assert!(scan_cancelled.entries.is_empty());

    // 2) timed_out / cancelled 且 entries 为空 -> 生产 finalize_snapshot_build 返回 503 且不写入共享缓存
    let timeout_err =
        index_service::finalize_snapshot_build(path_index, &root, Some(topology), scan_timed_out)
            .unwrap_err();
    assert_eq!(timeout_err.status_code(), 503);
    assert!(timeout_err.message.contains("超时"));
    assert!(
        path_index.peek_fresh(&root, Some(topology)).is_none(),
        "超时空索引绝不能污染共享工作区缓存"
    );

    let cancel_err =
        index_service::finalize_snapshot_build(path_index, &root, Some(topology), scan_cancelled)
            .unwrap_err();
    assert_eq!(cancel_err.status_code(), 503);
    assert!(cancel_err.message.contains("已取消"));
    assert!(
        path_index.peek_fresh(&root, Some(topology)).is_none(),
        "取消空索引绝不能污染共享工作区缓存"
    );

    let make_single_file_build =
        |primary_truncated: bool, timed_out: bool| index_service::WorkspaceSnapshotBuild {
            entries: vec![index_service::IndexedPathEntry::new(
                "src/main.rs".to_owned(),
                12,
                false,
                false,
                true,
                false,
            )],
            dir_mtime_stamps: vec![(root.clone(), index_service::read_path_mtime(&root))],
            has_git_marker: true,
            primary_count: 1,
            ignored_count: 0,
            primary_truncated,
            ignored_truncated: false,
            timed_out,
            cancelled: false,
        };

    // 3) timed_out 但已有部分条目 -> 返回 primary_truncated=true 降级响应，同样绝不写入共享缓存
    let partial_snapshot = index_service::finalize_snapshot_build(
        path_index,
        &root,
        Some(topology),
        make_single_file_build(false, true),
    )
    .unwrap();
    assert!(partial_snapshot.primary_truncated);
    assert!(partial_snapshot.truncated_for(false));
    assert_eq!(partial_snapshot.entries.len(), 1);
    assert!(
        path_index.peek_fresh(&root, Some(topology)).is_none(),
        "超时残缺索引绝不能写入共享工作区缓存"
    );

    // 4) primary_truncated=true 属于完整有效受限索引，生产 finalize_snapshot_build 允许写入共享缓存
    let cached_snapshot = index_service::finalize_snapshot_build(
        path_index,
        &root,
        Some(topology),
        make_single_file_build(true, false),
    )
    .unwrap();
    assert!(cached_snapshot.primary_truncated);
    assert!(cached_snapshot.truncated_for(false));
    assert!(
        path_index.peek_fresh(&root, Some(topology)).is_some(),
        "受限上限截断的有效索引应当写入共享工作区缓存"
    );
}

#[tokio::test]
async fn workspace_index_service_unifies_gitignore_layers_ranking_and_live_invalidation() {
    let (_fixture, _state, repo) = fixture_repo().await;
    let root = &repo.root;
    std::fs::create_dir_all(root.join("apps/elves-workspace/src/workspace/reader")).unwrap();
    std::fs::create_dir_all(root.join("temp/snapshots/v1")).unwrap();
    std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    std::fs::write(root.join(".gitignore"), "temp/\nnode_modules/\n").unwrap();
    std::fs::write(
        root.join("apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"),
        "export function FilesTreeView() {}\n",
    )
    .unwrap();
    std::fs::write(
        root.join("temp/changes-font-comparison-20261221.html"),
        "<!doctype html><title>cmp</title>\n",
    )
    .unwrap();
    std::fs::write(
        root.join("temp/snapshots/v1/ReaderListViews.tsx"),
        "// ignored snapshot duplicate\n",
    )
    .unwrap();
    std::fs::write(
        root.join("node_modules/pkg/index.js"),
        "module.exports = 1;\n",
    )
    .unwrap();

    let (state, headers) = fixture_web_state(&repo);

    // 1) 主层存在命中时默认屏蔽 temp/ 快照副本噪音，同时上报 ignoredMatchCount=1；多段路径缩写 w/r/RLV 精准命中。
    let primary_hit = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId": "thread-1", "path": "", "query": "w/r/RLV"})),
        )
        .await
        .unwrap(),
    )
    .await;
    let primary_files = primary_hit["files"].as_array().unwrap();
    assert_eq!(primary_files.len(), 1);
    assert_eq!(
        primary_files[0]["path"],
        "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"
    );
    assert_eq!(primary_hit["autoIncludedIgnored"], false);

    let name_hit = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId": "thread-1", "path": "", "query": "ReaderListViews"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(name_hit["files"].as_array().unwrap().len(), 1);
    assert_eq!(name_hit["ignoredMatchCount"], 1);

    // 2) 显式开启 includeIgnored=true 时同时返回主层与忽略层，且主层排在忽略层之前并标注 ignored=true。
    let both_layers = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({
                "threadId": "thread-1",
                "path": "",
                "query": "ReaderListViews",
                "includeIgnored": true
            })),
        )
        .await
        .unwrap(),
    )
    .await;
    let both_files = both_layers["files"].as_array().unwrap();
    assert_eq!(both_files.len(), 2);
    assert_eq!(
        both_files[0]["path"],
        "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"
    );
    assert_eq!(
        both_files[1]["path"],
        "temp/snapshots/v1/ReaderListViews.tsx"
    );
    assert_eq!(both_files[1]["ignored"], true);

    // 3) 主层零命中时（如搜 temp 下的临时对比稿 changes-font-comparison-20261221.html）自动穿透回退 Ignored 层！
    let auto_fallback = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({
                "threadId": "thread-1",
                "path": "",
                "query": "changes-font-comparison-20261221.html"
            })),
        )
        .await
        .unwrap(),
    )
    .await;
    let fallback_files = auto_fallback["files"].as_array().unwrap();
    assert_eq!(fallback_files.len(), 1);
    assert_eq!(
        fallback_files[0]["path"],
        "temp/changes-font-comparison-20261221.html"
    );
    assert_eq!(fallback_files[0]["ignored"], true);
    assert_eq!(auto_fallback["autoIncludedIgnored"], true);
    assert_eq!(auto_fallback["truncated"], false);

    // 4) HardPrune 目录（node_modules）即使开启 includeIgnored 也绝不泄漏到结果中，且目录本身可被检索。
    let nm_res = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({
                "threadId": "thread-1",
                "path": "",
                "query": "node_modules",
                "includeIgnored": true
            })),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(nm_res["files"].as_array().unwrap().len(), 0);

    let dir_res = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId": "thread-1", "path": "", "query": "workspace/reader"})),
        )
        .await
        .unwrap(),
    )
    .await;
    let dir_files = dir_res["files"].as_array().unwrap();
    assert_eq!(
        dir_files[0]["path"],
        "apps/elves-workspace/src/workspace/reader"
    );
    assert_eq!(dir_files[0]["kind"], "directory");

    // 4b) 尾斜杠目录作用域（`workspace/reader/`）优先命中该目录内直接子文件，且根斜杠 `/` 仅展示顶层项不触发假截断。
    let trailing_slash_res = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId": "thread-1", "path": "", "query": "workspace/reader/"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(
        trailing_slash_res["files"][0]["path"],
        "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"
    );
    let root_slash_res = fixture_response_json(
        files(
            State(state.clone()),
            headers.clone(),
            Json(json!({"threadId": "thread-1", "path": "", "query": "/"})),
        )
        .await
        .unwrap(),
    )
    .await;
    assert!(
        root_slash_res["files"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| !item["path"].as_str().unwrap().contains('/')),
        "仅输入 `/` 时应仅展示工作区顶层条目而不倾泻深层子树"
    );

    // 5) paths-exist 命中热快照内存短路，同时刚写入磁盘尚未刷新的新文件仍能经磁盘兜底返回 true；mark_dirty 立即失效旧快照。
    std::fs::write(root.join("fresh-unindexed.txt"), "new").unwrap();
    let exist_res = paths_exist_value(
        &state,
        repo.authorization.device.clone(),
        json!({
            "threadId": "thread-1",
            "includeDirectories": true,
            "paths": [
                "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx",
                "apps/elves-workspace/src/workspace/reader",
                "fresh-unindexed.txt",
                "missing-nope.txt"
            ]
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        exist_res["results"]["apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"],
        true
    );
    assert_eq!(
        exist_res["kinds"]["apps/elves-workspace/src/workspace/reader"],
        "directory"
    );
    assert_eq!(exist_res["results"]["fresh-unindexed.txt"], true);
    assert_eq!(exist_res["results"]["missing-nope.txt"], false);

    // 6) 浅层忽略目录 temp/ 实时创建与删除文件时，无需人工 mark_dirty 也能经 mtime 指纹即时失效刷新。
    let query_files = |query: &'static str| {
        let state = state.clone();
        let headers = headers.clone();
        async move {
            fixture_response_json(
                files(
                    State(state),
                    headers,
                    Json(json!({"threadId": "thread-1", "path": "", "query": query})),
                )
                .await
                .unwrap(),
            )
            .await
        }
    };
    tokio::time::sleep(Duration::from_millis(25)).await;
    let probe_path = root.join("temp/_live_probe_1221.txt");
    std::fs::write(&probe_path, "probe").unwrap();
    let probe_hit = query_files("_live_probe_1221").await;
    assert_eq!(probe_hit["files"].as_array().unwrap().len(), 1);
    assert_eq!(probe_hit["files"][0]["path"], "temp/_live_probe_1221.txt");

    tokio::time::sleep(Duration::from_millis(25)).await;
    std::fs::remove_file(&probe_path).unwrap();
    let probe_gone = query_files("_live_probe_1221").await;
    assert_eq!(probe_gone["files"].as_array().unwrap().len(), 0);

    assert!(
        state
            .controller
            .workspace
            .path_index()
            .peek_fresh(root, None)
            .is_some()
    );
    state.controller.workspace.path_index().mark_dirty(root);
    assert!(
        state
            .controller
            .workspace
            .path_index()
            .peek_fresh(root, None)
            .is_none(),
        "mark_dirty 后旧快照必须立即失效"
    );
}

#[test]
fn ui027_06_local_browser_file_url_strips_windows_verbatim_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let file_path = dir.path().join("hello.txt");
    std::fs::write(&file_path, "hi").unwrap();
    let canonical_root = std::fs::canonicalize(dir.path()).unwrap();
    let url = local_browser_file_url(&canonical_root, "hello.txt").unwrap();
    let text = url.as_str();
    assert!(
        text.starts_with("file:///"),
        "应产出标准 file:/// URL，实际 {text}"
    );
    assert!(
        !text.contains("\\\\?\\") && !text.to_ascii_lowercase().contains("%5c%5c%3f"),
        "URL 不得残留 Windows 扩展前缀：{text}"
    );
    assert!(text.ends_with("/hello.txt"), "实际 {text}");
}

#[tokio::test]
async fn ui027_03_match_registered_project_absolute_target_skips_incompatible_wsl_root() {
    let (_dir, auth) = crate::tests::harness_fixture().await;
    let desktop_auth = crate::tests::desktop_authorization(auth).await;
    // 使用仓库外部独立临时目录，避免 git rev-parse --show-toplevel 命中外层仓库根。
    let proj_wrap = tempfile::tempdir().unwrap();
    let proj_b = proj_wrap.path().join("proj-b");
    std::fs::create_dir_all(&proj_b).unwrap();
    let target = proj_b.join("notes.md");
    std::fs::write(&target, "# ok\n").unwrap();
    let target_str = target.to_string_lossy().replace('\\', "/");
    let registered = vec![
        PathBuf::from(r"\\wsl.localhost\Ubuntu-22.04\home\u\proj-wsl"),
        proj_b.clone(),
    ];
    let hit =
        match_registered_project_absolute_target(&registered, &target_str, None, &desktop_auth)
            .await;
    let (matched_root, rel, _) = hit.expect("遇不兼容 WSL 候选根时应 continue 并命中后序项目根");
    assert_eq!(rel, "notes.md");
    assert_eq!(
        elves_core::normalize_path_key(&matched_root.to_string_lossy()),
        elves_core::normalize_path_key(&proj_b.to_string_lossy())
    );
}

async fn writable_remote_workspace_fixture() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Repository,
    WebState,
    HeaderMap,
) {
    let (fixture, state_dir, repo) = fixture_repo().await;
    repo.authorization
        .controller
        .publish_access_policy(&super::super::RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..super::super::RemoteAccessSettings::default()
        });
    let (remote_state, remote_headers) = fixture_web_state(&repo);
    (fixture, state_dir, repo, remote_state, remote_headers)
}

/// 在不关闭远程隧道、不修改远程访问策略、不清空已登记远程设备的前提下，
/// 向同一 `HarnessController` 注册共存的本机桌面设备与 `desktop_channel == true` 授权，供双端隔离回归共用。
async fn attach_coexisting_desktop_device(
    controller: &std::sync::Arc<crate::HarnessController>,
) -> (WebState, HarnessAuthorization) {
    let desktop_device = controller
        .auth
        .attach_test_desktop_device("coexisting-desktop-device")
        .await;
    let desktop_state = WebState {
        desktop: true,
        controller: controller.clone(),
        settings: super::super::RemoteAccessSettings::default(),
    };
    let desktop_auth = desktop_state.authorization(desktop_device, None);
    assert!(
        desktop_auth.is_desktop_channel(),
        "共存桌面授权必须具备 desktop_channel == true"
    );
    desktop_auth.check().await.unwrap();
    (desktop_state, desktop_auth)
}

#[cfg(windows)]
fn create_windows_junction(link: &Path, target: &Path) -> bool {
    let resolved_target = std::fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let clean_link = elves_core::strip_verbatim_prefix(link, false)
        .to_string_lossy()
        .replace('/', "\\");
    let clean_target = elves_core::strip_verbatim_prefix(&resolved_target, false)
        .to_string_lossy()
        .replace('/', "\\");
    elves_core::process::hidden_command("cmd")
        .args(["/C", "mklink", "/J", &clean_link, &clean_target])
        .status()
        .is_ok_and(|status| status.success())
}

#[tokio::test]
async fn p0_remote_trust_scope_allows_engine_temp_artifacts_and_blocks_secrets_and_untrusted_escapes()
 {
    let (_fixture, state_dir, repo, remote_state, remote_headers) =
        writable_remote_workspace_fixture().await;
    let controller = &repo.authorization.controller;
    // 显式登记当前测试仓库为已注册本地项目，保证干净 CI 与开发机上的 `/api/images` 受信任根行为一致。
    controller
        .engines
        .codex()
        .add_local_folder(&repo.root.to_string_lossy())
        .await
        .unwrap();
    let (desktop_state, desktop_auth) = attach_coexisting_desktop_device(controller).await;

    // 1. 在系统临时目录（脱离当前代码仓库，避免受开发机 `.codex-global-state.json` 污染）构造模拟引擎目录与未注册私人目录
    let fake_home_dir = tempfile::tempdir().unwrap();
    let fake_home = std::fs::canonicalize(fake_home_dir.path()).unwrap();
    let gemini_dir = fake_home.join(".gemini");
    let codex_dir = fake_home.join(".codex");
    let claude_dir = fake_home.join(".claude");
    let agents_dir = fake_home.join(".agents");
    let outside_dir = fake_home.join("private-notes");
    std::fs::create_dir_all(gemini_dir.join("antigravity-cli/brain/conv-1")).unwrap();
    std::fs::create_dir_all(gemini_dir.join("config")).unwrap();
    std::fs::create_dir_all(codex_dir.join("tmp")).unwrap();
    std::fs::create_dir_all(claude_dir.join("plans")).unwrap();
    std::fs::create_dir_all(agents_dir.join("skills/demo")).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let agy_brain = gemini_dir.join("antigravity-cli/brain/conv-1/plan.md");
    let codex_tmp = codex_dir.join("tmp/tool-output.txt");
    let claude_plan = claude_dir.join("plans/step1.md");
    let shared_skill = agents_dir.join("skills/demo/SKILL.md");
    std::fs::write(&agy_brain, "# AGY Brain Plan\n").unwrap();
    std::fs::write(&codex_tmp, "codex temp output\n").unwrap();
    std::fs::write(&claude_plan, "# Claude Plan\n").unwrap();
    std::fs::write(&shared_skill, "# Demo Skill\n").unwrap();

    let oauth_creds = gemini_dir.join("oauth_creds.json");
    let mcp_cfg = gemini_dir.join("config/mcp_config.json");
    let codex_auth = codex_dir.join("auth.json");
    let codex_cfg = codex_dir.join("config.toml");
    let claude_settings = claude_dir.join("settings.json");
    let claude_creds = claude_dir.join(".credentials.json");
    let claude_dot = fake_home.join(".claude.json");
    let outside_secret = outside_dir.join("bank.txt");
    for secret in [
        &oauth_creds,
        &mcp_cfg,
        &codex_auth,
        &codex_cfg,
        &claude_settings,
        &claude_creds,
        &claude_dot,
        &outside_secret,
    ] {
        std::fs::write(secret, "{\"secret\":true}\n").unwrap();
    }

    // 2. 通过符号链接或 Windows 非管理员 NTFS 目录联接测试工作区内逃逸，杜绝标准 Windows 下静默跳过核心断言
    let state_key_file = state_dir.path().join("remote-access-key.json");
    let link_outside = repo.root.join("escape-outside.txt");
    let link_state_key = repo.root.join("escape-access-key.json");
    let link_oauth = repo.root.join("escape-oauth.json");
    let mut created_junctions: Vec<PathBuf> = Vec::new();
    #[cfg(unix)]
    let escape_targets = {
        std::os::unix::fs::symlink(&outside_secret, &link_outside).unwrap();
        std::os::unix::fs::symlink(&state_key_file, &link_state_key).unwrap();
        std::os::unix::fs::symlink(&oauth_creds, &link_oauth).unwrap();
        (
            "escape-outside.txt",
            "escape-access-key.json",
            "escape-oauth.json",
        )
    };
    #[cfg(windows)]
    let escape_targets = {
        let file_links_ok = std::os::windows::fs::symlink_file(&outside_secret, &link_outside)
            .is_ok()
            && std::os::windows::fs::symlink_file(&state_key_file, &link_state_key).is_ok()
            && std::os::windows::fs::symlink_file(&oauth_creds, &link_oauth).is_ok();
        if file_links_ok {
            (
                "escape-outside.txt",
                "escape-access-key.json",
                "escape-oauth.json",
            )
        } else {
            let _ = std::fs::remove_file(&link_outside);
            let _ = std::fs::remove_file(&link_state_key);
            let _ = std::fs::remove_file(&link_oauth);
            let j_outside = repo.root.join("escape-outside-dir");
            let j_state = repo.root.join("escape-state-dir");
            let j_gemini = repo.root.join("escape-gemini-dir");
            assert!(
                create_windows_junction(&j_outside, &outside_dir)
                    && create_windows_junction(&j_state, state_dir.path())
                    && create_windows_junction(&j_gemini, &gemini_dir),
                "Windows 下必须能经 mklink /J 创建目录联接以真实覆盖越界拦截"
            );
            created_junctions.extend([j_outside, j_state, j_gemini]);
            (
                "escape-outside-dir/bank.txt",
                "escape-state-dir/remote-access-key.json",
                "escape-gemini-dir/oauth_creds.json",
            )
        }
    };

    // 验证统一策略引擎对引擎临时产物放行、对全部机密禁区与未授信逃逸一票否决
    let engine_roots = [
        gemini_dir.clone(),
        codex_dir.clone(),
        claude_dir.clone(),
        agents_dir.clone(),
    ];
    let remote_policy = path_security::PathAccessPolicy::for_workspace_request(
        &remote_state,
        None,
        Some(&repo.root),
        &repo.authorization,
    )
    .await;
    for allowed_temp in [&agy_brain, &codex_tmp, &claude_plan, &shared_skill] {
        let anchor = engine_roots
            .iter()
            .find(|r| allowed_temp.starts_with(r))
            .unwrap();
        assert!(
            remote_policy.allows_canonical(anchor, allowed_temp),
            "引擎临时产物与 Skill 必须在远程端可读: {allowed_temp:?}"
        );
    }
    // 使用当前工作区根作为 anchor 验证未授信外部目录与全局/后缀机密均被远程策略拒绝，
    // 同时以各自引擎目录作为 anchor 验证引擎目录内机密文件即便命中同根也会被一票否决。
    for (anchor, denied_secret) in [
        (&gemini_dir, &oauth_creds),
        (&gemini_dir, &mcp_cfg),
        (&codex_dir, &codex_auth),
        (&codex_dir, &codex_cfg),
        (&claude_dir, &claude_creds),
        (&fake_home, &claude_dot),
        (&repo.root, &claude_settings),
        (&repo.root, &state_key_file),
        (&repo.root, &outside_secret),
    ] {
        assert!(
            !remote_policy.allows_canonical(anchor, denied_secret),
            "远程端必须拦截机密与未授信文件: anchor={anchor:?}, target={denied_secret:?}"
        );
    }
    assert!(
        !path_security::PathAccessPolicy::desktop().allows_canonical(&gemini_dir, &oauth_creds),
        "本机桌面端同样必须硬禁 oauth_creds.json"
    );

    let (escape_outside_rel, escape_state_rel, escape_oauth_rel) = escape_targets;
    for escaped_rel in [escape_outside_rel, escape_state_rel, escape_oauth_rel] {
        let err = file(
            State(remote_state.clone()),
            remote_headers.clone(),
            Json(json!({"threadId": "thread-1", "path": escaped_rel})),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.status_code(),
            403,
            "远程软链接/目录联接越界必须 403: {escaped_rel}"
        );
    }
    // 本机桌面端保留外部常规软链接/目录联接读取，但仍硬禁 oauth_creds.json
    assert!(
        file_value(
            &desktop_state,
            desktop_auth.device.clone(),
            json!({"threadId": "thread-1", "path": escape_outside_rel}),
        )
        .await
        .is_ok()
    );
    assert_eq!(
        file_value(
            &desktop_state,
            desktop_auth.device.clone(),
            json!({"threadId": "thread-1", "path": escape_oauth_rel}),
        )
        .await
        .unwrap_err()
        .status_code(),
        403
    );
    for junction in created_junctions {
        let _ = std::fs::remove_dir(junction);
    }

    // 3. 验证远程 /api/images/{id} 与 /api/videos/{id} 仅放行受信任根与 desktop-input-files，硬拦 state_dir 与未注册外部目录
    let staged_dir = state_dir.path().join("desktop-input-files");
    std::fs::create_dir_all(&staged_dir).unwrap();
    let png_bytes = crate::tests::encode_solid_rgb_png(4, 4);
    let mp4_bytes: Vec<u8> = (0..512).map(|b| (b % 251) as u8).collect();
    let staged_img = staged_dir.join("ok.png");
    let workspace_img = repo.root.join("ws.png");
    let outside_img = outside_dir.join("leak.png");
    let state_root_img = state_dir.path().join("state-leak.png");
    for p in [&staged_img, &workspace_img, &outside_img, &state_root_img] {
        std::fs::write(p, &png_bytes).unwrap();
    }
    let staged_vid = staged_dir.join("ok.mp4");
    let outside_vid = outside_dir.join("leak.mp4");
    std::fs::write(&staged_vid, &mp4_bytes).unwrap();
    std::fs::write(&outside_vid, &mp4_bytes).unwrap();

    let server = spawn_workspace_http_server(&remote_state).await;
    let client = crate::tests::local_no_proxy_client();
    for (img_path, expected) in [
        (staged_img, 200u16),
        (workspace_img, 200),
        (outside_img, 403),
        (state_root_img, 403),
    ] {
        let id = controller.workspace.register_image_for_test(img_path);
        let resp = client
            .get(format!("{}/api/images/{id}", server.origin))
            .headers(remote_headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), expected);
    }
    for (vid_path, expected) in [(staged_vid, 200u16), (outside_vid, 403)] {
        let clean_vid = elves_core::strip_verbatim_prefix(&vid_path, false);
        let mut item =
            json!({"type": "userMessage", "content": [{"type": "localVideo", "path": clean_vid}]});
        crate::video::attach_item(controller, &mut item, None);
        let url_tail = item["remoteVideos"][0]["url"].as_str().unwrap();
        let resp = client
            .get(format!("{}{url_tail}", server.origin))
            .headers(remote_headers.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), expected);
    }
}

#[tokio::test]
async fn p0_remote_redacts_environment_paths_and_blocks_desktop_only_host_actions() {
    let (_fixture, _state_dir, _repo, remote_state, remote_headers) =
        writable_remote_workspace_fixture().await;
    let server = spawn_workspace_http_server(&remote_state).await;
    let client = crate::tests::local_no_proxy_client();
    let base = &server.origin;

    // 1. /api/settings/environments 对远程端将所有非空宿主机路径字段脱敏为 redacted:<16hex>
    let env_resp = client
        .post(format!("{base}/api/settings/environments"))
        .header("Origin", base)
        .headers(remote_headers.clone())
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(env_resp.status().as_u16(), 200);
    let env_json: Value = env_resp.json().await.unwrap();
    let environments = env_json["environments"]
        .as_array()
        .expect("远程 /api/settings/environments 必须返回 environments 数组");
    assert!(
        !environments.is_empty(),
        "远程 /api/settings/environments 不得返回空 environments 列表，防止脱敏断言恒真"
    );
    let mut redacted_fields_checked = 0usize;
    for env_item in environments {
        for key in ["home", "codexHome", "claudeHome", "claudeExecutable"] {
            if let Some(val) = env_item[key].as_str().filter(|s| !s.is_empty()) {
                redacted_fields_checked += 1;
                assert!(
                    val.starts_with("redacted:") && val.len() == "redacted:".len() + 16,
                    "远程环境字段 {key} 未脱敏: {val}"
                );
            }
        }
        if let Some(execs) = env_item["executables"].as_object() {
            for (k, v) in execs {
                if let Some(val) = v.as_str().filter(|s| !s.is_empty()) {
                    redacted_fields_checked += 1;
                    assert!(
                        val.starts_with("redacted:"),
                        "远程环境 executables.{k} 未脱敏: {val}"
                    );
                }
            }
        }
    }
    let instances = env_json["instances"]
        .as_array()
        .expect("远程 /api/settings/environments 必须返回 instances 数组");
    for inst in instances {
        if let Some(val) = inst["executable"].as_str().filter(|s| !s.is_empty()) {
            redacted_fields_checked += 1;
            assert!(
                val.starts_with("redacted:"),
                "远程实例 executable 未脱敏: {val}"
            );
        }
    }
    assert!(
        redacted_fields_checked > 0,
        "必须实际校验到至少 1 个非空宿主机路径脱敏字段，防止全空数组造成假绿"
    );

    // 2. /api/workspace/open-browser 与 /api/settings/instance 的 install/upgrade/login/logout 对远程可写端一律 403
    let open_browser_resp = client
        .post(format!("{base}/api/workspace/open-browser"))
        .header("Origin", base)
        .headers(remote_headers.clone())
        .json(&json!({"threadId": "thread-1", "path": "AGENTS.md"}))
        .send()
        .await
        .unwrap();
    assert_eq!(open_browser_resp.status().as_u16(), 403);

    for op in ["install", "upgrade", "login", "logout"] {
        let op_resp = client
            .post(format!("{base}/api/settings/instance"))
            .header("Origin", base)
            .headers(remote_headers.clone())
            .json(&json!({"instanceId": "codex:local", "operation": op}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            op_resp.status().as_u16(),
            403,
            "远程端 operation={op} 必须被 DesktopOnly 门禁 403 拒绝"
        );
    }
}

#[tokio::test]
async fn p0_stage2_hardens_git_staged_mention_search_wsl_aliases_and_secret_precision() {
    let (_fixture, state_dir, repo, remote_state, _remote_headers) =
        writable_remote_workspace_fixture().await;
    let controller = &repo.authorization.controller;
    let (desktop_state, desktop_auth) = attach_coexisting_desktop_device(controller).await;

    // 1. 禁区精细化：项目内共享 .claude/settings.json、.npmrc、.pypirc、.cargo/config.toml 放行；
    //    项目内 .claude/settings.local.json、oauth_creds.json 与用户主目录备份/凭据一律拦截。
    std::fs::create_dir_all(repo.root.join(".claude")).unwrap();
    std::fs::create_dir_all(repo.root.join(".cargo")).unwrap();
    for (rel, body) in [
        (".claude/settings.json", "{\"team\":true}\n"),
        (".claude/settings.local.json", "{\"token\":\"secret\"}\n"),
        (".npmrc", "shamefully-hoist=true\n"),
        (".pypirc", "[distutils]\n"),
        (".cargo/config.toml", "[build]\n"),
        ("oauth_creds.json", "{\"refresh_token\":\"secret\"}\n"),
    ] {
        std::fs::write(repo.root.join(rel), body).unwrap();
    }

    for allowed_rel in [
        ".claude/settings.json",
        ".npmrc",
        ".pypirc",
        ".cargo/config.toml",
    ] {
        let ok = file_value(
            &remote_state,
            repo.authorization.device.clone(),
            json!({"threadId": "thread-1", "path": allowed_rel}),
        )
        .await;
        assert!(ok.is_ok(), "项目内普通工程文件不应误杀: {allowed_rel}");
    }
    for denied_rel in [".claude/settings.local.json", "oauth_creds.json"] {
        let err = file_value(
            &remote_state,
            repo.authorization.device.clone(),
            json!({"threadId": "thread-1", "path": denied_rel}),
        )
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), 403, "远程端必须拦截: {denied_rel}");
    }

    // 2. Git staged 分区与变更列表同样受 PathAccessPolicy 拦截，且 live 缓存与 hot_change_statuses 严格按桌面/远程作用域隔离
    assert!(
        git_unchecked(
            &repo.root,
            &[
                "add",
                ".claude/settings.local.json",
                "oauth_creds.json",
                ".npmrc"
            ],
            4096,
        )
        .await
        .unwrap()
        .success
    );
    let remote_changes = changes_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "live": true}),
    )
    .await
    .unwrap();
    let listed_paths: Vec<&str> = remote_changes["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["path"].as_str())
        .collect();
    assert!(!listed_paths.contains(&".claude/settings.local.json"));
    assert!(!listed_paths.contains(&"oauth_creds.json"));
    assert!(listed_paths.contains(&".npmrc"));

    let remote_hot = controller
        .workspace
        .changes()
        .hot_change_statuses(&repo.root, false)
        .await
        .expect("hot_change_statuses 必须命中带 remote 作用域前缀的 live 列表缓存");
    assert!(remote_hot.contains_key(".npmrc"));
    assert!(!remote_hot.contains_key(".claude/settings.local.json"));
    assert!(
        controller
            .workspace
            .changes()
            .hot_change_statuses(&repo.root, true)
            .await
            .is_none(),
        "桌面端 hot_change_statuses 不得串读远程端列表缓存"
    );

    // 先由桌面端查看 .claude/settings.local.json 写入 desktop 作用域 live 缓存，远程端不得命中或绕过
    assert!(
        change_value(
            &desktop_state,
            desktop_auth.device.clone(),
            json!({"threadId": "thread-1", "section": "staged", "path": ".claude/settings.local.json", "live": true}),
        )
        .await
        .is_ok()
    );
    let remote_staged_err = change_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "section": "staged", "path": ".claude/settings.local.json", "live": true}),
    )
    .await
    .unwrap_err();
    assert!(
        matches!(remote_staged_err.status_code(), 403 | 409),
        "远程端不得经 staged 或桌面 live 缓存读取机密变更: {remote_staged_err:?}"
    );
    // 直接调用底层 Repository::detail 绕过 snapshot 列表同样必须 403
    let direct_staged_entry = ChangeEntry {
        path: ".claude/settings.local.json".into(),
        old_path: None,
        status: "A".into(),
        section: "staged".into(),
    };
    assert_eq!(
        repo.detail(&direct_staged_entry)
            .await
            .unwrap_err()
            .status_code(),
        403
    );

    // 3. mention_search（含工作区内链接别名目录）、paths_exist(includeDirectories: true) 与 resolve_strict_workspace_targets_batch 全闭环
    let alias_claude = repo.root.join("alias-claude");
    #[cfg(unix)]
    let alias_created =
        std::os::unix::fs::symlink(repo.root.join(".claude"), &alias_claude).is_ok();
    #[cfg(windows)]
    let alias_created = create_windows_junction(&alias_claude, &repo.root.join(".claude"));
    assert!(
        alias_created,
        "应能创建指向工作区内 .claude 的目录链接以验证子树策略校验"
    );

    let mention_res = mention_search_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "query": "oauth_creds"}),
    )
    .await
    .unwrap();
    assert!(
        mention_res["items"]
            .as_array()
            .is_some_and(|items| items.is_empty()),
        "mention_search 不得暴露 oauth_creds.json"
    );
    let alias_mention_res = mention_search_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "query": "settings.local.json"}),
    )
    .await
    .unwrap();
    assert!(
        alias_mention_res["items"]
            .as_array()
            .is_some_and(|items| items.is_empty()),
        "工作区内指向 .claude 的别名链接目录不得在 mention_search 中暴露 settings.local.json"
    );
    let exist_res = paths_exist_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({
            "threadId": "thread-1",
            "includeDirectories": true,
            "paths": [
                ".claude/settings.local.json",
                "alias-claude/settings.local.json",
                ".claude/settings.json",
                "oauth_creds.json"
            ]
        }),
    )
    .await
    .unwrap();
    assert_eq!(exist_res["results"][".claude/settings.local.json"], false);
    assert_eq!(
        exist_res["results"]["alias-claude/settings.local.json"],
        false
    );
    assert_eq!(exist_res["results"]["oauth_creds.json"], false);
    assert_eq!(exist_res["results"][".claude/settings.json"], true);
    let _ = std::fs::remove_dir(&alias_claude);

    let batch_resolved = resolve_strict_workspace_targets_batch(
        repo.root.clone(),
        vec![
            (".claude/settings.local.json".into(), Some(false)),
            ("oauth_creds.json".into(), Some(false)),
            (".claude/settings.json".into(), Some(false)),
        ],
        &repo.authorization,
    )
    .await
    .unwrap();
    let batch_rels: Vec<&str> = batch_resolved.iter().map(|(r, _)| r.as_str()).collect();
    assert_eq!(batch_rels, vec![".claude/settings.json"]);

    // 4. 冷启磁盘 wsl-environments-cache.json 回退 + 词法段折叠 + WSL UNC 别名禁区命中
    let persisted_wsl = json!([{
        "id": "wsl:Ubuntu",
        "label": "WSL · Ubuntu",
        "distribution": "Ubuntu",
        "user": "alice",
        "home": "/home/alice",
        "claudeExecutable": "/home/alice/.local/bin/claude",
        "executables": { "claude": "/home/alice/.local/bin/claude" },
        "configured": false,
        "error": null,
        "codexHome": "/home/alice/my-codex",
        "claudeHome": "/home/alice/my-claude",
        "probedUserMode": "default"
    }]);
    std::fs::write(
        state_dir.path().join("wsl-environments-cache.json"),
        serde_json::to_vec(&persisted_wsl).unwrap(),
    )
    .unwrap();
    let remote_policy = path_security::PathAccessPolicy::for_workspace_request(
        &remote_state,
        None,
        Some(&repo.root),
        &repo.authorization,
    )
    .await;
    assert!(
        remote_policy.denies_lexical_target(&repo.root, ".claude/./settings.local.json")
            && remote_policy
                .denies_lexical_target(&repo.root, ".claude//sub/../settings.local.json"),
        "词法段折叠必须拦截含 . / .. / // 的敏感相对路径变体"
    );
    if cfg!(windows) {
        for denied_path in [
            r"\\wsl$\Ubuntu\home\alice\my-claude\settings.json",
            r"\\wsl.localhost\UBUNTU\home\alice\my-codex\auth.json",
            r"\\wsl$\UBUNTU\home\alice\my-codex\.env.local",
            r"\\wsl$\UBUNTU\home\alice\my-codex\.\sub\..\.env.local",
            r"\\wsl.localhost\Ubuntu\home\alice\.claude.json.backup.1700000000",
            r"\\wsl.localhost\Ubuntu\home\alice\.npmrc",
            r"\\wsl.localhost\Ubuntu\home\alice\.config\antigravity\app_storage.json",
            r"\\wsl.localhost\Ubuntu\home\alice\.gemini\credentials.json",
        ] {
            assert!(
                remote_policy.denies_lexical_path(Path::new(denied_path)),
                "WSL 别名与补漏凭据必须命中远程机密禁区: {denied_path}"
            );
        }
    }
}

#[tokio::test]
async fn p0_stage3_hardens_skill_scan_isolation_linked_dir_listing_and_state_dir_overlap() {
    let (_fixture, state_dir, repo, remote_state, remote_headers) =
        writable_remote_workspace_fixture().await;
    let controller = &repo.authorization.controller;
    controller
        .engines
        .codex()
        .add_local_folder(&repo.root.to_string_lossy())
        .await
        .unwrap();

    // 1. P0-1 防护：业务仓库 `skills/*` 指向未授信外部目录的链接不得污染全局 `trusted_roots`
    let outside_wrap = tempfile::tempdir().unwrap();
    let outside_dir = std::fs::canonicalize(outside_wrap.path()).unwrap();
    let outside_secret = outside_dir.join("bank.txt");
    let outside_img = outside_dir.join("leak.png");
    std::fs::write(&outside_secret, "private-bank-data\n").unwrap();
    std::fs::write(&outside_img, crate::tests::encode_solid_rgb_png(4, 4)).unwrap();

    let repo_skills_dir = repo.root.join("skills");
    std::fs::create_dir_all(&repo_skills_dir).unwrap();
    let evil_skill = repo_skills_dir.join("evil-skill");
    #[cfg(unix)]
    let evil_skill_ok = std::os::unix::fs::symlink(&outside_dir, &evil_skill).is_ok();
    #[cfg(windows)]
    let evil_skill_ok = create_windows_junction(&evil_skill, &outside_dir);
    assert!(evil_skill_ok, "应能创建仓库内 skills/evil-skill 链接目录");

    let evil_file_err = file_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "path": "skills/evil-skill/bank.txt"}),
    )
    .await
    .unwrap_err();
    assert_eq!(
        evil_file_err.status_code(),
        403,
        "仓库内 skills/* 恶意链接绝不得将未授信目录注入 trusted_roots"
    );

    let server = spawn_workspace_http_server(&remote_state).await;
    let client = crate::tests::local_no_proxy_client();
    let img_id = controller.workspace.register_image_for_test(outside_img);
    let img_resp = client
        .get(format!("{}/api/images/{img_id}", server.origin))
        .headers(remote_headers.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(
        img_resp.status().as_u16(),
        403,
        "仓库内 skills/* 恶意链接不得污染全局 /api/images 物理根白名单"
    );
    let _ = std::fs::remove_dir(&evil_skill);

    // 2. P0-2 & P1-3：已注册第二项目下的 `.claude` 经主工作区链接 `ext-claude` 展开（不在 Phase A visited_dirs 中），
    //    真实触发 Phase B 扫描、parent_canon_cache 记忆化过滤与 project_directory 目录浏览物理路径复核。
    let second_wrap = tempfile::tempdir().unwrap();
    let second_proj = std::fs::canonicalize(second_wrap.path()).unwrap();
    let second_claude = second_proj.join(".claude");
    std::fs::create_dir_all(&second_claude).unwrap();
    std::fs::write(
        second_claude.join("settings.local.json"),
        "{\"apiKey\":\"secret\"}\n",
    )
    .unwrap();
    std::fs::write(second_claude.join("notes.md"), "# Public Notes\n").unwrap();
    controller
        .engines
        .codex()
        .add_local_folder(&second_proj.to_string_lossy())
        .await
        .unwrap();

    let ext_claude = repo.root.join("ext-claude");
    #[cfg(unix)]
    let ext_ok = std::os::unix::fs::symlink(&second_claude, &ext_claude).is_ok();
    #[cfg(windows)]
    let ext_ok = create_windows_junction(&ext_claude, &second_claude);
    assert!(ext_ok, "应能创建指向外部已注册项目 .claude 的目录链接");
    controller.workspace.path_index().mark_dirty(&repo.root);

    let dir_listing = files_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "path": "ext-claude"}),
    )
    .await
    .unwrap();
    let listed_names: Vec<&str> = dir_listing["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert!(
        !listed_names.contains(&"settings.local.json"),
        "远程目录列表浏览链接目录时必须隐藏受保护凭据文件: {listed_names:?}"
    );
    assert!(
        listed_names.contains(&"notes.md"),
        "远程目录列表浏览受信任链接目录时应保留普通文件: {listed_names:?}"
    );

    let dir_preview = file_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "path": "ext-claude"}),
    )
    .await
    .unwrap();
    let preview_names: Vec<&str> = dir_preview["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["name"].as_str())
        .collect();
    assert!(!preview_names.contains(&"settings.local.json"));
    assert!(preview_names.contains(&"notes.md"));

    let search_secret = files_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "query": "settings.local"}),
    )
    .await
    .unwrap();
    let secret_paths: Vec<&str> = search_secret["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["path"].as_str())
        .collect();
    assert!(
        !secret_paths.contains(&"ext-claude/settings.local.json"),
        "Phase B + parent_canon_cache 必须在文件搜索中拦截外部链接目录下的凭据文件: {secret_paths:?}"
    );

    let search_notes = files_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "query": "notes.md"}),
    )
    .await
    .unwrap();
    let notes_paths: Vec<&str> = search_notes["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item["path"].as_str())
        .collect();
    assert!(
        notes_paths.contains(&"ext-claude/notes.md"),
        "确认 Phase B 真实展开了 ext-claude 链接子树（非空过）: {notes_paths:?}"
    );

    let mention_secret = mention_search_value(
        &remote_state,
        repo.authorization.device.clone(),
        json!({"threadId": "thread-1", "query": "settings.local"}),
    )
    .await
    .unwrap();
    assert!(
        mention_secret["items"]
            .as_array()
            .is_some_and(|items| items.is_empty()),
        "mention_search 不得暴露链接目录内的 settings.local.json"
    );
    let _ = std::fs::remove_dir(&ext_claude);

    // 3. P1-1 自定义 state_dir 位于工作区下时，`root_overlaps_state_dir` 与热路径过滤均严防状态目录任意文件泄露
    let state_parent = std::fs::canonicalize(state_dir.path())
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let state_dir_name = std::fs::canonicalize(state_dir.path())
        .unwrap()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let remote_policy = path_security::PathAccessPolicy::for_workspace_request(
        &remote_state,
        None,
        Some(&state_parent),
        &repo.authorization,
    )
    .await;
    assert!(
        remote_policy.root_overlaps_state_dir(&state_parent),
        "包含自定义 state_dir 的父目录必须命中 root_overlaps_state_dir"
    );
    assert!(
        !remote_policy.root_overlaps_state_dir(&repo.root),
        "与 state_dir 无重叠的普通工作区不应触发 root_overlaps_state_dir"
    );
    let mut overlap_filter = WorkspaceIndexEntryFilter::new(&state_parent, &remote_policy);
    let custom_state_entry = index_service::IndexedPathEntry::new(
        format!("{state_dir_name}/custom-unlisted-secret.dat"),
        64,
        false,
        false,
        true,
        false,
    );
    assert!(
        !overlap_filter.is_allowed(&custom_state_entry),
        "自定义 state_dir 下的任意非标准名文件在 WorkspaceIndexEntryFilter 中也必须拦截"
    );
}

#[tokio::test]
async fn opt046_1c1_passive_workspace_reads_block_stopped_wsl_without_wake() {
    let (_dir, auth) = crate::tests::harness_fixture().await;
    let distro = "opt046-1c1-ws-stopped";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let wsl_cwd = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home\elves-test\repo"));

    // 1. 直接核验 check_workspace_wsl_paths 与 resolve_workspace_root_with_policy 对 Stopped WSL 的零唤醒拦截与主动放行。
    let before = crate::wsl_gateway::metrics_snapshot();
    assert!(
        check_workspace_wsl_paths(&wsl_cwd, Some("README.md"), workspace_wake_policy(true),)
            .await
            .is_err(),
        "被动恢复（RequireRunning）遇到 Stopped WSL 必须拦截"
    );
    let root_err =
        resolve_workspace_root_with_policy(wsl_cwd.clone(), &auth, workspace_wake_policy(true))
            .await
            .expect_err("resolve_workspace_root_with_policy(RequireRunning) 必须拦截 Stopped WSL");
    assert_eq!(root_err.status_code(), 503);

    // 2. 验证 WorkspaceIndexService 同步键与目录时间戳检查对 Stopped WSL 绝不穿透 9P。
    let index_svc = WorkspaceIndexService::default();
    assert!(index_svc.peek_fresh(&wsl_cwd, None).is_none());

    let after_passive = crate::wsl_gateway::metrics_snapshot();
    assert!(
        after_passive.blocked_stopped_count >= before.blocked_stopped_count + 3,
        "被动工作区路径检查必须命中 wsl_gateway RequireRunning 计数"
    );

    // 3. 验证 take_passive_flag 解析布尔值并剥离键，且主动策略 AllowWake(UserExplicitWorkspaceRead) 记唤醒计数。
    let mut payload = json!({"threadId": "t-1", "passive": true});
    assert_eq!(take_passive_flag(&mut payload).unwrap(), Some(true));
    assert!(payload.get("passive").is_none());
    let mut invalid = json!({"passive": "yes"});
    assert_eq!(
        take_passive_flag(&mut invalid).unwrap_err().status_code(),
        400
    );

    check_workspace_wsl_paths(&wsl_cwd, None, workspace_wake_policy(false))
        .await
        .expect("用户主动读取（AllowWake）应放行");
    let after_explicit = crate::wsl_gateway::metrics_snapshot();
    assert!(
        after_explicit.wake_count > after_passive.wake_count,
        "用户主动读取 Stopped WSL 必须记入 wsl_gateway.wake 审计计数"
    );
}

#[tokio::test]
async fn opt046_review_paths_exist_and_remote_policy_never_wake_stopped_wsl() {
    let distro = "opt046-stopped-external-unc";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);

    // 1. Windows 本机工作区 + Stopped WSL 外部 UNC 路径：prepare_harness_roots_lazy 与 evaluate_paths_exist_batch 零 9P 唤醒。
    let local_ws = tempfile::tempdir().unwrap();
    let unc_root = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home\elves-test\.claude"));
    let unc_file = format!(r"\\wsl.localhost\{distro}\home\elves-test\.claude\CLAUDE.md");
    let prepared = prepare_harness_roots_lazy(vec![unc_root.clone()]);
    assert_eq!(prepared.len(), 1);
    assert!(
        prepared[0].1.is_none(),
        "Stopped WSL 引擎根不得经 9P canonicalize"
    );

    let (classified, _) = classify_paths_exist_targets(
        local_ws.path(),
        local_ws.path(),
        vec![unc_file.clone()],
        PathBase::WorkspaceRoot,
    );
    let cancelled = AtomicBool::new(false);
    let (res_map, _) = evaluate_paths_exist_batch_with_options(
        local_ws.path(),
        vec![unc_root],
        classified,
        true,
        false,
        None,
        &cancelled,
        Instant::now() + Duration::from_secs(5),
    )
    .unwrap();
    assert_eq!(res_map.get(&unc_file), Some(&json!(false)));

    // 2. harness_file_roots_with_policy(RequireRunning) 对 Stopped WSL 零唤醒直接返空。
    let ctx = json!({"backend": "claude", "wslDistribution": distro, "instanceId": format!("claude:wsl:{distro}")});
    let roots = crate::preferences::harness_file_roots_with_policy(
        &ctx,
        crate::wsl_gateway::WakePolicy::RequireRunning,
    )
    .await
    .unwrap();
    assert!(roots.is_empty());

    // 3. 远程 PathAccessPolicy 构建遇 Stopped WSL 根绝不经 9P canonicalize 唤醒。
    let state_dir = tempfile::tempdir().unwrap();
    let controller =
        Arc::new(crate::HarnessController::new(state_dir.path().to_path_buf()).unwrap());
    let _remote_policy = PathAccessPolicy::build_remote_from_controller(
        &controller,
        Some(&ctx),
        Some(PathBuf::from(format!(
            r"\\wsl.localhost\{distro}\home\elves-test\repo"
        ))),
    )
    .await;

    crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 4);
}

#[tokio::test]
async fn opt046_must3_live_without_if_revision_wakes_and_with_if_revision_stays_passive() {
    use super::super::HarnessController;
    let distro = "opt046-must3-live-changes";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let wsl_cwd = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home\elves-test\repo"));
    let state_dir = fixture_dir();
    let controller = HarnessController::with_test_backend(
        Arc::new(WorkspaceTestBridge { cwd: wsl_cwd }),
        state_dir.path().to_owned(),
    )
    .unwrap();
    let (web, auth) = attach_coexisting_desktop_device(&controller).await;
    let dev = auth.device;

    // 1) 前端 buildLiveBody 首次主动点击“变更”/“查看 Diff”（live=true、无 ifRevision、无 fresh、无 passive）：
    //    必须走 AllowWake 递增 wake_count，绝不得误判 passive 返回 wslStopped 离线空列表！
    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    let first_changes = changes_value(
        &web,
        dev.clone(),
        json!({"threadId": "thread-1", "live": true, "allRepositories": true}),
    )
    .await;
    assert!(
        !matches!(&first_changes, Ok(v) if v["wslStopped"] == true),
        "首次主动点击变更列表（live=true 无 ifRevision）不得被误判为 passive 离线跳过：{first_changes:?}"
    );
    let w1 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b1 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(w1 > w0, "changes_value 首次主动打开必须走 AllowWake");
    assert_eq!(b1, b0);

    let first_diff = change_value(
        &web,
        dev.clone(),
        json!({"threadId": "thread-1", "path": "README.md", "section": "unstaged", "live": true}),
    )
    .await;
    assert!(
        !matches!(&first_diff, Ok(v) if v["wslStopped"] == true),
        "首次主动点击文件 Diff（live=true 无 ifRevision）不得被误判为 passive 离线跳过：{first_diff:?}"
    );
    let w2 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b2 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(w2 > w1, "change_value 首次主动打开必须走 AllowWake");
    assert_eq!(b2, b1);

    // 2) 带 ifRevision 且 !fresh 的静默 live 复核：必须走 RequireRunning 零唤醒并返 wslStopped=true。
    let rev = "a".repeat(64);
    let passive_changes = changes_value(
        &web,
        dev.clone(),
        json!({"threadId": "thread-1", "live": true, "allRepositories": true, "ifRevision": rev}),
    )
    .await
    .unwrap();
    assert_eq!(passive_changes["wslStopped"], true);
    let passive_diff = change_value(
        &web,
        dev.clone(),
        json!({"threadId": "thread-1", "path": "README.md", "section": "unstaged", "live": true, "ifRevision": rev}),
    )
    .await
    .unwrap();
    assert_eq!(passive_diff["wslStopped"], true);
    let w3 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b3 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert_eq!(w3, w2, "带 ifRevision 的静默复核不得唤醒 WSL");
    assert!(b3 >= b2 + 2);

    // 3) preview::read_value 带 ifRevision 但显式 fresh=true：必须强制 passive=false 走 AllowWake。
    let fresh_preview = preview::read_value(
        &web,
        dev,
        json!({"threadId": "thread-1", "path": "README.md", "ifRevision": rev, "fresh": true}),
    )
    .await;
    assert!(
        !matches!(&fresh_preview, Ok(v) if v["wslStopped"] == true),
        "preview fresh=true 必须强制走 AllowWake 而非返离线降级：{fresh_preview:?}"
    );
    let w4 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b4 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(w4 > w3, "preview fresh=true 必须递增 wake_count");
    assert_eq!(b4, b3);
}
