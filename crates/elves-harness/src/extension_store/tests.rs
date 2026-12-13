use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::http::{StatusCode, header};
use serde_json::json;

use super::http::{
    ExtensionErrorMeta, api_error_code, check_instance_revision_conflict, extension_error_response,
    failed_instance_item, offline_skip_item, parse_expected_instance_revisions,
    require_registry_revision,
};
use super::transport::{
    ExtensionTarget, PermissionsSaveError, WslWriteError, assemble_ordered_snapshots, backend_rank,
    backend_short_name, build_wsl_batch_targets, claude_config_dir_override,
    map_permissions_save_error, normalize_wsl_error_status, normalized_path_key,
    parse_wsl_write_response, partition_local_and_wsl_targets, strip_windows_prefix,
};
use super::{ExtensionStoreCoordinator, dedup_toggle_batch_targets};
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
