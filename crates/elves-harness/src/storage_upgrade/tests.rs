use super::*;

#[test]
fn storage_handoff_current_database_business_values_are_validated_before_upgrade() {
    for (domain, value) in [
        (
            Domain::SharedSettings,
            json!({"revision":1,"values":"broken"}),
        ),
        (
            Domain::Quota,
            json!({"instance":{"binding":"another-instance","scope":"account","usage":null}}),
        ),
        (
            Domain::Receipts,
            json!({"device:request":{
                "deviceId":"device","requestId":"request","payloadHash":"a".repeat(64),
                "createdAtMs":1,"state":"unsupported","result":null,"compacted":false
            }}),
        ),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let database = storage::Database::open(directory.path()).unwrap();
        database.write(domain, &value).unwrap();
        drop(database);
        let before = std::fs::read(directory.path().join(storage::FILE)).unwrap();
        assert!(
            migrate_fixture(directory.path()).is_err(),
            "页面完整性与 JSON 合法不能替代业务校验：{domain:?}"
        );
        assert_eq!(
            std::fs::read(directory.path().join(storage::FILE)).unwrap(),
            before
        );
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }
}

#[test]
fn storage_handoff_oversized_deletion_guard_is_rejected_before_activation() {
    let directory = tempfile::tempdir().unwrap();
    let native = uuid::Uuid::new_v4().to_string();
    let thread = format!("claude-{native}");
    let record = json!({&thread:{
        "threadId":thread,"instanceId":"claude:wsl:fixture","nativeIds":vec![native;4097],
        "threadIds":[thread],"deviceId":"device","requestId":"request","state":"pending",
        "plan":{},"environment":{},"payloadHash":"a".repeat(64)
    }});
    let original = serde_json::to_vec(&record).unwrap();
    let path = directory.path().join("claude-permanent-deletions.json");
    std::fs::write(&path, &original).unwrap();
    assert!(
        migrate_fixture(directory.path()).is_err(),
        "不能迁入运行时必然拒绝的删除保护记录"
    );
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert!(!directory.path().join(storage::FILE).exists());
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
}

#[test]
fn boundary_recovery_rejects_a_pending_plan_that_disagrees_with_its_manifest() {
    for damage in ["pending", "missing-manifest", "changed-manifest"] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remote-shared-settings.json");
        std::fs::write(&path, b"old").unwrap();
        let mut pending = pending(directory.path());
        pending
            .stage_json("remote-shared-settings.json", &json!({"new":true}))
            .unwrap();
        pending.persist().unwrap();
        pending.apply().unwrap();
        let active = std::fs::read(&path).unwrap();
        if damage == "pending" {
            let mut damaged = serde_json::to_value(&pending).unwrap();
            damaged["operations"] = json!([]);
            std::fs::write(
                directory.path().join(storage::UPGRADE_PENDING),
                damaged.to_string(),
            )
            .unwrap();
        } else {
            let manifest = pending.backup_dir().unwrap().join("manifest.json");
            if damage == "missing-manifest" {
                std::fs::remove_file(manifest).unwrap();
            } else {
                std::fs::write(manifest, b"{}").unwrap();
            }
        }
        assert!(recover(&pending.state_directory, None).is_err(), "{damage}");
        assert!(directory.path().join(storage::UPGRADE_PENDING).exists());
        assert_eq!(std::fs::read(&path).unwrap(), active);
    }
}

#[test]
fn boundary_committed_recovery_does_not_unlock_modified_targets() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("remote-shared-settings.json");
    std::fs::write(&path, b"old").unwrap();
    let mut pending = pending(directory.path());
    pending
        .stage_json("remote-shared-settings.json", &json!({"new":true}))
        .unwrap();
    pending.persist().unwrap();
    pending.apply().unwrap();
    pending.phase = "committed".into();
    pending.persist().unwrap();
    let active = std::fs::read(&path).unwrap();
    std::fs::write(&path, b"changed-after-commit").unwrap();
    assert!(recover(&pending.state_directory, None).is_err());
    assert!(directory.path().join(storage::UPGRADE_PENDING).exists());
    assert_eq!(std::fs::read(&path).unwrap(), b"changed-after-commit");
    std::fs::write(&path, active).unwrap();
    recover(&pending.state_directory, None).unwrap();
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
}

#[test]
fn boundary_rollback_preflights_every_target_before_restoring_any_file() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("remote-shared-settings.json");
    let second = directory.path().join("remote-instance-preferences.json");
    std::fs::write(&first, b"first-before").unwrap();
    std::fs::write(&second, b"second-before").unwrap();
    let mut pending = pending(directory.path());
    pending
        .stage_json("remote-shared-settings.json", &json!({"first":"after"}))
        .unwrap();
    pending
        .stage_json(
            "remote-instance-preferences.json",
            &json!({"second":"after"}),
        )
        .unwrap();
    pending.persist().unwrap();
    pending.apply().unwrap();
    let second_after = std::fs::read(&second).unwrap();
    std::fs::write(&first, b"changed-externally").unwrap();
    assert!(pending.rollback().is_err());
    assert_eq!(std::fs::read(&first).unwrap(), b"changed-externally");
    assert_eq!(
        std::fs::read(second).unwrap(),
        second_after,
        "不能先恢复一个文件再发现其他文件已被改动"
    );
}

