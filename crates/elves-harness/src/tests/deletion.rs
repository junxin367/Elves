//! 会话删除测试：永久删除（Antigravity/WSL 副本索引与数据库校验）与原生删除生命周期。

use super::helpers::*;
use crate::*;

fn permanent_proto_entry(id: &str) -> Vec<u8> {
    let mut value = vec![10, id.len() as u8];
    value.extend_from_slice(id.as_bytes());
    value.extend_from_slice(&[18, 2, 8, 7]);
    let mut entry = vec![10, value.len() as u8];
    entry.extend(value);
    entry
}

fn permanent_agy_fixture(product: &str) -> (tempfile::TempDir, PathBuf, [String; 3]) {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("gemini");
    let data = root.join(product);
    std::fs::create_dir_all(data.join("conversations")).unwrap();
    std::fs::create_dir_all(data.join("annotations")).unwrap();
    std::fs::create_dir_all(data.join("cache")).unwrap();
    let ids = [
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    ];
    let db = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    db.execute_batch(
        "CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
            status TEXT,step_count INTEGER,app_data_dir TEXT)",
    )
    .unwrap();
    let mut cache = json!({"version":7,"conversations":{}});
    let mut proto = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        db.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,?)",
            rusqlite::params![id, if index == 1 { ids[0].as_str() } else { "" }, product],
        )
        .unwrap();
        std::fs::write(
            data.join("conversations").join(format!("{id}.db")),
            format!("native history {id}"),
        )
        .unwrap();
        let brain = data.join("brain").join(id);
        std::fs::create_dir_all(&brain).unwrap();
        std::fs::write(brain.join("transcript.jsonl"), format!("message {id}")).unwrap();
        std::fs::write(data.join("annotations").join(format!("{id}.pbtxt")), id).unwrap();
        cache["conversations"][id] = json!({"summary":{"ID":id,"Title":"保留原字段"}});
        proto.extend(permanent_proto_entry(id));
    }
    std::fs::write(data.join("jetbox_summaries_proto.pb"), proto).unwrap();
    std::fs::write(
        data.join("cache/conversation_metadata.json"),
        serde_json::to_vec(&cache).unwrap(),
    )
    .unwrap();
    std::fs::create_dir_all(temp.path().join("workspace")).unwrap();
    std::fs::write(temp.path().join("workspace/keep.txt"), b"project unchanged").unwrap();
    (temp, root, ids)
}

fn permanent_agy_replica(
    root: &std::path::Path,
    owner: &str,
    mirror: &str,
) -> rusqlite::Connection {
    let target = root.join(mirror);
    std::fs::create_dir_all(&target).unwrap();
    std::fs::copy(
        root.join(owner).join("conversation_summaries.db"),
        target.join("conversation_summaries.db"),
    )
    .unwrap();
    rusqlite::Connection::open(target.join("conversation_summaries.db")).unwrap()
}

