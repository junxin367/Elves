//! UI-027 多模块边界与跨场景回归单元测试（子项 4 / 10 / 12 / 13 / 14 / 15）。

use super::helpers::{desktop_authorization, harness_fixture};
use crate::http_api::{unescape_markdown_destination, validate_goal_composer_payload};
use crate::*;

#[tokio::test]
async fn ui027_04_registered_local_project_roots_merges_sessions_and_excludes_removed() {
    let (_dir, auth) = harness_fixture().await;
    let root_wrap = tempfile::tempdir().unwrap();
    let kept_local = root_wrap.path().join("kept-local");
    let removed_local = root_wrap.path().join("removed-local");
    let claude_root = root_wrap.path().join("claude-proj");
    let agy_root = root_wrap.path().join("agy-proj");
    for p in [&kept_local, &removed_local, &claude_root, &agy_root] {
        std::fs::create_dir_all(p).unwrap();
    }
    let codex = auth.controller.engines.codex();
    let removed_project = codex
        .add_local_folder(&removed_local.to_string_lossy())
        .await
        .unwrap();
    codex
        .add_local_folder(&kept_local.to_string_lossy())
        .await
        .unwrap();
    let desktop_auth = desktop_authorization(auth.clone()).await;
    codex
        .remove_project(&json!({"projectId": removed_project["id"]}), &desktop_auth)
        .await
        .unwrap();

    // 确认共享 helper 在 Windows 上将 WSL linux_cwd 映射至 UNC、本机保留 cwd，并过滤已删除/本地会话的 WSL 发行版。
    let host_local = preferences::conversation_host_root(
        true,
        "",
        "/home/u/ignored",
        &claude_root.to_string_lossy(),
    );
    assert_eq!(host_local, Some(claude_root.clone()));
    if cfg!(windows) {
        let host_wsl = preferences::conversation_host_root(false, "Ubuntu", "/home/u/demo", "");
        assert_eq!(
            host_wsl,
            Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u\demo"))
        );
    }
    assert_eq!(
        preferences::wsl_distribution_for_conversation(false, false, "Ubuntu"),
        Some("Ubuntu".to_owned())
    );
    assert_eq!(
        preferences::wsl_distribution_for_conversation(true, false, "Ubuntu"),
        None
    );
    assert_eq!(
        preferences::wsl_distribution_for_conversation(false, true, "Ubuntu"),
        None
    );

    let roots = codex
        .registered_local_project_roots_with_sessions([
            claude_root.clone(),
            agy_root.clone(),
            removed_local.clone(),
        ])
        .await;
    let norm = |p: &std::path::Path| elves_core::normalize_path_key(&p.to_string_lossy());
    let keys: std::collections::HashSet<String> = roots.iter().map(|p| norm(p)).collect();
    assert!(keys.contains(&norm(&kept_local)), "应保留未移除本地项目");
    assert!(
        keys.contains(&norm(&claude_root)),
        "应纳入 Claude 会话根目录"
    );
    assert!(
        keys.contains(&norm(&agy_root)),
        "应纳入 Antigravity 会话根目录"
    );
    assert!(
        !keys.contains(&norm(&removed_local)),
        "必须排除 removed_projects 中的项目根目录"
    );
}