#[test]
fn boundary_existing_database_is_checked_beyond_sqlite_page_integrity() {
    let directory = tempfile::tempdir().unwrap();
    let database = storage::Database::open(directory.path()).unwrap();
    database
        .write(Domain::Codex, &json!({"threadPins":["keep"]}))
        .unwrap();
    drop(database);
    let connection = rusqlite::Connection::open(directory.path().join(storage::FILE)).unwrap();
    connection
        .execute("DELETE FROM document_shapes WHERE domain='codex'", [])
        .unwrap();
    drop(connection);
    let original = std::fs::read(directory.path().join(storage::FILE)).unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert_eq!(
        std::fs::read(directory.path().join(storage::FILE)).unwrap(),
        original
    );
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
}

#[test]
fn boundary_future_price_cache_is_invalidated_and_committed_backup_is_cleaned() {
    let directory = tempfile::tempdir().unwrap();
    let price = json!({"format":999,"source":crate::public_prices::SOURCE,
        "fetchedAtMs":123,"models":{"sample":{"input_cost_per_token":0.00001}}});
    let filename = "claude-public-model-prices.json";
    std::fs::write(directory.path().join(filename), price.to_string()).unwrap();
    let report = migrate_fixture(directory.path()).unwrap();
    assert_eq!(report.invalidated_caches, 1);
    assert!(!directory.path().join(filename).exists());
    assert!(!report.backup_directory.exists());
    assert_eq!(report.cleanup.removed_directories, 1);
    assert!(report.cleanup.warnings.is_empty());
}

fn receipt(state: &str) -> Value {
    serde_json::to_value(crate::Receipt {
        device_id: "device".into(),
        request_id: "request".into(),
        payload_hash: "a".repeat(64),
        created_at_ms: 123,
        state: state.into(),
        result: Some(json!({"messageId":"native-message"})),
        compacted: false,
    })
    .unwrap()
}

#[test]
fn installer_replays_receipts_without_changing_identity_or_discarding_unknown_results() {
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("remote-access-receipts.json"),
        json!({"device:request":receipt("pending")}).to_string(),
    )
    .unwrap();
    let journal = format!(
        "{}\n{{\"v\":1,\"key\":\"unfinished\"",
        json!({
        "v":1,"key":"device:request","receipt":receipt("unknown")})
    );
    std::fs::write(
        directory.path().join("remote-access-receipts.journal"),
        journal,
    )
    .unwrap();
    migrate_fixture(directory.path()).unwrap();
    let value = storage::read_only(directory.path(), Domain::Receipts)
        .unwrap()
        .unwrap();
    assert_eq!(value["device:request"], receipt("unknown"));
    assert!(
        !directory
            .path()
            .join("remote-access-receipts.json")
            .exists()
    );
    assert!(
        !directory
            .path()
            .join("remote-access-receipts.journal")
            .exists()
    );
}

#[test]
fn invalid_completed_journal_lines_and_future_versions_stop_before_activation() {
    for text in ["{\"v\":2,\"key\":\"d:r\"}\n", "{broken}\n", "{broken\n{}\n"] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remote-access-receipts.journal");
        std::fs::write(&path, text).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        assert!(!directory.path().join(storage::FILE).exists());
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }
}

#[test]
fn old_quota_pairs_keep_collection_time_scope_and_windows() {
    let directory = tempfile::tempdir().unwrap();
    let at = elves_core::now_ms() - 10 * 86_400_000;
    let usage = json!({"source":"claude-native-usage","observedAtMs":at,
        "fiveHour":{"usedPercentage":12,"resetsAt":at+18_000_000},
        "sevenDay":{"usedPercentage":38,"resetsAt":at+604_800_000}});
    let record =
        json!({"version":1,"binding":"instance-binding","scope":"account-scope","usage":usage});
    let file = format!(
        "quota-snapshot-v1-{}.json",
        elves_core::sha256_hex("instance-binding")
    );
    std::fs::write(directory.path().join(&file), record.to_string()).unwrap();
    migrate_fixture(directory.path()).unwrap();
    let database = storage::Database::open(directory.path()).unwrap();
    let key = crate::quota_snapshot::scoped_key("instance-binding", "account-scope");
    let restored = database.record(Domain::Quota, &key).unwrap().unwrap();
    assert_eq!(restored["usage"], usage);
    assert_eq!(restored["scope"], "account-scope");
    assert!(!directory.path().join(file).exists());
}

#[test]
fn migration_requires_exclusive_access_and_never_reimports_over_new_writes() {
    let directory = tempfile::tempdir().unwrap();
    let database = storage::Database::open(directory.path()).unwrap();
    database
        .write(Domain::Codex, &json!({"threadPins":["new"]}))
        .unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    drop(database);
    assert!(migrate_fixture(directory.path()).unwrap().already_current);
    assert_eq!(
        storage::read_only(directory.path(), Domain::Codex)
            .unwrap()
            .unwrap()["threadPins"],
        json!(["new"])
    );
}