#[test]
fn permanent_deletion_replica_indexes_follow_owner_and_preserve_unrelated_rows() {
    for (owner, mirror) in [
        ("antigravity", "antigravity-cli"),
        ("antigravity-cli", "antigravity"),
    ] {
        let (_temp, root, ids) = permanent_agy_fixture(owner);
        let replica = permanent_agy_replica(&root, owner, mirror);
        replica
            .execute(
                "UPDATE conversation_summaries SET status='',step_count=step_count+100",
                [],
            )
            .unwrap();
        // 无关会话的副本关联不同，不能阻止本次目标；原生目标的实际数据仍只有一个所属目录。
        replica.execute("UPDATE conversation_summaries SET parent_conversation_id=?,not_fully_idle=1 WHERE conversation_id=?",
            rusqlite::params![uuid::Uuid::new_v4().to_string(), ids[2]]).unwrap();
        let before: (String, i64) = replica.query_row(
            "SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?",
            [&ids[2]], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"].as_array().unwrap().len(), 2);
        assert_eq!(prepared["plan"]["busyIds"], json!([]));
        let deleted =
            session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(
            replica
                .query_row("SELECT count(*) FROM conversation_summaries", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let after: (String, i64) = replica.query_row(
            "SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?",
            [&ids[2]], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(after, before);
        assert!(
            root.join(owner)
                .join("conversations")
                .join(format!("{}.db", ids[2]))
                .exists()
        );
    }
}

#[test]
fn permanent_deletion_replica_indexes_keep_relation_ownership_and_activity_guards() {
    for case in [
        "parent",
        "missing-owner",
        "multiple-owners",
        "owner-source",
        "mirror-busy",
        "mirror-status",
        "owner-unknown",
    ] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity");
        let replica = permanent_agy_replica(&root, "antigravity", "antigravity-cli");
        let owner =
            rusqlite::Connection::open(root.join("antigravity/conversation_summaries.db")).unwrap();
        match case {
            "parent" => {
                replica.execute("UPDATE conversation_summaries SET parent_conversation_id=? WHERE conversation_id=?",
                rusqlite::params![uuid::Uuid::new_v4().to_string(), ids[1]]).unwrap();
            }
            "missing-owner" => {
                owner
                    .execute(
                        "DELETE FROM conversation_summaries WHERE conversation_id=?",
                        [&ids[0]],
                    )
                    .unwrap();
            }
            "multiple-owners" => {
                let path = root.join("antigravity-cli/conversations");
                std::fs::create_dir_all(&path).unwrap();
                std::fs::write(path.join(format!("{}.db", ids[0])), b"ambiguous").unwrap();
            }
            "owner-source" => {
                owner.execute("UPDATE conversation_summaries SET app_data_dir='antigravity-cli' WHERE conversation_id=?", [&ids[0]]).unwrap();
            }
            "mirror-busy" => {
                replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap();
            }
            "mirror-status" => {
                replica.execute("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id=?", [&ids[1]]).unwrap();
            }
            "owner-unknown" => {
                owner
                    .execute(
                        "UPDATE conversation_summaries SET status='' WHERE conversation_id=?",
                        [&ids[1]],
                    )
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "{case}: {prepared}");
        assert_eq!(prepared["changed"], false);
        if matches!(case, "mirror-busy" | "mirror-status" | "owner-unknown") {
            let discovered =
                session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
            assert_eq!(discovered["ok"], true, "{case}: {discovered}");
            assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]));
        }
        assert!(
            root.join("antigravity/conversations")
                .join(format!("{}.db", ids[0]))
                .exists()
        );
    }
}

#[test]
fn permanent_deletion_replica_activity_is_rechecked_before_any_mutation() {
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let replica = permanent_agy_replica(&root, "antigravity", "antigravity-cli");
    replica
        .execute(
            "UPDATE conversation_summaries SET status='',step_count=99",
            [],
        )
        .unwrap();
    let prepared =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    replica
        .execute(
            "UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?",
            [&ids[1]],
        )
        .unwrap();
    let before = std::fs::read(root.join("antigravity/jetbox_summaries_proto.pb")).unwrap();
    let deleted =
        session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
    assert_eq!(deleted["ok"], false, "{deleted}");
    assert_eq!(deleted["changed"], false);
    assert_eq!(
        std::fs::read(root.join("antigravity/jetbox_summaries_proto.pb")).unwrap(),
        before
    );
    assert!(
        root.join("antigravity/conversations")
            .join(format!("{}.db", ids[0]))
            .exists()
    );
}

#[test]
fn permanent_deletion_removes_native_tree_and_preserves_unrelated_data() {
    for product in ["antigravity-cli", "antigravity", "antigravity-ide"] {
        let (temp, root, ids) = permanent_agy_fixture(product);
        let data = root.join(product);
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"].as_array().unwrap().len(), 2);
        let deleted =
            session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        let checked =
            session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
        assert_eq!(checked["deleted"], true, "{checked}");
        for id in &ids[..2] {
            assert!(!data.join("conversations").join(format!("{id}.db")).exists());
            assert!(!data.join("brain").join(id).exists());
        }
        assert_eq!(
            std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap(),
            permanent_proto_entry(&ids[2])
        );
        assert!(
            data.join("conversations")
                .join(format!("{}.db", ids[2]))
                .exists()
        );
        let cache: Value = serde_json::from_slice(
            &std::fs::read(data.join("cache/conversation_metadata.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(cache["version"], 7);
        assert_eq!(cache["conversations"].as_object().unwrap().len(), 1);
        assert_eq!(
            cache["conversations"][&ids[2]]["summary"]["Title"],
            "保留原字段"
        );
        assert_eq!(
            std::fs::read(temp.path().join("workspace/keep.txt")).unwrap(),
            b"project unchanged"
        );
        // 其他存活 agy 进程可能将已删会话的幽灵摘要写回共享 proto / 摘要库；实体数据已清空时核对仍须通过，
        // 但只要任一实体路径（对话 .db / brain / 注释）残留则必须核对失败。
        std::fs::write(
            data.join("jetbox_summaries_proto.pb"),
            permanent_proto_entry(&ids[0]),
        )
        .unwrap();
        assert_eq!(
            session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}))
                ["deleted"],
            true
        );
        std::fs::write(
            data.join("conversations").join(format!("{}.db", ids[0])),
            b"leftover",
        )
        .unwrap();
        let residual =
            session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
        assert_eq!(residual["deleted"], false);
        assert_eq!(
            residual["remainingPath"],
            json!(format!("{product}/conversations/{}.db", ids[0]))
        );
    }
}

#[test]
fn permanent_deletion_rejects_busy_children_changed_files_and_invalid_scope() {
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let data = root.join("antigravity");
    let db = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    db.execute(
        "UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?",
        [&ids[1]],
    )
    .unwrap();
    assert_eq!(
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["ok"],
        false
    );
    let discovery =
        session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovery["ok"], true);
    assert_eq!(discovery["plan"]["busyIds"], json!([ids[1]]));
    let blocked =
        session_deletion::agy::call(&root, json!({"action":"delete","plan":discovery["plan"]}));
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["changed"], false);
    db.execute("UPDATE conversation_summaries SET not_fully_idle=0", [])
        .unwrap();
    drop(db);
    let plan =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"]
            .clone();
    let changed = data.join("brain").join(&ids[1]).join("transcript.jsonl");
    std::fs::write(&changed, b"new child activity").unwrap();
    let reply = session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}));
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["changed"], false);
    assert!(
        data.join("conversations")
            .join(format!("{}.db", ids[0]))
            .exists()
    );
    let mut plan =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"]
            .clone();
    plan["paths"] = json!(["../workspace/keep.txt"]);
    assert_eq!(
        session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}))["ok"],
        false
    );
    std::fs::write(data.join("jetbox_summaries_proto.pb"), [0xff, 0xff]).unwrap();
    assert_eq!(
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["ok"],
        false
    );
}

#[cfg(windows)]
#[test]
fn permanent_deletion_holds_windows_handles_before_any_history_mutation() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let data = root.join("antigravity");
    let plan =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"]
            .clone();
    let before = std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap();
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(data.join("conversations").join(format!("{}.db", ids[1])))
        .unwrap();
    let result = session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}));
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["changed"], false);
    assert_eq!(
        std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap(),
        before
    );
    drop(held);
    assert_eq!(
        session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}))["ok"],
        true
    );
}

fn write_agy_steps_db(path: &std::path::Path, statuses: &[Option<i64>], wal_mode: bool) {
    let _ = std::fs::remove_file(path);
    let db = rusqlite::Connection::open(path).unwrap();
    if wal_mode {
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
    }
    db.execute_batch("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER)")
        .unwrap();
    for (idx, status) in statuses.iter().enumerate() {
        db.execute(
            "INSERT INTO steps (idx, status) VALUES (?, ?)",
            rusqlite::params![idx as i64, status],
        )
        .unwrap();
    }
}