#[tokio::test]
async fn ui027_10_claude_goal_actions_reject_images_and_files_before_staging() {
    // backend_dispatch 在落盘暂存前返回 HTTP 400，staged-files/ 下零残留
    let (dir, auth) = harness_fixture().await;
    let desktop_auth = desktop_authorization(auth).await;
    let project_dir = dir.path().join("claude-goal-proj");
    std::fs::create_dir_all(&project_dir).unwrap();
    let created = desktop_auth
        .controller
        .engines
        .codex()
        .add_local_folder(&project_dir.to_string_lossy())
        .await
        .unwrap();
    let staged_dir = dir.path().join("staged-files");
    for (action, payload) in [
        (
            "create",
            json!({
                "backend": "claude",
                "projectId": created["id"],
                "goalMode": true,
                "prompt": "不要落盘",
                "files": [{"name": "secret.txt", "data": "aGVsbG8="}]
            }),
        ),
        (
            "create",
            json!({
                "backend": "claude",
                "projectId": created["id"],
                "goalMode": true,
                "prompt": "不要落盘图片",
                "images": [{"name": "a.png", "dataUrl": "data:image/png;base64,iVBORw0KGgo="}]
            }),
        ),
        (
            "setGoal",
            json!({
                "threadId": "claude-local-test-1",
                "prompt": "不要落盘",
                "files": [{"name": "secret.txt", "data": "aGVsbG8="}]
            }),
        ),
    ] {
        let err = desktop_auth
            .controller
            .call_authorized(action, payload, &desktop_auth)
            .await
            .unwrap_err();
        let api_err = err.downcast_ref::<ApiError>().expect("应返回 ApiError");
        assert_eq!(api_err.status_code(), 400, "action={action}");
    }
    let staged_count = std::fs::read_dir(&staged_dir)
        .map(|it| it.count())
        .unwrap_or(0);
    assert_eq!(staged_count, 0, "拦截前不得在 staged-files 落盘任何文件");
}

#[test]
fn ui027_12_media_and_video_support_wsl_and_file_uri_and_block_external_smb() {
    assert_eq!(
        unescape_markdown_destination(r"\\wsl.localhost\Ubuntu\home\u\a.png"),
        r"\\wsl.localhost\Ubuntu\home\u\a.png"
    );
    #[cfg(windows)]
    {
        assert_eq!(
            resolve_eligible_media_path("file:///C:/foo/a.png", None),
            Some(PathBuf::from(r"C:\foo\a.png"))
        );
        assert_eq!(
            resolve_eligible_media_path("/mnt/c/foo/a.png", None),
            Some(PathBuf::from("c:/foo/a.png"))
        );
        assert_eq!(
            resolve_eligible_media_path(r"\\wsl.localhost\Ubuntu\home\u\a.png", None),
            Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u\a.png"))
        );
        assert_eq!(
            resolve_eligible_media_path(r"\\wsl$\Ubuntu\home\u\a.png", None),
            Some(PathBuf::from(r"\\wsl$\Ubuntu\home\u\a.png"))
        );
        assert_eq!(
            resolve_eligible_media_path("/home/u/a.png", Some("Ubuntu")),
            Some(PathBuf::from(r"\\wsl.localhost\Ubuntu\home\u\a.png"))
        );
        assert_eq!(resolve_eligible_media_path("/home/u/a.png", None), None);
        assert_eq!(
            resolve_eligible_media_path(r"\\10.0.0.1\share\x.png", Some("Ubuntu")),
            None
        );
        assert_eq!(
            resolve_eligible_media_path("file://10.0.0.1/share/x.png", Some("Ubuntu")),
            None
        );
        assert!(canonical_media_path_is_allowed(std::path::Path::new(
            r"\\wsl.localhost\Ubuntu\home\u\a.png"
        )));
        assert!(!canonical_media_path_is_allowed(std::path::Path::new(
            r"\\10.0.0.1\share\x.png"
        )));

        let dir = tempfile::tempdir().unwrap();
        let controller = HarnessController::new(dir.path().to_owned()).unwrap();
        let mut video_item = json!({
            "type": "userMessage",
            "content": [{"type": "localVideo", "path": "/home/u/demo.mp4"}]
        });
        video::attach_item(&controller, &mut video_item, Some("Ubuntu"));
        let videos = video_item["remoteVideos"]
            .as_array()
            .expect("带 WSL 发行版的 /home/... 视频应被登记");
        assert_eq!(videos.len(), 1);
    }
}

#[test]
fn ui027_14_input_files_append_paths_falls_back_to_objective() {
    let mut payload = json!({"objective": "整理回归测试"});
    input_files::append_paths(&mut payload, vec!["C:/tmp/a.txt".into()]);
    assert_eq!(payload["inputPrompt"], "整理回归测试");
    assert!(
        payload["prompt"]
            .as_str()
            .unwrap()
            .starts_with("整理回归测试")
    );
    assert!(payload["prompt"].as_str().unwrap().contains("C:/tmp/a.txt"));
}