#[test]
fn completed_upgrade_cleans_backups_but_keeps_missing_database_protection() {
    let directory = tempfile::tempdir().unwrap();
    let original = br#"{"threadPins":["keep"]}"#;
    let filename = "remote-harness-state.json";
    std::fs::write(directory.path().join(filename), original).unwrap();
    let report = migrate_fixture(directory.path()).unwrap();
    assert!(!report.backup_directory.exists());
    assert_eq!(report.cleanup.removed_directories, 1);
    assert!(report.cleanup.warnings.is_empty());
    assert_eq!(
        storage::read_only(directory.path(), Domain::Codex)
            .unwrap()
            .unwrap()["threadPins"],
        json!(["keep"])
    );
    assert!(directory.path().join(storage::FORMAT_MARKER).is_file());
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());

    std::fs::remove_file(directory.path().join(storage::FILE)).unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert!(!directory.path().join(storage::FILE).exists());
    // 即使格式标记意外丢失，成功升级报告仍证明此处已有数据，不能重新导入空状态。
    std::fs::remove_file(directory.path().join(storage::FORMAT_MARKER)).unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert!(!directory.path().join(storage::FILE).exists());
    assert!(directory.path().join(DONE).is_file());
}

#[test]
fn existing_database_marker_is_verified_and_registered_by_upgrade() {
    let directory = tempfile::tempdir().unwrap();
    drop(storage::Database::open(directory.path()).unwrap());
    std::fs::remove_file(directory.path().join(storage::FORMAT_MARKER)).unwrap();
    assert!(migrate_fixture(directory.path()).unwrap().already_current);
    assert_eq!(
        json_file(&directory.path().join(storage::FORMAT_MARKER)).unwrap(),
        Some(storage::format_marker())
    );
    std::fs::write(
        directory.path().join(storage::FORMAT_MARKER),
        br#"{"format":999}"#,
    )
    .unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert_eq!(
        std::fs::read(directory.path().join(storage::FORMAT_MARKER)).unwrap(),
        br#"{"format":999}"#
    );
}

fn pending(directory: &Path) -> Pending {
    let value = Pending {
        version: 1,
        id: uuid::Uuid::new_v4().to_string(),
        phase: "prepared".into(),
        state_directory: directory.canonicalize().unwrap(),
        install_directory: None,
        operations: Vec::new(),
    };
    std::fs::create_dir_all(value.backup_dir().unwrap()).unwrap();
    value
}

#[test]
fn conversion_uses_the_backup_and_detects_source_changes_or_new_files() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("remote-harness-state.json");
    std::fs::write(&source, br#"{"threadPins":["old"]}"#).unwrap();
    let mut pending = pending(directory.path());
    let snapshot = pending
        .json_source("remote-harness-state.json")
        .unwrap()
        .unwrap();
    assert_eq!(snapshot["threadPins"], json!(["old"]));
    std::fs::write(&source, br#"{"threadPins":["changed"]}"#).unwrap();
    assert!(pending.verify_sources().is_err());
    assert_eq!(
        pending
            .json_source("remote-harness-state.json")
            .unwrap()
            .unwrap(),
        snapshot
    );

    std::fs::write(&source, br#"{"threadPins":["old"]}"#).unwrap();
    assert!(
        pending
            .json_source("remote-instance-preferences.json")
            .unwrap()
            .is_none()
    );
    std::fs::write(
        directory.path().join("remote-instance-preferences.json"),
        b"{}",
    )
    .unwrap();
    assert!(pending.verify_sources().is_err());
}

#[test]
fn a_program_replacement_failure_does_not_retire_legacy_data_first() {
    let directory = tempfile::tempdir().unwrap();
    let installed = directory.path().join("installed");
    std::fs::create_dir(&installed).unwrap();
    let source = directory.path().join("remote-harness-state.json");
    std::fs::write(&source, b"old-data").unwrap();
    std::fs::write(installed.join("elves.exe"), b"old-program").unwrap();
    let package = directory.path().join("new-program");
    std::fs::write(&package, b"new-program").unwrap();
    let mut pending = pending(directory.path());
    pending.install_directory = Some(installed.clone());
    pending.capture("remote-harness-state.json").unwrap();
    pending.add("install", "elves.exe", Some(&package)).unwrap();
    let program = pending.operations.last().unwrap();
    std::fs::write(
        pending.backup_dir().unwrap().join(&program.staged),
        b"damaged",
    )
    .unwrap();
    pending.persist().unwrap();
    assert!(pending.apply().is_err());
    assert_eq!(std::fs::read(&source).unwrap(), b"old-data");
    assert_eq!(
        std::fs::read(installed.join("elves.exe")).unwrap(),
        b"old-program"
    );
    pending.rollback().unwrap();
}

#[test]
fn duplicate_record_keys_are_rejected_without_losing_the_original() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("remote-harness-state.json");
    let bytes = br#"{"localProjects":{"same":{"path":"one"},"same":{"path":"two"}}}"#;
    std::fs::write(&source, bytes).unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert_eq!(std::fs::read(source).unwrap(), bytes);
    assert!(!directory.path().join(storage::FILE).exists());
}

#[test]
fn malformed_priority_records_are_not_activated_as_an_unreadable_database() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("harness-recent-priority.json");
    let bytes = br#"["valid-id",{"id":"unexpected-object"}]"#;
    std::fs::write(&source, bytes).unwrap();
    assert!(migrate_fixture(directory.path()).is_err());
    assert_eq!(std::fs::read(source).unwrap(), bytes);
    assert!(!directory.path().join(storage::FILE).exists());
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
}

