use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use serde_json::json;

use super::http::{
    ExtensionError, ExtensionErrorMeta, api_error_code, check_instance_revision_conflict,
    extension_error_response, failed_instance_item, offline_skip_item,
    parse_expected_instance_revisions, require_registry_revision,
};
use super::transport::{
    ExtensionTarget, PermissionsSaveError, WslWriteError, assemble_ordered_snapshots, backend_rank,
    backend_short_name, build_wsl_batch_targets, claude_config_dir_override,
    map_permissions_save_error, normalize_wsl_error_status, normalized_path_key,
    parse_wsl_write_response, partition_local_and_wsl_targets, strip_windows_prefix,
};
use super::{
    ExtensionStoreCoordinator, InstanceSnapshotId, dedup_toggle_batch_targets,
    find_import_source_snapshot,
};
use crate::{ApiError, preferences};

#[derive(Clone)]
struct FakeSnap {
    id: String,
    rev: String,
}

#[derive(Clone)]
struct FakeLive {
    rev: String,
    snaps: Vec<FakeSnap>,
}

#[test]
fn api_error_code_and_extension_error_response_map_conflict_and_outcome_unknown() {
    let conflict = ApiError::new(409, "外部冲突");
    assert_eq!(api_error_code(&conflict), Some("revisionConflict"));
    let unknown = ApiError::new(503, "结果未知").with_outcome_unknown(true);
    assert_eq!(api_error_code(&unknown), Some("outcomeUnknown"));
    let plain = ApiError::new(400, "参数错误");
    assert_eq!(api_error_code(&plain), None);

    let resp = extension_error_response(
        conflict,
        Some("revisionConflict"),
        Some("codex:local".to_owned()),
    );
    assert_eq!(resp.status(), StatusCode::CONFLICT);
    assert_eq!(
        resp.headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
}

#[test]
fn revision_and_sync_report_helpers_validate_and_format() {
    let payload = json!({
        "expectedRegistryRevision": "  rev-42 ",
        "expectedInstanceRevisions": {
            "codex:local": "r1",
            "claude:local": "r2",
            "ignored": 123
        }
    });
    assert_eq!(
        require_registry_revision(&payload, "missing").unwrap(),
        "rev-42"
    );
    assert_eq!(
        require_registry_revision(&json!({}), "missing")
            .unwrap_err()
            .status_code(),
        400
    );

    let revs = parse_expected_instance_revisions(&payload);
    assert_eq!(revs.len(), 2);
    assert_eq!(revs.get("codex:local").map(String::as_str), Some("r1"));

    #[derive(Debug)]
    struct FakeErr(String, String);
    impl ExtensionErrorMeta for FakeErr {
        fn is_cache_invalidating(&self) -> bool {
            true
        }
        fn revision_conflict_err(instance_id: String, message: String) -> Self {
            Self(instance_id, message)
        }
    }

    assert!(
        check_instance_revision_conflict::<FakeErr>(
            "codex:local",
            "Codex",
            "r1",
            &revs,
            "配置文件",
            "保存"
        )
        .is_ok()
    );
    let FakeErr(cid, msg) = check_instance_revision_conflict::<FakeErr>(
        "codex:local",
        "Codex",
        "r9",
        &revs,
        "配置文件",
        "保存",
    )
    .unwrap_err();
    assert_eq!(cid, "codex:local");
    assert!(msg.contains("Codex 配置文件已在外部变化"));

    let skip = offline_skip_item("claude:wsl:u", "Claude · Ubuntu", None);
    assert_eq!(skip["reason"], "实例当前离线");
    let fail = failed_instance_item("codex:local".into(), "Codex".into(), "权限不足".into());
    assert_eq!(fail["message"], "权限不足");

    let dedup = dedup_toggle_batch_targets(
        &json!({
            "targets": [
                {"instanceId": "codex:local", "expectedInstanceRevision": "r1"},
                {"instanceId": "codex:local", "expectedInstanceRevision": "r2"},
                {"instanceId": "claude:local", "expectedInstanceRevision": "r3"}
            ]
        }),
        "missing rev",
    )
    .unwrap();
    assert_eq!(dedup.len(), 2);
}

#[test]
fn coordinator_patch_snapshot_vec_updates_in_place_and_invalidates_on_miss() {
    let coord: ExtensionStoreCoordinator<FakeLive, String> =
        ExtensionStoreCoordinator::new(Duration::from_secs(30));
    let dir = Path::new("/tmp/ext-test");
    let started = coord.current_seq();
    let live = Arc::new(FakeLive {
        rev: "reg-1".into(),
        snaps: vec![
            FakeSnap {
                id: "a".into(),
                rev: "r1".into(),
            },
            FakeSnap {
                id: "b".into(),
                rev: "r1".into(),
            },
        ],
    });
    coord.store_loaded(dir, None, started, &live);

    let (patched, seq) = coord
        .patch_snapshot_vec(
            dir,
            None,
            "reg-1",
            vec![FakeSnap {
                id: "b".into(),
                rev: "r2".into(),
            }],
            |s| s.id.as_str(),
            |l| l.rev.as_str(),
            |l| &mut l.snaps,
        )
        .expect("should patch cached snapshot in place");
    assert!(seq > started);
    assert_eq!(patched.snaps[0].rev, "r1");
    assert_eq!(patched.snaps[1].rev, "r2");

    // 缺失目标或空更新应失效缓存并返回 None
    assert!(
        coord
            .patch_snapshot_vec(
                dir,
                None,
                "reg-1",
                vec![FakeSnap {
                    id: "unknown".into(),
                    rev: "r3".into(),
                }],
                |s| s.id.as_str(),
                |l| l.rev.as_str(),
                |l| &mut l.snaps,
            )
            .is_none()
    );
}

#[test]
fn path_normalization_and_claude_override_handle_windows_prefixes_and_roots() {
    assert_eq!(strip_windows_prefix(r"\\?\C:\Users\Demo"), r"C:\Users\Demo");
    assert_eq!(strip_windows_prefix(r"\??\UNC\srv\share"), r"\\srv\share");
    assert_eq!(
        normalized_path_key(r"\\?\C:\"),
        if cfg!(windows) { "c:/" } else { "C:/" }
    );
    assert_eq!(
        normalized_path_key(r"\\?\C:\Users\Demo\.claude\"),
        normalized_path_key(r"C:/Users/Demo/.claude")
    );

    let mut env = preferences::Environment {
        id: "local".into(),
        label: "Local".into(),
        distribution: String::new(),
        user: String::new(),
        home: r"C:\Users\Demo".into(),
        claude_executable: String::new(),
        executables: Default::default(),
        configured: true,
        error: None,
        codex_home: String::new(),
        claude_home: r"\\?\C:\Users\Demo\.claude\".into(),
    };
    assert_eq!(claude_config_dir_override(&env), None);

    env.claude_home = r"C:\Custom\Claude".into();
    assert_eq!(
        claude_config_dir_override(&env).as_deref(),
        Some(r"C:\Custom\Claude")
    );
}

pub(crate) fn local_target<E>(backend: &str, name: &str, extra: E) -> ExtensionTarget<E> {
    ExtensionTarget {
        id: format!("{backend}:local"),
        name: name.into(),
        backend: backend.into(),
        label: name.into(),
        environment_id: "local".into(),
        distribution: String::new(),
        user: String::new(),
        is_wsl: false,
        hidden_in_sidebar: false,
        extra,
    }
}

pub(crate) async fn desktop_test_auth(
    state_dir: std::path::PathBuf,
    id: &str,
    name: &str,
    token_hash: &str,
    scope: &str,
) -> crate::HarnessAuthorization {
    let controller = crate::HarnessController::new(state_dir).unwrap();
    controller.auth.set_desktop_running_for_test(true);
    let device = crate::Device {
        id: id.into(),
        name: name.into(),
        token_hash: token_hash.into(),
        created_at_ms: 1,
        expires_at_ms: u64::MAX,
        last_seen_at_ms: 1,
        key_id: crate::desktop::DEVICE_KEY_ID.into(),
        public_origin: None,
        client_id_hash: String::new(),
    };
    controller
        .auth
        .set_desktop_device_for_test(Some(device.clone()))
        .await;
    controller.authorization(device, Some(scope))
}

pub(crate) fn wsl_target<E>(
    backend: &str,
    name: &str,
    distro: &str,
    user: &str,
    extra: E,
) -> ExtensionTarget<E> {
    ExtensionTarget {
        id: format!("{backend}:wsl:{distro}"),
        name: name.into(),
        backend: backend.into(),
        label: format!("{name} · {distro}"),
        environment_id: format!("wsl:{distro}"),
        distribution: distro.into(),
        user: user.into(),
        is_wsl: true,
        hidden_in_sidebar: false,
        extra,
    }
}

pub(crate) fn local_and_ubuntu_envs(local_home: &str) -> Vec<preferences::Environment> {
    let mut local_exes = std::collections::BTreeMap::new();
    local_exes.insert("codex".into(), format!("{local_home}/bin/codex"));
    local_exes.insert("claude".into(), format!("{local_home}/bin/claude"));
    local_exes.insert("antigravity".into(), format!("{local_home}/bin/agy"));

    let mut wsl_exes = std::collections::BTreeMap::new();
    wsl_exes.insert("codex".into(), "/usr/bin/codex".into());
    wsl_exes.insert("claude".into(), "/usr/bin/claude".into());
    wsl_exes.insert("antigravity".into(), "/usr/bin/agy".into());

    vec![
        preferences::Environment {
            id: "wsl:Ubuntu".into(),
            label: "WSL · Ubuntu".into(),
            distribution: "Ubuntu".into(),
            user: "junes".into(),
            home: "/home/junes".into(),
            claude_executable: "/usr/bin/claude".into(),
            executables: wsl_exes,
            configured: true,
            error: None,
            codex_home: "/home/junes/.codex".into(),
            claude_home: "/home/junes/.claude".into(),
        },
        preferences::Environment {
            id: "local".into(),
            label: "本机".into(),
            distribution: String::new(),
            user: String::new(),
            home: local_home.into(),
            claude_executable: format!("{local_home}/bin/claude"),
            executables: local_exes,
            configured: false,
            error: None,
            codex_home: format!("{local_home}/.codex"),
            claude_home: format!("{local_home}/.claude"),
        },
    ]
}

#[test]
fn transport_partition_assemble_and_error_mapping() {
    assert_eq!(backend_rank("codex"), 0);
    assert_eq!(backend_rank("claude"), 1);
    assert_eq!(backend_rank("antigravity"), 2);
    assert_eq!(backend_short_name("antigravity"), "Antigravity");

    let targets: Vec<ExtensionTarget<Option<String>>> = vec![
        local_target("codex", "Codex", None),
        wsl_target(
            "claude",
            "Claude",
            "Ubuntu",
            "alice",
            Some("/home/alice/.claude-alt".into()),
        ),
    ];
    let (local_jobs, wsl_groups) = partition_local_and_wsl_targets(&targets);
    if cfg!(windows) {
        assert_eq!(local_jobs.len(), 1);
        assert_eq!(wsl_groups.len(), 1);
        let group = wsl_groups.values().next().unwrap();
        let batch = build_wsl_batch_targets(group, |t| {
            (t.id.as_str(), t.backend.as_str(), t.extra.as_deref())
        });
        assert_eq!(batch[0]["claudeConfigDir"], "/home/alice/.claude-alt");
    } else {
        assert_eq!(local_jobs.len(), 2);
        assert!(wsl_groups.is_empty());
    }

    let ordered =
        assemble_ordered_snapshots(&targets, vec![(0, "local-ok".to_owned())], vec![], |t| {
            format!("fallback:{}", t.id)
        });
    assert_eq!(ordered, vec!["local-ok", "fallback:claude:wsl:Ubuntu"]);

    assert_eq!(normalize_wsl_error_status(409), 409);
    assert_eq!(normalize_wsl_error_status(418), 503);

    match parse_wsl_write_response(
        json!({"ok": false, "code": 409, "message": "外部修改"}),
        "claude:wsl:u",
        "fallback",
    ) {
        Err(WslWriteError::RevisionConflict {
            instance_id,
            message,
        }) => {
            assert_eq!(instance_id, "claude:wsl:u");
            assert_eq!(message, "外部修改");
        }
        other => panic!("expected RevisionConflict, got {other:?}"),
    }

    let save_err = map_permissions_save_error(
        anyhow::Error::new(ApiError::new(409, "conflict")),
        "codex:local",
        "Codex 配置文件",
    );
    assert!(matches!(
        save_err,
        PermissionsSaveError::Conflict { instance_id, .. } if instance_id == "codex:local"
    ));

    // 确认无 BTreeMap 漏用警告
    let _unused: BTreeMap<String, String> = BTreeMap::new();
}

#[test]
fn extension_error_and_wsl_write_error_mapping_preserve_codes_and_messages() {
    let conflict = ExtensionError::revision_conflict(Some("codex:local".into()), "外部变化");
    assert_eq!(conflict.status_code(), 409);
    assert_eq!(conflict.error_code, Some("revisionConflict"));
    assert_eq!(
        conflict.conflict_instance_id.as_deref(),
        Some("codex:local")
    );
    assert!(conflict.is_cache_invalidating());
    let conflict_resp = conflict.clone().into_response();
    assert_eq!(conflict_resp.status(), StatusCode::CONFLICT);

    let unknown = ExtensionError::outcome_unknown("状态未知");
    assert_eq!(unknown.status_code(), 503);
    assert!(unknown.outcome_unknown);
    assert_eq!(unknown.error_code, Some("outcomeUnknown"));
    assert!(unknown.is_cache_invalidating());

    let from_api = ExtensionError::from(ApiError::new(409, "版本冲突"));
    assert_eq!(from_api.error_code, Some("revisionConflict"));
    assert_eq!(from_api.conflict_instance_id, None);

    let invalid = WslWriteError::InvalidEnv.into_extension_error("Ubuntu", None);
    assert_eq!(invalid.status_code(), 400);
    assert_eq!(invalid.message, "WSL 实例环境信息无效");

    let mcp_spawn =
        WslWriteError::SpawnFailed.into_extension_error("Ubuntu", Some("MCP 配置写入程序"));
    assert_eq!(mcp_spawn.status_code(), 503);
    assert_eq!(
        mcp_spawn.message,
        "无法启动 WSL 发行版 Ubuntu 的 MCP 配置写入程序"
    );

    let skill_spawn = WslWriteError::SpawnFailed.into_extension_error("Ubuntu", None);
    assert_eq!(skill_spawn.status_code(), 503);
    assert_eq!(
        skill_spawn.message,
        "WSL 发行版 Ubuntu 不可访问或未安装 python3"
    );

    let before_dispatch = WslWriteError::BeforeDispatch(ApiError::new(403, "拒绝访问"))
        .into_extension_error("Ubuntu", None);
    assert_eq!(before_dispatch.status_code(), 403);
    assert_eq!(before_dispatch.error_code, None);

    let write_unknown = WslWriteError::OutcomeUnknown("无法确认写入结果".into())
        .into_extension_error("Ubuntu", None);
    assert_eq!(write_unknown.status_code(), 503);
    assert!(write_unknown.outcome_unknown);
    assert_eq!(write_unknown.error_code, Some("outcomeUnknown"));

    let write_conflict = WslWriteError::RevisionConflict {
        instance_id: "claude:wsl:Ubuntu".into(),
        message: "已变更".into(),
    }
    .into_extension_error("Ubuntu", None);
    assert_eq!(write_conflict.status_code(), 409);
    assert_eq!(write_conflict.error_code, Some("revisionConflict"));
    assert_eq!(
        write_conflict.conflict_instance_id.as_deref(),
        Some("claude:wsl:Ubuntu")
    );

    let write_status = WslWriteError::Status {
        code: 422,
        message: "格式无效".into(),
    }
    .into_extension_error("Ubuntu", None);
    assert_eq!(write_status.status_code(), 422);
    assert_eq!(write_status.message, "格式无效");
}

#[test]
fn find_import_source_snapshot_respects_explicit_source_and_fallback() {
    struct MockSnap {
        id: &'static str,
        available: bool,
        entries: &'static [&'static str],
    }
    impl InstanceSnapshotId for MockSnap {
        fn instance_id(&self) -> &str {
            self.id
        }
    }
    let snaps = [
        MockSnap {
            id: "codex:local",
            available: false,
            entries: &["demo"],
        },
        MockSnap {
            id: "claude:local",
            available: true,
            entries: &["demo", "only-claude"],
        },
        MockSnap {
            id: "antigravity:local",
            available: true,
            entries: &["demo"],
        },
    ];
    let cases = [
        ("empty_source_fallback", "", "demo", Some("claude:local")),
        ("empty_source_missing", "", "missing", None),
        (
            "explicit_online_hit",
            "antigravity:local",
            "demo",
            Some("antigravity:local"),
        ),
        ("explicit_offline_no_swap", "codex:local", "demo", None),
        (
            "explicit_missing_entry_no_swap",
            "antigravity:local",
            "only-claude",
            None,
        ),
    ];
    for (label, source_id, entry_id, expected) in cases {
        let found = find_import_source_snapshot(
            &snaps,
            source_id,
            |s| s.available,
            |s| s.entries.contains(&entry_id),
        )
        .map(InstanceSnapshotId::instance_id);
        assert_eq!(found, expected, "{label}");
    }
}

#[tokio::test]
async fn resolve_session_skills_handles_subagent_short_circuit_and_main_session_loader() {
    let cases = [
        ("antigravity_subagent", "antigravity", true, false),
        ("claude_subagent", "claude", true, false),
        ("antigravity_main_ok", "antigravity", false, false),
        ("claude_main_err", "claude", false, true),
    ];
    for (label, backend, is_subagent, fail_load) in cases {
        let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called_flag = called.clone();
        let result = super::resolve_session_skills(backend, is_subagent, move || async move {
            called_flag.store(true, std::sync::atomic::Ordering::SeqCst);
            if fail_load {
                anyhow::bail!("load failed for {backend}");
            }
            Ok(json!({ "ok": true, "backend": backend, "data": ["skill-a"], "errors": [] }))
        })
        .await;
        if is_subagent {
            assert!(!called.load(std::sync::atomic::Ordering::SeqCst), "{label}");
            assert_eq!(
                result.unwrap(),
                json!({ "ok": true, "backend": backend, "data": [], "errors": [] }),
                "{label}"
            );
        } else if fail_load {
            assert!(called.load(std::sync::atomic::Ordering::SeqCst), "{label}");
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("load failed for claude"),
                "{label}"
            );
        } else {
            assert!(called.load(std::sync::atomic::Ordering::SeqCst), "{label}");
            assert_eq!(
                result.unwrap(),
                json!({ "ok": true, "backend": backend, "data": ["skill-a"], "errors": [] }),
                "{label}"
            );
        }
    }
}