#[test]
fn permanent_deletion_empty_owner_status_accepts_verified_terminal_sqlite_db() {
    let temp = tempfile::tempdir().unwrap();
    // 路径包含空格与 #，验证 SQLite URI 编码与 WAL 只读零副作用。
    let root = temp.path().join("gemini #1");
    let data = root.join("antigravity-cli");
    std::fs::create_dir_all(data.join("conversations")).unwrap();
    std::fs::create_dir_all(data.join("annotations")).unwrap();
    std::fs::create_dir_all(data.join("cache")).unwrap();
    let ids = [
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::new_v4().to_string(),
    ];
    let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    summary
        .execute_batch(
            "CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
            status TEXT,step_count INTEGER,app_data_dir TEXT)",
        )
        .unwrap();
    let mut cache = json!({"version":7,"conversations":{}});
    let mut proto = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        summary
            .execute(
                "INSERT INTO conversation_summaries VALUES (?,?,0,'',6,'antigravity-cli')",
                rusqlite::params![id, if index == 1 { ids[0].as_str() } else { "" }],
            )
            .unwrap();
        let db_path = data.join("conversations").join(format!("{id}.db"));
        write_agy_steps_db(
            &db_path,
            &[Some(3), Some(4), Some(5), Some(6), Some(7), Some(12)],
            true,
        );
        let brain = data.join("brain").join(id);
        std::fs::create_dir_all(&brain).unwrap();
        std::fs::write(brain.join("transcript.jsonl"), format!("message {id}")).unwrap();
        std::fs::write(data.join("annotations").join(format!("{id}.pbtxt")), id).unwrap();
        cache["conversations"][id] = json!({"summary":{"ID":id,"NumSteps":6}});
        proto.extend(permanent_proto_entry(id));
    }
    drop(summary);
    std::fs::write(data.join("jetbox_summaries_proto.pb"), proto).unwrap();
    std::fs::write(
        data.join("cache/conversation_metadata.json"),
        serde_json::to_vec(&cache).unwrap(),
    )
    .unwrap();

    let conv_dir = data.join("conversations");
    let discovered =
        session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovered["ok"], true, "{discovered}");
    assert_eq!(discovered["plan"]["busyIds"], json!([]));
    // WAL 只读核验不得在原目录残留新建的 -wal / -shm 文件。
    assert!(!conv_dir.join(format!("{}.db-shm", ids[0])).exists());
    assert!(!conv_dir.join(format!("{}.db-wal", ids[0])).exists());

    let prepared =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    let deleted =
        session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
    assert_eq!(deleted["ok"], true, "{deleted}");
    let checked =
        session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
    assert_eq!(checked["deleted"], true, "{checked}");
    assert!(conv_dir.join(format!("{}.db", ids[2])).exists());
}

#[test]
fn permanent_deletion_empty_owner_status_rejects_active_steps_wal_locks_and_invalid_dbs() {
    for bad_status in [
        Some(0),
        Some(1),
        Some(2),
        Some(8),
        Some(9),
        Some(11),
        Some(99),
        None,
    ] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary
            .execute("UPDATE conversation_summaries SET status=''", [])
            .unwrap();
        drop(summary);
        write_agy_steps_db(
            &data.join("conversations").join(format!("{}.db", ids[0])),
            &[Some(3)],
            true,
        );
        write_agy_steps_db(
            &data.join("conversations").join(format!("{}.db", ids[1])),
            &[Some(3), bad_status],
            true,
        );
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "status={bad_status:?}: {prepared}");
        assert_eq!(prepared["changed"], false);
        let discovered =
            session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
        assert_eq!(discovered["ok"], true);
        assert_eq!(
            discovered["plan"]["busyIds"],
            json!([ids[1]]),
            "status={bad_status:?}"
        );
    }

    // 未 checkpoint 的 -wal 中含非终态步骤时必须拦截，且不污染原目录。
    {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary
            .execute("UPDATE conversation_summaries SET status=''", [])
            .unwrap();
        drop(summary);
        write_agy_steps_db(
            &data.join("conversations").join(format!("{}.db", ids[0])),
            &[Some(3)],
            true,
        );
        let wal_src = tempfile::tempdir().unwrap();
        let src_db = wal_src.path().join("child.db");
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute_batch("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER); INSERT INTO steps VALUES (0, 3);").unwrap();
        conn.execute("INSERT INTO steps VALUES (1, 2)", []).unwrap();
        let dst_db = data.join("conversations").join(format!("{}.db", ids[1]));
        let dst_wal = data
            .join("conversations")
            .join(format!("{}.db-wal", ids[1]));
        std::fs::copy(&src_db, &dst_db).unwrap();
        std::fs::copy(wal_src.path().join("child.db-wal"), &dst_wal).unwrap();
        drop(conn);
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(
            prepared["ok"], false,
            "wal non-terminal should fail: {prepared}"
        );
        assert!(
            !data
                .join("conversations")
                .join(format!("{}.db-shm", ids[1]))
                .exists()
        );
    }

    // 空 steps 表、仅 .pb 文件、副本忙碌、presence 锁占用均必须拒绝。
    for case in ["empty-steps", "pb-only", "replica-busy", "presence-lock"] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary
            .execute("UPDATE conversation_summaries SET status=''", [])
            .unwrap();
        drop(summary);
        write_agy_steps_db(
            &data.join("conversations").join(format!("{}.db", ids[0])),
            &[Some(3)],
            true,
        );
        write_agy_steps_db(
            &data.join("conversations").join(format!("{}.db", ids[1])),
            &[Some(3)],
            true,
        );
        let mut _held_lock = None;
        match case {
            "empty-steps" => write_agy_steps_db(
                &data.join("conversations").join(format!("{}.db", ids[1])),
                &[],
                true,
            ),
            "pb-only" => {
                std::fs::remove_file(data.join("conversations").join(format!("{}.db", ids[1])))
                    .unwrap();
                std::fs::write(
                    data.join("conversations").join(format!("{}.pb", ids[1])),
                    b"legacy",
                )
                .unwrap();
            }
            "replica-busy" => {
                let replica = permanent_agy_replica(&root, "antigravity-cli", "antigravity");
                replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap();
            }
            "presence-lock" => {
                let presence_dir = data.join("presence");
                std::fs::create_dir_all(&presence_dir).unwrap();
                let lock_path = presence_dir.join(format!("{}.lock", ids[1]));
                let lock_file = std::fs::OpenOptions::new()
                    .create(true)
                    .read(true)
                    .write(true)
                    .open(&lock_path)
                    .unwrap();
                fs2::FileExt::try_lock_exclusive(&lock_file).unwrap();
                _held_lock = Some(lock_file);
            }
            _ => unreachable!(),
        }
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "{case}: {prepared}");
        let discovered =
            session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
        assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]), "{case}");
    }
}