#[test]
fn interrupted_activation_blocks_runtime_and_restores_the_old_combination() {
    let directory = tempfile::tempdir().unwrap();
    let installed = directory.path().join("installed");
    std::fs::create_dir(&installed).unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(installed.join(name), b"old-program").unwrap();
    }
    let package = directory.path().join("new-program");
    std::fs::write(&package, b"new-program").unwrap();
    let path = directory.path().join("remote-harness-state.json");
    let original = br#"{"threadPins":["keep"]}"#;
    std::fs::write(&path, original).unwrap();
    let mut pending = pending(directory.path());
    pending.install_directory = Some(installed.clone());
    prepare_data(&mut pending, &mut Report::default()).unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        pending.add("install", name, Some(&package)).unwrap();
    }
    pending.persist().unwrap();
    pending.apply().unwrap();
    assert!(!path.exists());
    assert!(directory.path().join(storage::FILE).is_file());
    assert_eq!(
        std::fs::read(installed.join("elves.exe")).unwrap(),
        b"new-program"
    );
    assert!(storage::Database::open(directory.path()).is_err());
    recover(
        &pending.state_directory,
        pending.install_directory.as_deref(),
    )
    .unwrap();
    assert_eq!(std::fs::read(path).unwrap(), original);
    for name in ["elves.exe", "elves-manager.exe"] {
        assert_eq!(std::fs::read(installed.join(name)).unwrap(), b"old-program");
    }
    assert!(!directory.path().join(storage::FILE).exists());
    assert!(!directory.path().join(storage::FORMAT_MARKER).exists());
    assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
}

fn setup_upgrade_dirs(
    create_state_and_installed: bool,
) -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    let installed = directory.path().join("installed");
    let package = directory.path().join("package");
    if create_state_and_installed {
        for path in [&state, &installed, &package] {
            std::fs::create_dir(path).unwrap();
        }
    } else {
        std::fs::create_dir(&package).unwrap();
    }
    (directory, state, installed, package)
}

#[test]
fn installation_cleans_backups_and_reinstall_does_not_copy_unchanged_files() {
    let (_directory, state, installed, package) = setup_upgrade_dirs(true);
    std::fs::write(
        state.join("remote-harness-state.json"),
        br#"{"threadPins":["old"]}"#,
    )
    .unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(installed.join(name), format!("old-{name}")).unwrap();
        std::fs::write(package.join(name), format!("new-{name}")).unwrap();
    }
    let report = install(&state, &installed, &package).unwrap();
    assert!(report.backup_files >= 3);
    assert!(!report.backup_directory.exists());
    assert!(report.cleanup.warnings.is_empty());
    for name in ["elves.exe", "elves-manager.exe"] {
        assert_eq!(
            std::fs::read(installed.join(name)).unwrap(),
            format!("new-{name}").as_bytes()
        );
    }
    let database = storage::Database::open(&state).unwrap();
    assert_eq!(
        database.read(Domain::Codex).unwrap().unwrap()["threadPins"],
        json!(["old"])
    );
    database
        .write(Domain::Codex, &json!({"threadPins":["new-write"]}))
        .unwrap();
    drop(database);
    let reinstalled = install(&state, &installed, &package).unwrap();
    assert!(reinstalled.already_current);
    assert_eq!(reinstalled.changed_files, 0);
    assert_eq!(reinstalled.backup_files, 0);
    assert!(!reinstalled.backup_directory.exists());
    assert!(reinstalled.cleanup.warnings.is_empty());
    assert_eq!(
        storage::read_only(&state, Domain::Codex).unwrap().unwrap()["threadPins"],
        json!(["new-write"])
    );
    assert!(!report.backup_directory.exists());
    assert!(state.join(DONE).is_file());
    assert!(!state.join(storage::UPGRADE_PENDING).exists());
}

#[test]
fn unchanged_files_are_checked_without_creating_payload_copies() {
    let directory = tempfile::tempdir().unwrap();
    let installed = directory.path().join("installed");
    std::fs::create_dir(&installed).unwrap();
    let program = installed.join("elves.exe");
    std::fs::write(&program, b"same-program").unwrap();
    let marker = directory.path().join(storage::FORMAT_MARKER);
    std::fs::write(
        &marker,
        serde_json::to_vec(&storage::format_marker()).unwrap(),
    )
    .unwrap();
    let mut pending = pending(directory.path());
    pending.install_directory = Some(installed);
    pending.add("install", "elves.exe", Some(&program)).unwrap();
    pending
        .stage_json(storage::FORMAT_MARKER, &storage::format_marker())
        .unwrap();
    assert_eq!(
        std::fs::read_dir(pending.backup_dir().unwrap())
            .unwrap()
            .count(),
        0
    );
    pending.apply().unwrap();
    std::fs::write(&program, b"changed-externally").unwrap();
    assert!(
        pending.verify_sources().is_err(),
        "未复制不等于可以省略并发改动校验"
    );
}