#[tokio::test]
async fn ui027_15_goal_submission_allows_composer_draft_and_rewrites_cross_project_mentions() {
    let payload_with_draft = json!({
        "threadId": "thread-1",
        "goalMode": true,
        "objective": "查看 @src/lib.rs",
        "composerDraft": {
            "text": "查看 @src/lib.rs",
            "skills": [],
            "fileMentions": [{
                "path": "src/lib.rs",
                "name": "lib.rs",
                "isDir": false,
                "_offset": 3,
                "promptRange": [3, 14],
                "projectId": "proj-a"
            }]
        }
    });
    validate_goal_composer_payload("setGoal", &payload_with_draft)
        .expect("setGoal 必须允许携带 objective 与 composerDraft");

    let (_dir, auth) = harness_fixture().await;
    let desktop_auth = desktop_authorization(auth).await;
    // 使用仓库外部独立临时目录，避免 git rev-parse --show-toplevel 命中外层仓库根。
    let proj_wrap = tempfile::tempdir().unwrap();
    let proj_a = proj_wrap.path().join("proj-a");
    let proj_b = proj_wrap.path().join("proj-b");
    std::fs::create_dir_all(proj_a.join("src")).unwrap();
    std::fs::create_dir_all(&proj_b).unwrap();
    let target_file = proj_a.join("src").join("lib.rs");
    std::fs::write(&target_file, "pub fn hi() {}\n").unwrap();
    let meta_a = desktop_auth
        .controller
        .engines
        .codex()
        .add_local_folder(&proj_a.to_string_lossy())
        .await
        .unwrap();
    let meta_b = desktop_auth
        .controller
        .engines
        .codex()
        .add_local_folder(&proj_b.to_string_lossy())
        .await
        .unwrap();
    let proj_a_id = meta_a["id"].as_str().unwrap();
    let proj_b_id = meta_b["id"].as_str().unwrap();

    // 1) 无跨项目 projectId 的目标提交不触发额外跨项目重写
    let plain_goal = json!({
        "projectId": proj_b_id,
        "goalMode": true,
        "prompt": "查看 @src/lib.rs",
        "composerDraft": {
            "text": "查看 @src/lib.rs",
            "skills": [],
            "fileMentions": [{
                "path": "src/lib.rs",
                "name": "lib.rs",
                "isDir": false,
                "_offset": 3
            }]
        }
    });
    let plain_cross = desktop_auth
        .controller
        .resolve_cross_project_paths(&plain_goal, &[], &desktop_auth)
        .await
        .unwrap();
    assert!(!plain_cross.has_display_paths());

    // 2) 含跨项目 projectId 的目标提交（create goalMode:true 与 setGoal）将 @src/lib.rs 展开为 proj-a 物理路径
    let cross_goal = json!({
        "projectId": proj_b_id,
        "goalMode": true,
        "prompt": "查看 @src/lib.rs",
        "composerDraft": {
            "text": "查看 @src/lib.rs",
            "skills": [],
            "fileMentions": [{
                "path": "src/lib.rs",
                "name": "lib.rs",
                "isDir": false,
                "_offset": 3,
                "promptRange": [3, 14],
                "projectId": proj_a_id
            }]
        }
    });
    let cross = desktop_auth
        .controller
        .resolve_cross_project_paths(&cross_goal, &[], &desktop_auth)
        .await
        .unwrap();
    assert!(cross.has_display_paths(), "目标模式须解析跨项目 @file 路径");
    let rewritten = crate::controller_dispatch::rewrite_cross_project_mentions_in_prompt(
        "查看 @src/lib.rs",
        &cross_goal,
        &cross,
        &mut [],
    )
    .unwrap();
    let expected_suffix = "proj-a/src/lib.rs";
    assert!(
        rewritten.replace('\\', "/").contains(expected_suffix),
        "重写后应包含项目 A 真实物理路径，实际：{rewritten}"
    );
}