#[cfg(windows)]
#[test]
fn permanent_deletion_empty_owner_status_detects_open_windows_db_handle() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
    let data = root.join("antigravity-cli");
    let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    summary
        .execute("UPDATE conversation_summaries SET status=''", [])
        .unwrap();
    drop(summary);
    write_agy_steps_db(
        &data.join("conversations").join(format!("{}.db", ids[0])),
        &[Some(3)],
        true,
    );
    write_agy_steps_db(
        &data.join("conversations").join(format!("{}.db", ids[1])),
        &[Some(3)],
        true,
    );
    // 模拟外部 agy 进程以常规读写共享模式打开子会话 .db（对应运行中或外部打开的会话）。
    let held = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0x1 | 0x2)
        .open(data.join("conversations").join(format!("{}.db", ids[1])))
        .unwrap();
    let discovered =
        session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovered["ok"], true, "{discovered}");
    assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]));
    let prepared =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], false, "{prepared}");
    drop(held);
    let prepared =
        session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    assert_eq!(
        session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}))["ok"],
        true
    );
}

#[test]
fn permanent_deletion_journal_survives_restart_and_binds_original_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let native = uuid::Uuid::new_v4().to_string();
    let thread_id = format!("antigravity-{native}");
    let payload_hash =
        sha256_hex(&json!(["deleteThread", {"threadId":thread_id,"permanent":true}]).to_string());
    let mut record = session_deletion::Record {
        thread_id: thread_id.clone(),
        thread_ids: vec![thread_id.clone()],
        instance_id: "antigravity:local".into(),
        native_ids: vec![native.clone()],
        device_id: "owner".into(),
        request_id: Some("request".into()),
        state: "pending".into(),
        plan: json!({"ids":[native]}),
        environment: json!({}),
        payload_hash: payload_hash.clone(),
        deferred_at_ms: None,
        deferred_blocked_logged: false,
        root_native_ids: Vec::new(),
        deferred_step_counts: std::collections::BTreeMap::new(),
    };
    session_deletion::Store::new(temp.path(), "antigravity")
        .unwrap()
        .save(record.clone())
        .unwrap();
    let store = session_deletion::Store::new(temp.path(), "antigravity").unwrap();
    assert!(store.barrier("antigravity:local", &native).is_err());
    assert!(store.barrier("other-instance", &native).is_ok());
    assert_eq!(store.protected_receipts(), vec!["owner:request"]);
    let mut receipt = Receipt {
        device_id: "owner".into(),
        request_id: "request".into(),
        payload_hash,
        created_at_ms: 1,
        state: "unknown".into(),
        result: None,
        compacted: false,
    };
    assert!(store.receipt_record(&receipt).is_some());
    receipt.device_id = "other".into();
    assert!(store.receipt_record(&receipt).is_none());
    record.state = "deleted".into();
    store.save(record.clone()).unwrap();
    assert!(store.confirmed_thread(&thread_id));
    record.state = "cleaned".into();
    store.save(record).unwrap();
    assert!(store.protected_receipts().is_empty());
    assert!(store.barrier("antigravity:local", &native).is_err());
    crate::storage::test_write(
        temp.path(),
        crate::storage::Domain::AntigravityDeletions,
        br#"{"invalid":{}}"#,
    )
    .unwrap();
    assert!(session_deletion::Store::new(temp.path(), "antigravity").is_err());
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "显式 WSL 传输验收：只读核对独立 Claude 测试实例中缺失会话的清理计划"]
async fn permanent_deletion_native_wsl_transport() {
    // AGY-001 扩展规则：projects 可读且原生 jsonl 已缺失时，允许生成仅清理目标残留的计划。
    // 真实 WSL 验收只对随机不存在的 UUID 调用 prepare，核对范围且不得执行 delete。
    let native_id = uuid::Uuid::new_v4().to_string();
    let reply = session_deletion::wsl(
        claude::TEST_WSL_DISTRIBUTION,
        "elves-test",
        json!({"backend":"claude","action":"prepare","nativeId":native_id}),
    )
    .await
    .unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    let plan = &reply["plan"];
    assert_eq!(plan["backend"], "claude");
    assert_eq!(plan["ids"], json!([native_id]));
    assert_eq!(plan["busyIds"], json!([]));
    assert_eq!(plan["files"], json!({}));
    assert_eq!(plan["directories"], json!([]));
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "显式原生验收：仅在隔离目录创建测试会话并调用本机官方 agy CLI"]
async fn permanent_deletion_native_agy_end_to_end() {
    async fn connect(
        executable: &FsPath,
        root: &FsPath,
        project: &FsPath,
        product: &str,
    ) -> (
        Arc<antigravity::acp::AcpClient>,
        antigravity::acp::AcpChannels,
    ) {
        let mut cmd = crate::process::hidden_tokio_command(executable);
        cmd.args([
            "acp",
            "--disable-telemetry",
            "--include-default-customizations=false",
            "--gemini-dir",
        ])
        .arg(root)
        .args(["--app-data-dir", product])
        .current_dir(project)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
        let pair = antigravity::acp::AcpClient::spawn_command(cmd)
            .await
            .unwrap();
        pair.0.initialize().await.unwrap();
        pair
    }
    let executable =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("agy/bin/agy.exe");
    assert!(executable.is_file());
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("permanent-native-")
        .tempdir_in(parent)
        .unwrap();
    for product in ["antigravity-cli", "antigravity"] {
        let root = temp.path().join(product).join("gemini");
        let project = temp.path().join(product).join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("keep.txt"), b"preserve").unwrap();
        let (client, _channels) = connect(&executable, &root, &project, product).await;
        let target = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let prompt = vec![
            json!({"type":"text","text":"这是会话删除的隔离验收。只回复 DELETE_TEST_OK 后结束，不调用工具或修改文件。"}),
        ];
        tokio::time::timeout(
            Duration::from_secs(60),
            client.session_prompt(&target, prompt),
        )
        .await
        .unwrap()
        .unwrap();
        let control = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let observed =
            session_deletion::agy::call(&root, json!({"action":"discover","nativeId":target}));
        assert_eq!(observed["ok"], true, "{observed}");
        assert!(
            observed["plan"]["ids"]
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == &target)
        );
        client.session_close(&target).await.unwrap();
        client.session_close(&control).await.unwrap();
        client.close_idle_for_deletion().await.unwrap();
        let prepared =
            session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":target}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        let reply =
            session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(reply["ok"], true, "{reply}");
        for _ in 0..2 {
            let (fresh, _channels) = connect(&executable, &root, &project, product).await;
            let rows = fresh
                .request_with_timeout("session/list", json!({}), Some(Duration::from_secs(20)))
                .await
                .unwrap();
            assert!(
                rows["sessions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|row| row["sessionId"] != target)
            );
            let failure = fresh
                .session_load(&target, project.to_str().unwrap(), None)
                .await
                .unwrap_err();
            assert!(
                failure.to_string().contains("Session not found"),
                "{failure}"
            );
            fresh
                .session_load(&control, project.to_str().unwrap(), None)
                .await
                .unwrap();
            fresh.close_idle_for_deletion().await.unwrap();
            assert_eq!(
                session_deletion::agy::call(
                    &root,
                    json!({"action":"verify","plan":prepared["plan"]})
                )["deleted"],
                true
            );
        }
        assert_eq!(
            std::fs::read(project.join("keep.txt")).unwrap(),
            b"preserve"
        );
    }
}