#[test]
fn first_install_stages_new_files_without_backing_up_missing_files() {
    let (_directory, state, installed, package) = setup_upgrade_dirs(false);
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(package.join(name), b"new-program").unwrap();
    }
    let report = install(&state, &installed, &package).unwrap();
    assert_eq!(report.backup_files, 0);
    assert_eq!(report.changed_files, 4);
    assert!(!report.backup_directory.exists());
    assert!(storage::Database::open(&state).is_ok());
}

fn legacy_program_backup(state: &Path, installed: &Path) -> Pending {
    let mut pending = pending(state);
    pending.install_directory = Some(installed.canonicalize().unwrap());
    let staged = state.join("package-fixture");
    std::fs::write(&staged, b"new-program").unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(installed.join(name), b"old-program").unwrap();
        pending.add("install", name, Some(&staged)).unwrap();
    }
    std::fs::write(
        pending.backup_dir().unwrap().join("manifest.json"),
        serde_json::to_vec(&pending.manifest()).unwrap(),
    )
    .unwrap();
    pending
}

#[test]
fn successful_install_reclaims_legacy_program_backups_but_preserves_unknown_data() {
    let (_directory, state, installed, package) = setup_upgrade_dirs(true);
    drop(storage::Database::open(&state).unwrap());
    let legacy = legacy_program_backup(&state, &installed);
    let failed = pending(&state);
    std::fs::write(failed.backup_dir().unwrap().join("unidentified"), b"keep").unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(package.join(name), b"next-program").unwrap();
    }
    let report = install(&state, &installed, &package).unwrap();
    assert!(!legacy.backup_dir().unwrap().exists());
    assert!(!report.backup_directory.exists());
    assert_eq!(report.cleanup.removed_directories, 2);
    assert!(report.cleanup.reclaimed_bytes > 0);
    assert_eq!(report.cleanup.warnings.len(), 1);
    assert_eq!(
        std::fs::read(failed.backup_dir().unwrap().join("unidentified")).unwrap(),
        b"keep"
    );
}

#[test]
fn cleanup_never_runs_while_an_upgrade_is_pending() {
    let directory = tempfile::tempdir().unwrap();
    let active = pending(directory.path());
    active.persist().unwrap();
    let unfinished = pending(directory.path());
    std::fs::write(
        unfinished.backup_dir().unwrap().join("before-0"),
        b"only-backup",
    )
    .unwrap();
    let marker = directory.path().join(storage::UPGRADE_PENDING);
    // 甚至标记损坏或变成目录也属于“存在”，不能推断没有进行中的安装。
    for marker_is_directory in [false, true] {
        if marker_is_directory {
            std::fs::remove_file(&marker).unwrap();
            std::fs::create_dir(&marker).unwrap();
        } else {
            std::fs::write(&marker, b"broken").unwrap();
        }
        let report = cleanup_completed_backups(&active.state_directory);
        assert_eq!(report.removed_directories, 0);
        assert_eq!(report.warnings.len(), 1);
        assert!(active.backup_dir().unwrap().join("manifest.json").exists());
        assert!(unfinished.backup_dir().unwrap().join("before-0").exists());
    }
}

#[test]
fn cleanup_preflights_unknown_entries_and_retries_interrupted_deletion() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("remote-harness-state.json");
    std::fs::write(&source, b"old").unwrap();
    let mut pending = pending(directory.path());
    pending.capture("remote-harness-state.json").unwrap();
    pending.persist().unwrap();
    std::fs::remove_file(directory.path().join(storage::UPGRADE_PENDING)).unwrap();
    let backup = pending.backup_dir().unwrap();
    std::fs::write(backup.join("after-0"), b"staged").unwrap();
    std::fs::create_dir(backup.join("unexpected")).unwrap();
    let mut report = CleanupReport::default();
    assert!(cleanup_backup(&pending.state_directory, &backup, &mut report).is_err());
    assert_eq!(
        report.reclaimed_bytes, 0,
        "预检不通过时不得删除或计入释放空间"
    );
    assert_eq!(std::fs::read(backup.join("before-0")).unwrap(), b"old");
    std::fs::remove_dir(backup.join("unexpected")).unwrap();
    // 清理不需要凭据：删除了部分副本和清单后中断，下次仍可删完剩余的 after-0。
    std::fs::remove_file(backup.join("before-0")).unwrap();
    std::fs::remove_file(backup.join("manifest.json")).unwrap();
    assert!(cleanup_backup(&pending.state_directory, &backup, &mut report).is_ok());
    assert_eq!(report.reclaimed_bytes, b"staged".len() as u64);
    assert_eq!(report.removed_directories, 1);
    assert!(!backup.exists());
    assert_eq!(std::fs::read(source).unwrap(), b"old");
}