#[tokio::test]
async fn harness_delete_receipt_confirms_success_and_replays_without_deleting_again() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let delete = || {
        controller.execute(
            authorization.device.clone(),
            "delete-service".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
    };
    let first = delete().await.unwrap();
    assert_eq!(first["state"], "completed");
    assert_eq!(first["result"]["ok"], true);
    assert_eq!(first["result"]["threadId"], id);
    assert_eq!(first["result"]["deleted"], true);
    assert_eq!(first["result"]["status"], "local_deleted");
    assert_eq!(delete().await.unwrap(), first);
    // 回执先追加到日志、定期合并进主存档；按重启后的加载方式读取磁盘上的回执。
    let persisted = receipts::persisted(directory.path());
    let key = format!("{}:delete-service", authorization.device.id);
    assert_eq!(persisted[&key]["result"]["deleted"], true);
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        requests
            .lines()
            .filter(
                |line| serde_json::from_str::<Value>(line).unwrap()["method"] == "thread/delete"
            )
            .count(),
        1
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_failure_is_not_upgraded_to_success() {
    let (_directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"reject-delete"}),
            &authorization,
        )
        .await
        .unwrap();
    let receipt = controller
        .execute(
            authorization.device.clone(),
            "delete-rejected".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "unknown");
    assert_ne!(receipt["result"]["deleted"], true);
    assert_eq!(receipt["result"]["outcomeUnknown"], true);
    let message = receipt["result"]["message"].as_str().unwrap();
    assert!(message.contains("删除结果尚未确认"));
    assert!(message.contains("fixture deletion rejected"));
    assert!(!message.contains("发送"));
    let thread = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(thread["thread"]["id"], id);
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_unloaded_thread_uses_only_app_server_and_keeps_rejection_receipt() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    // 导入一条由其他客户端创建、从未在本服务 resume 的主会话，覆盖旧 owner IPC 误路由。
    controller
        .engines
        .codex()
        .seed_test_subagents(json!({"rows":[{
            "id":id,"name":"busy-delete","cwd":directory.path(),
            "ephemeral":false,"forkedFromId":null,"threadSource":"user","source":"vscode",
            "status":{"type":"idle"},"turns":[],"createdAt":1,"updatedAt":1
        }]}))
        .await
        .unwrap();
    let delete = |request_id: &str| {
        controller.execute(
            authorization.device.clone(),
            request_id.to_owned(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
    };
    let rejected = delete("delete-owned").await.unwrap();
    assert_eq!(rejected["state"], "failed");
    assert_eq!(rejected["result"]["code"], 409);
    assert_eq!(rejected["result"]["notSent"], true);
    assert_eq!(
        rejected["result"]["message"],
        "该会话由其他 Codex 持有，当前无法删除。"
    );
    assert_eq!(delete("delete-owned").await.unwrap(), rejected);
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1,
        "核对原拒绝回执不能重复派发删除"
    );
    // 模拟持有者释放；只允许用户使用新的请求标识明确再次删除，旧失败回执保持原样。
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"released"}),
            &authorization,
        )
        .await
        .unwrap();
    let completed = delete("delete-released").await.unwrap();
    assert_eq!(completed["state"], "completed");
    assert_eq!(completed["result"]["deleted"], true);
    assert_eq!(delete("delete-owned").await.unwrap(), rejected);
    let audit = controller.engines.codex().audit.snapshot();
    let records: Vec<_> = audit["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|record| record["action"] == "deleteThread")
        .collect();
    assert_eq!(records.len(), 2);
    for record in records {
        assert_eq!(record["transports"], json!(["app-server-stdio"]));
    }
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        2
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

async fn deletion_fixture() -> (tempfile::TempDir, HarnessAuthorization, String) {
    let (directory, authorization) = harness_fixture().await;
    let created = authorization
        .controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"ready"}),
            &authorization,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    (
        directory,
        authorization,
        created["threadId"].as_str().unwrap().to_owned(),
    )
}

#[tokio::test]
async fn harness_delete_parent_closes_idle_service_sides() {
    let (directory, authorization, parent) = deletion_fixture().await;
    let controller = &authorization.controller;
    let mut sides = Vec::new();
    for _ in 0..2 {
        let created = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap();
        sides.push(created["threadId"].as_str().unwrap().to_owned());
    }
    let receipt = controller
        .execute(
            authorization.device.clone(),
            "delete-parent-with-sides".into(),
            "deleteThread".into(),
            json!({"threadId":parent}),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["deleted"], true);
    assert_eq!(receipt["result"]["threadId"], parent);
    for side in &sides {
        let error = controller
            .call_authorized("thread", json!({"threadId":side}), &authorization)
            .await
            .unwrap_err();
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().status_code(), 410);
    }

    let requests = harness_engine_requests(directory.path());
    let deleted = requests
        .iter()
        .position(|frame| frame["method"] == "thread/delete")
        .unwrap();
    for side in &sides {
        let closed = requests
            .iter()
            .position(|frame| {
                frame["method"] == "thread/unsubscribe" && frame["params"]["threadId"] == *side
            })
            .unwrap();
        assert!(closed < deleted, "侧边必须先于主会话完成原生关闭");
    }
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_running_side_is_rejected_until_explicitly_stopped() {
    let (directory, authorization, parent) = deletion_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let side = created["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":side,"prompt":"wait running side",
                "clientUserMessageId":"running-side-delete-block"}),
            &authorization,
        )
        .await
        .unwrap();
    let delete = |request_id: &str| {
        controller.execute(
            authorization.device.clone(),
            request_id.into(),
            "deleteThread".into(),
            json!({"threadId":parent}),
        )
    };

    let rejected = delete("delete-running-side-rejected").await.unwrap();
    assert_eq!(rejected["state"], "failed");
    assert_eq!(rejected["result"]["code"], 409);
    assert_eq!(rejected["result"]["notSent"], true);
    assert_eq!(rejected["result"]["message"], "侧边会话执行中，无法删除");
    assert!(
        harness_engine_requests(directory.path())
            .iter()
            .all(|frame| {
                !matches!(
                    frame["method"].as_str(),
                    Some("thread/delete" | "thread/unsubscribe" | "turn/interrupt")
                )
            })
    );
    let retained = controller
        .call_authorized("thread", json!({"threadId":side}), &authorization)
        .await
        .unwrap();
    assert_eq!(retained["thread"]["sideThreadClosed"], false);

    controller
        .call_authorized("stop", json!({"threadId":side}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let completed = delete("delete-running-side-after-stop").await.unwrap();
    assert_eq!(completed["state"], "completed");
    assert_eq!(completed["result"]["deleted"], true);
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| {
                frame["method"] == "turn/interrupt" && frame["params"]["threadId"] == side
            })
            .count(),
        1,
        "只有用户显式停止侧边才允许发送中断"
    );
    assert_eq!(
        requests
            .iter()
            .filter(|frame| {
                frame["method"] == "thread/unsubscribe" && frame["params"]["threadId"] == side
            })
            .count(),
        1
    );
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_side_close_failure_keeps_parent_and_allows_retry() {
    let (directory, authorization, parent) = deletion_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let side = created["threadId"].as_str().unwrap().to_owned();
    let policy = directory.path().join("side-policy.json");
    std::fs::write(&policy, json!({"unsubscribeError":-32600}).to_string()).unwrap();
    let failed = controller
        .execute(
            authorization.device.clone(),
            "delete-side-close-failure".into(),
            "deleteThread".into(),
            json!({"threadId":parent}),
        )
        .await
        .unwrap();
    assert_eq!(failed["state"], "failed");
    assert_eq!(failed["result"]["notSent"], true);
    assert!(
        failed["result"]["message"]
            .as_str()
            .unwrap()
            .contains("主会话未删除")
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/delete")
    );
    let retained = controller
        .call_authorized("thread", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(retained["thread"]["id"], parent);

    std::fs::remove_file(&policy).unwrap();
    let completed = controller
        .execute(
            authorization.device.clone(),
            "delete-side-close-retry".into(),
            "deleteThread".into(),
            json!({"threadId":parent}),
        )
        .await
        .unwrap();
    assert_eq!(completed["state"], "completed");
    assert_eq!(completed["result"]["deleted"], true);
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| {
                frame["method"] == "thread/unsubscribe" && frame["params"]["threadId"] == side
            })
            .count(),
        2
    );
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller
        .engines
        .codex()
        .enabled
        .store(false, Ordering::Release);
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_concurrent_new_requests_delete_once_and_never_resume() {
    let (directory, authorization, id) = deletion_fixture().await;
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"delayMs":150,"notification":true}"#,
    )
    .unwrap();
    let controller = &authorization.controller;
    let remove = |request: &str| {
        controller.execute(
            authorization.device.clone(),
            request.into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
    };
    let (first, second) = tokio::join!(remove("delete-first"), remove("delete-second"));
    assert_eq!(first.unwrap()["result"]["deleted"], true);
    assert_eq!(second.unwrap()["result"]["deleted"], true);
    let writes = harness_engine_requests(directory.path());
    assert_eq!(
        writes
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    assert!(!writes.iter().any(|frame| matches!(
        frame["method"].as_str(),
        Some("thread/resume" | "thread/unsubscribe")
    )));
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_unknown_blocks_new_ids_writes_and_survives_restart() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"error":{"code":-32603,"message":"lost deletion result"}}"#,
    )
    .unwrap();
    let first = controller
        .execute(
            authorization.device.clone(),
            "delete-unknown".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(first["state"], "unknown");
    let mut other_device = authorization.device.clone();
    other_device.id = "delete-other-device".into();
    controller
        .auth
        .lock_state()
        .await
        .devices
        .push(other_device.clone());
    let second = controller
        .execute(
            other_device,
            "delete-new".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(second["state"], "failed");
    assert_eq!(second["result"]["notSent"], true);
    let before = harness_engine_requests(directory.path()).len();
    for action in [
        "send",
        "rename",
        "compact",
        "pinThread",
        "setFast",
        "createSideThread",
        "setPermissions",
    ] {
        assert!(
            controller
                .call_authorized(
                    action,
                    json!({"threadId":id,"title":"changed","prompt":"do not send","enabled":true}),
                    &authorization
                )
                .await
                .is_err(),
            "{action}"
        );
    }
    assert_eq!(harness_engine_requests(directory.path()).len(), before);
    let reopened = codex::CodexHarness::new(directory.path()).unwrap();
    let rejected = reopened
        .call("deleteThread", json!({"threadId":id}), Some(&authorization))
        .await
        .unwrap_err();
    assert!(rejected.to_string().contains("尚未确认"));
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_busy_and_preflight_failures_never_dispatch_delete() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait","clientUserMessageId":"wait-delete"}),
            &authorization,
        )
        .await
        .unwrap();
    let busy = controller
        .execute(
            authorization.device.clone(),
            "delete-running".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(busy["state"], "failed");
    assert_eq!(busy["result"]["notSent"], true);
    assert!(
        busy["result"]["message"]
            .as_str()
            .unwrap()
            .contains("本次未删除")
    );
    let missing = controller
        .execute(
            authorization.device.clone(),
            "delete-missing".into(),
            "deleteThread".into(),
            json!({"threadId":uuid::Uuid::new_v4().to_string()}),
        )
        .await
        .unwrap();
    assert_eq!(missing["state"], "failed");
    assert_eq!(missing["result"]["notSent"], true);
    assert!(
        missing["result"]["message"]
            .as_str()
            .unwrap()
            .contains("删除前校验失败")
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| matches!(
                frame["method"].as_str(),
                Some("thread/delete" | "thread/unsubscribe" | "turn/interrupt")
            ))
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_accepts_thread_left_in_system_error() {
    // 用户要求（2026-11-21）：上游或引擎报错后原生状态为 systemError 的会话已不在执行，必须能删除，
    // 不能一直提示“执行状态未确认”。
    let (_directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"nativeStatus":{"type":"systemError"}}))
        .await
        .unwrap();
    let deleted = controller
        .execute(
            authorization.device.clone(),
            "delete-system-error".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(deleted["state"], "completed", "{deleted}");
    assert_eq!(deleted["result"]["deleted"], true, "{deleted}");
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_native_success_survives_cleanup_failure_and_clears_only_target() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    let control = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"control"}),
            &authorization,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"blockStore":true}"#,
    )
    .unwrap();
    let first = controller
        .execute(
            authorization.device.clone(),
            "delete-cleanup".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(first["state"], "completed");
    assert_eq!(first["result"]["deleted"], true);
    assert_eq!(first["result"]["status"], "partial");
    // 只恢复隔离引擎故意阻塞的空目录；随后重复请求仅重做本地清理，不重放原生删除。
    std::fs::remove_file(directory.path().join("test-storage-codex.blocked")).unwrap();
    // 模拟清理失败后重启：磁盘仍是 pending，但独立成功回执可证明原生删除已完成。
    let original = controller.auth.lock_state().await.receipts
        [&format!("{}:delete-cleanup", authorization.device.id)]
        .clone();
    let receipt_directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        receipt_directory.path(),
        crate::storage::Domain::Codex,
        crate::storage::test_bytes(directory.path(), crate::storage::Domain::Codex),
    )
    .unwrap();
    let query_reopened = codex::CodexHarness::new(receipt_directory.path()).unwrap();
    assert!(
        query_reopened
            .protected_delete_receipts()
            .await
            .contains(&format!("{}:delete-cleanup", authorization.device.id))
    );
    let recovered = query_reopened
        .recover_delete_receipt(&original, receipt_value(&original))
        .await;
    assert_eq!(recovered["state"], "completed");
    assert_eq!(recovered["result"]["status"], "local_deleted");
    let reopened = codex::CodexHarness::new(directory.path()).unwrap();
    reopened.attach(Arc::downgrade(controller));
    assert_eq!(
        reopened
            .call("deleteThread", json!({"threadId":id}), Some(&authorization))
            .await
            .unwrap()["deleted"],
        true
    );
    // 查询原成功回执同样只能补本地清理，不启动原生引擎。
    let restored = reopened
        .recover_delete_receipt(&original, receipt_value(&original))
        .await;
    assert_eq!(restored["state"], "completed");
    assert_eq!(restored["result"]["deleted"], true);
    let again = controller
        .execute(
            authorization.device.clone(),
            "delete-cleanup-new".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(again["result"]["status"], "local_deleted");
    let state: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(state["settings"].get(&id).is_none());
    assert!(state["threadDevices"].get(&id).is_none());
    assert!(
        !state["sent"]
            .as_object()
            .unwrap()
            .keys()
            .any(|key| key.starts_with(&format!("{id}:")))
    );
    assert_eq!(state["deletions"][&id]["state"], "deleted");
    assert!(
        state["settings"]
            .get(control["threadId"].as_str().unwrap())
            .is_some()
    );
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_late_native_confirmation_recovers_only_original_receipt() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"malformed":true}"#,
    )
    .unwrap();
    let remove = || {
        controller.execute(
            authorization.device.clone(),
            "delete-late".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
    };
    assert_eq!(remove().await.unwrap()["state"], "unknown");
    controller
        .engines
        .codex()
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"thread/deleted","params":{"threadId":id}}
        ]}))
        .await
        .unwrap();
    let recovered = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let receipt = remove().await.unwrap();
            if receipt["state"] == "completed" {
                break receipt;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(recovered["result"]["deleted"], true);
    let original = controller.auth.lock_state().await.receipts
        [&format!("{}:delete-late", authorization.device.id)]
        .clone();
    for changed_field in ["device", "request", "operation"] {
        let mut altered = original.clone();
        match changed_field {
            "device" => altered.device_id = "unrelated-device".into(),
            "request" => altered.request_id = "unrelated-request".into(),
            _ => altered.payload_hash = sha256_hex(&json!(["rename", {"threadId":id}]).to_string()),
        }
        let value = receipt_value(&altered);
        assert_eq!(
            controller
                .engines
                .codex()
                .recover_delete_receipt(&altered, value)
                .await["state"],
            "unknown"
        );
    }
    controller.engines.codex().seed_test_history(json!({"threadId":id,"events":[
        {"method":"thread/started","params":{"thread":{"id":id,"ephemeral":false,"source":"appServer","threadSource":"user","cwd":directory.path()}}},
        {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"active"}}}
    ]})).await.unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert!(
        !sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == id)
    );
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    let reopened = codex::CodexHarness::new(directory.path()).unwrap();
    assert_eq!(
        reopened
            .call("deleteThread", json!({"threadId":id}), Some(&authorization))
            .await
            .unwrap()["deleted"],
        true
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_unsupported_is_known_failure_but_descendant_errors_are_unknown() {
    for (engine_code, message, expected_state) in [
        (-32601, "unknown method thread/delete", "failed"),
        (
            -32600,
            "thread descendant already has an active writer",
            "unknown",
        ),
    ] {
        let (directory, authorization, id) = deletion_fixture().await;
        std::fs::write(
            directory.path().join("delete-policy.json"),
            json!({"error":{"code":engine_code,"message":message}}).to_string(),
        )
        .unwrap();
        let controller = &authorization.controller;
        let result = controller
            .execute(
                authorization.device.clone(),
                "delete-error".into(),
                "deleteThread".into(),
                json!({"threadId":id}),
            )
            .await
            .unwrap();
        assert_eq!(result["state"], expected_state);
        assert_ne!(result["result"]["deleted"], true);
        controller.engines.codex().release().await;
    }
}

#[tokio::test]
async fn harness_delete_intent_persistence_failure_does_not_dispatch() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    let blocker =
        crate::storage::block_domain_for_tests(directory.path(), crate::storage::Domain::Codex);
    let result = controller
        .execute(
            authorization.device.clone(),
            "delete-no-storage".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(result["state"], "failed");
    assert_eq!(result["result"]["notSent"], true);
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/delete")
    );
    drop(blocker);
    assert_eq!(
        controller
            .execute(
                authorization.device.clone(),
                "delete-storage-restored".into(),
                "deleteThread".into(),
                json!({"threadId":id})
            )
            .await
            .unwrap()["result"]["deleted"],
        true
    );
    controller.engines.codex().release().await;
}