#[test]
fn cleanup_removes_partial_batches_and_backup_only_originals_without_manifest_identity() {
    for manifest in [None, Some(b"{broken".as_slice()), Some(b"{}".as_slice())] {
        let directory = tempfile::tempdir().unwrap();
        let backup = pending(directory.path());
        let path = backup.backup_dir().unwrap();
        for name in [
            "before-0",
            "after-123",
            "database.new",
            ".elves-upgrade-interrupted.tmp",
            "manifest.json.123-0.tmp",
            "before-0.123-1.tmp",
            "after-1.123-2.tmp",
            "database.new.123-3.tmp",
            ".elves-upgrade-part.tmp.123-4.tmp",
        ] {
            std::fs::write(path.join(name), b"only-existing-original").unwrap();
        }
        if let Some(bytes) = manifest {
            std::fs::write(path.join("manifest.json"), bytes).unwrap();
        }
        let report = cleanup_completed_backups(&backup.state_directory);
        assert_eq!(report.removed_directories, 1);
        assert!(report.warnings.is_empty());
        assert!(!path.exists(), "方案 B 包含仅在备份中存在的原件");
    }
}

#[test]
fn cleanup_removes_rolled_back_batches_after_pending_is_cleared() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("remote-harness-state.json");
    std::fs::write(&source, b"old").unwrap();
    let mut batch = pending(directory.path());
    batch
        .stage_json("remote-harness-state.json", &json!({"threadPins":[]}))
        .unwrap();
    batch.persist().unwrap();
    batch.apply().unwrap();
    recover(&batch.state_directory, None).unwrap();
    assert_eq!(std::fs::read(&source).unwrap(), b"old");
    let report = cleanup_completed_backups(&batch.state_directory);
    assert_eq!(report.removed_directories, 1);
    assert!(report.warnings.is_empty());
    assert!(!batch.backup_dir().unwrap().exists());
    assert_eq!(std::fs::read(source).unwrap(), b"old");
}

#[test]
fn cleanup_preserves_entire_directory_with_unknown_names() {
    for name in [
        "user.txt",
        "before-",
        "before-abc",
        "manifest.json.x-1.tmp",
        "before-0.1-x.tmp",
        "cleanup-ready.json",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let batch = pending(directory.path());
        let backup = batch.backup_dir().unwrap();
        std::fs::write(backup.join("before-0"), b"keep").unwrap();
        std::fs::write(backup.join(name), b"unknown").unwrap();
        let report = cleanup_completed_backups(&batch.state_directory);
        assert_eq!(report.removed_directories, 0, "{name}");
        assert_eq!(report.warnings.len(), 1);
        assert!(report.warnings[0].contains(&backup.display().to_string()));
        assert_eq!(std::fs::read(backup.join("before-0")).unwrap(), b"keep");
    }
}

#[cfg(windows)]
#[test]
fn windows_cleanup_counts_deleted_files_when_directory_removal_fails() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    let directory = tempfile::tempdir().unwrap();
    let batch = pending(directory.path());
    let backup = batch.backup_dir().unwrap();
    let files = [
        ("before-0", b"old".as_slice()),
        ("after-0", b"staged".as_slice()),
    ];
    let expected_bytes: u64 = files.iter().map(|(_, bytes)| bytes.len() as u64).sum();
    for (name, bytes) in files {
        std::fs::write(backup.join(name), bytes).unwrap();
    }
    // 只阻止批次目录删除，允许所有子文件正常删除，稳定覆盖“已释放空间但整批收尾失败”。
    let held = OpenOptions::new()
        .read(true)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(&backup)
        .unwrap();
    let partial = cleanup_completed_backups(&batch.state_directory);
    assert!(backup.exists());
    assert_eq!(std::fs::read_dir(&backup).unwrap().count(), 0);
    assert_eq!(partial.removed_directories, 0);
    assert_eq!(partial.warnings.len(), 1);
    assert_eq!(partial.reclaimed_bytes, expected_bytes);
    assert!(partial.warnings[0].contains(&backup.display().to_string()));

    drop(held);
    let retried = cleanup_completed_backups(&batch.state_directory);
    assert!(!backup.exists());
    assert_eq!(retried.removed_directories, 1);
    assert_eq!(retried.reclaimed_bytes, 0, "重试不得重复累计已经删除的文件");
    assert!(retried.warnings.is_empty());
}

#[cfg(windows)]
#[test]
fn windows_locked_backup_does_not_fail_install_and_is_cleaned_on_retry() {
    use std::os::windows::fs::OpenOptionsExt;

    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    let installed = directory.path().join("installed");
    let package = directory.path().join("package");
    for path in [&state, &installed, &package] {
        std::fs::create_dir(path).unwrap();
    }
    drop(storage::Database::open(&state).unwrap());
    let previous = legacy_program_backup(&state, &installed);
    let backup = previous.backup_dir().unwrap();
    let held = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(backup.join("before-0"))
        .unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(package.join(name), b"next-program").unwrap();
    }
    let installed_report = install(&state, &installed, &package).unwrap();
    assert_eq!(installed_report.cleanup.warnings.len(), 1);
    assert!(backup.exists());
    assert!(!state.join(storage::UPGRADE_PENDING).exists());
    assert_eq!(
        std::fs::read(installed.join("elves.exe")).unwrap(),
        b"next-program"
    );
    drop(held);
    let retried = install(&state, &installed, &package).unwrap();
    assert!(retried.cleanup.warnings.is_empty());
    assert!(!backup.exists());
    assert_eq!(retried.backup_files, 0);
}

#[test]
fn partial_activation_rolls_back_but_external_changes_are_not_overwritten() {
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("remote-shared-settings.json");
    let second = directory.path().join("remote-instance-preferences.json");
    std::fs::write(&first, b"one").unwrap();
    std::fs::write(&second, b"two").unwrap();
    let mut pending = pending(directory.path());
    pending
        .stage_json("remote-shared-settings.json", &json!({"new":1}))
        .unwrap();
    pending
        .stage_json("remote-instance-preferences.json", &json!({"new":2}))
        .unwrap();
    std::fs::write(
        pending
            .backup_dir()
            .unwrap()
            .join(&pending.operations[1].staged),
        b"damaged",
    )
    .unwrap();
    pending.persist().unwrap();
    assert!(pending.apply().is_err());
    pending.rollback().unwrap();
    assert_eq!(std::fs::read(&first).unwrap(), b"one");
    assert_eq!(std::fs::read(&second).unwrap(), b"two");
    std::fs::write(&first, b"external").unwrap();
    assert!(pending.rollback().is_err());
    assert_eq!(std::fs::read(first).unwrap(), b"external");
}

#[test]
fn invalid_business_data_never_replaces_installed_programs() {
    let directory = tempfile::tempdir().unwrap();
    let state = directory.path().join("state");
    let installed = directory.path().join("installed");
    let package = directory.path().join("package");
    for path in [&state, &installed, &package] {
        std::fs::create_dir(path).unwrap();
    }
    std::fs::write(state.join("remote-harness-state.json"), b"{broken").unwrap();
    for name in ["elves.exe", "elves-manager.exe"] {
        std::fs::write(installed.join(name), b"old").unwrap();
        std::fs::write(package.join(name), b"new").unwrap();
    }
    assert!(install(&state, &installed, &package).is_err());
    assert_eq!(std::fs::read(installed.join("elves.exe")).unwrap(), b"old");
    assert_eq!(
        std::fs::read(installed.join("elves-manager.exe")).unwrap(),
        b"old"
    );
    assert!(!state.join(storage::FILE).exists());
}

#[test]
fn migration_paths_cannot_escape_user_data_or_change_proxy_files() {
    let directory = tempfile::tempdir().unwrap();
    let pending = pending(directory.path());
    for name in [
        "../outside",
        "C:/outside",
        "settings.json",
        "remote-access-key.json",
    ] {
        let operation = Operation {
            root: "state".into(),
            relative: name.into(),
            before: None,
            after: None,
            backup: "b".into(),
            staged: "a".into(),
        };
        assert!(pending.target(&operation).is_err(), "{name}");
    }
}

#[test]
fn transient_conflict_retry_waits_for_lock_release_and_skips_non_conflict_errors() {
    // 1. 共享/占用冲突重试并在短暂延迟后成功。
    let mut attempts = 0usize;
    let value = retry_on_transient_conflict(
        std::time::Duration::from_millis(500),
        is_transient_lock_conflict,
        || {
            attempts += 1;
            if attempts < 3 {
                Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "temporarily locked",
                ))
            } else {
                Ok("acquired")
            }
        },
    )
    .unwrap();
    assert_eq!(value, "acquired");
    assert_eq!(attempts, 3);

    // 2. 非冲突错误（例如权限拒绝）必须立即失败，不空等重试预算。
    let mut denied_attempts = 0usize;
    let denied = retry_on_transient_conflict(
        std::time::Duration::from_secs(2),
        is_transient_lock_conflict,
        || -> Result<(), std::io::Error> {
            denied_attempts += 1;
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "access denied",
            ))
        },
    );
    assert!(denied.is_err());
    assert_eq!(denied_attempts, 1);

    // 3. 真实独占锁在后台短暂释放后，lock() 能成功接管。
    let directory = tempfile::tempdir().unwrap();
    let holder = lock(directory.path(), "transient.lock").unwrap();
    let release_thread = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(150));
        drop(holder);
    });
    let acquired = lock(directory.path(), "transient.lock").unwrap();
    drop(acquired);
    release_thread.join().unwrap();

    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
            ERROR_USER_MAPPED_FILE,
        };
        use windows::core::{Error as WinError, HRESULT};
        assert!(is_transient_move_conflict(&WinError::from_hresult(
            HRESULT::from_win32(ERROR_SHARING_VIOLATION.0)
        )));
        assert!(is_transient_move_conflict(&WinError::from_hresult(
            HRESULT::from_win32(ERROR_LOCK_VIOLATION.0)
        )));
        assert!(is_transient_move_conflict(&WinError::from_hresult(
            HRESULT::from_win32(ERROR_USER_MAPPED_FILE.0)
        )));
        assert!(!is_transient_move_conflict(&WinError::from_hresult(
            HRESULT::from_win32(ERROR_ACCESS_DENIED.0)
        )));
    }
}