#[tokio::test]
async fn harness_delete_disconnect_retains_protection_without_reconnecting_to_delete() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("delete-policy.json"),
        r#"{"disconnect":true}"#,
    )
    .unwrap();
    let result = controller
        .execute(
            authorization.device.clone(),
            "delete-disconnect".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(result["state"], "unknown");
    let repeated = controller
        .execute(
            authorization.device.clone(),
            "delete-after-disconnect".into(),
            "deleteThread".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(repeated["state"], "failed");
    assert_eq!(repeated["result"]["notSent"], true);
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/delete")
            .count(),
        1
    );
    controller.engines.codex().release().await;
}

#[test]
fn service_legacy_delete_receipt_recovery_requires_exact_success_and_operation_identity() {
    let id = "01234567-89ab-4cde-8123-456789abcdef";
    let receipt = Receipt {
        device_id: "device".into(),
        request_id: "legacy-delete".into(),
        payload_hash: sha256_hex(&json!(["deleteThread", {"threadId":id}]).to_string()),
        created_at_ms: 1,
        state: "completed".into(),
        result: Some(json!({"ok":true,"threadId":id,"executionTransport":"app-server-stdio"})),
        compacted: false,
    };
    assert_eq!(receipt_value(&receipt)["result"]["deleted"], true);
    assert_eq!(receipt_value(&receipt)["result"]["status"], "local_deleted");
    assert!(
        receipt.result.as_ref().unwrap().get("deleted").is_none(),
        "保留原始持久化证据"
    );
    for state in ["pending", "unknown", "failed"] {
        let mut changed = receipt.clone();
        changed.state = state.into();
        assert!(receipt_value(&changed)["result"].get("deleted").is_none());
    }
    for result in [
        json!({"ok":false,"threadId":id,"executionTransport":"app-server-stdio"}),
        json!({"ok":true,"threadId":id,"executionTransport":"app-server-stdio","outcomeUnknown":true}),
        json!({"ok":true,"threadId":id,"executionTransport":"app-server-stdio","deleted":false}),
        json!({"ok":true,"threadId":id,"executionTransport":"app-server-stdio","status":"partial"}),
        json!({"ok":true,"threadId":id,"executionTransport":"desktop-ipc"}),
        json!({"ok":true,"threadId":"fedcba98-7654-4321-8abc-0123456789ab","executionTransport":"app-server-stdio"}),
    ] {
        let mut changed = receipt.clone();
        changed.result = Some(result);
        assert_ne!(receipt_value(&changed)["result"]["deleted"], true);
    }
    let mut renamed = receipt;
    renamed.payload_hash = sha256_hex(&json!(["rename", {"threadId":id}]).to_string());
    assert!(receipt_value(&renamed)["result"].get("deleted").is_none());
}