#[test]
fn prompt_optimization_install_migration_handles_existing_db_legacy_v4_and_fresh_db() {
    // 1) 已有 harness.db + 合法旧 prompt-optimize-settings.json → 迁入 shared_settings 并删除旧文件，再次运行幂等。
    {
        let dir = tempfile::tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        db.write(
            Domain::SharedSettings,
            &json!({"revision": 2, "values": {"conversationWidth": 1100}}),
        )
        .unwrap();
        drop(db);

        let valid_opt = json!({
            "instanceId": "codex:local",
            "model": "gpt-5.4",
            "reasoningEffort": "high",
            "style": "coding",
            "includeRecentContext": true,
            "prompts": {
                "concise": "自定义简洁模板",
                "structured": "自定义结构化模板",
                "coding": "自定义编程模板"
            }
        });
        std::fs::write(
            dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
            serde_json::to_vec(&valid_opt).unwrap(),
        )
        .unwrap();

        let report = run(dir.path(), None).unwrap();
        assert!(!report.already_current);
        assert_eq!(report.imported_records.get("prompt-optimization"), Some(&1));
        assert!(
            !dir.path()
                .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                .exists(),
            "迁移提交后必须清理旧独立设置文件"
        );

        let stored = storage::read_only(dir.path(), Domain::SharedSettings)
            .unwrap()
            .unwrap();
        assert_eq!(stored["revision"], 3);
        assert_eq!(stored["values"]["conversationWidth"], 1100);
        assert_eq!(stored["values"]["promptOptimization"]["model"], "gpt-5.4");
        assert_eq!(
            stored["values"]["promptOptimization"]["prompts"]["coding"],
            "自定义编程模板"
        );

        // 再次安装升级必须幂等返回 already_current
        let second = run(dir.path(), None).unwrap();
        assert!(second.already_current);
    }

    // 2) 已有 harness.db + 早期本地代理 v4 格式 → 静默丢弃并清理旧文件，不破坏现有 shared_settings。
    {
        let dir = tempfile::tempdir().unwrap();
        let db = storage::Database::open(dir.path()).unwrap();
        db.write(
            Domain::SharedSettings,
            &json!({"revision": 1, "values": {"projectThreadLimit": 20}}),
        )
        .unwrap();
        drop(db);

        std::fs::write(
            dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
            serde_json::to_vec(&json!({
                "version": 4,
                "model": "legacy-relay-model",
                "reasoningEffort": "medium",
                "style": "concise",
                "includeRecentContext": true,
                "prompts": {"concise": "old", "structured": "old", "coding": "old"}
            }))
            .unwrap(),
        )
        .unwrap();

        let report = run(dir.path(), None).unwrap();
        assert_eq!(report.invalidated_caches, 1);
        assert!(
            !dir.path()
                .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                .exists()
        );
        let stored = storage::read_only(dir.path(), Domain::SharedSettings)
            .unwrap()
            .unwrap();
        assert_eq!(stored["revision"], 1);
        assert_eq!(stored["values"]["projectThreadLimit"], 20);
        assert!(stored["values"].get("promptOptimization").is_none());
    }

    // 3) 无 harness.db（全新从旧 JSON 迁移）+ remote-shared-settings.json + prompt-optimize-settings.json
    //    → legacy_present() 拦截直接开空库；安装迁移合并二者并清理旧文件。
    {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("remote-shared-settings.json"),
            serde_json::to_vec(&json!({"revision": 4, "values": {"conversationWidth": 1200}}))
                .unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
            serde_json::to_vec(&json!({
                "instanceId": "codex:local",
                "model": "gpt-5.3-codex",
                "reasoningEffort": "medium",
                "style": "structured",
                "includeRecentContext": false,
                "prompts": {"concise": "a", "structured": "b", "coding": "c"}
            }))
            .unwrap(),
        )
        .unwrap();

        assert!(storage::legacy_present(dir.path()).unwrap());
        let report = run(dir.path(), None).unwrap();
        assert!(!report.already_current);
        assert_eq!(report.imported_records.get("prompt-optimization"), Some(&1));
        assert!(!dir.path().join("remote-shared-settings.json").exists());
        assert!(
            !dir.path()
                .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                .exists()
        );
        let stored = storage::read_only(dir.path(), Domain::SharedSettings)
            .unwrap()
            .unwrap();
        assert_eq!(stored["revision"], 5);
        assert_eq!(stored["values"]["conversationWidth"], 1200);
        assert_eq!(
            stored["values"]["promptOptimization"]["model"],
            "gpt-5.3-codex"
        );
        assert_eq!(
            stored["values"]["promptOptimization"]["style"],
            "structured"
        );
    }
}
