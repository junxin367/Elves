use super::*;
use async_trait::async_trait;
use crate::http_api::*;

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
    let ids = [uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string()];
    let db = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    db.execute_batch("CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
            status TEXT,step_count INTEGER,app_data_dir TEXT)").unwrap();
    let mut cache = json!({"version":7,"conversations":{}});
    let mut proto = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        db.execute("INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,?)",
            rusqlite::params![id, if index == 1 { ids[0].as_str() } else { "" }, product]).unwrap();
        std::fs::write(data.join("conversations").join(format!("{id}.db")), format!("native history {id}")).unwrap();
        let brain = data.join("brain").join(id);
        std::fs::create_dir_all(&brain).unwrap();
        std::fs::write(brain.join("transcript.jsonl"), format!("message {id}")).unwrap();
        std::fs::write(data.join("annotations").join(format!("{id}.pbtxt")), id).unwrap();
        cache["conversations"][id] = json!({"summary":{"ID":id,"Title":"保留原字段"}});
        proto.extend(permanent_proto_entry(id));
    }
    std::fs::write(data.join("jetbox_summaries_proto.pb"), proto).unwrap();
    std::fs::write(data.join("cache/conversation_metadata.json"), serde_json::to_vec(&cache).unwrap()).unwrap();
    std::fs::create_dir_all(temp.path().join("workspace")).unwrap();
    std::fs::write(temp.path().join("workspace/keep.txt"), b"project unchanged").unwrap();
    (temp, root, ids)
}

fn permanent_agy_replica(root: &std::path::Path, owner: &str, mirror: &str) -> rusqlite::Connection {
    let target = root.join(mirror);
    std::fs::create_dir_all(&target).unwrap();
    std::fs::copy(root.join(owner).join("conversation_summaries.db"),
        target.join("conversation_summaries.db")).unwrap();
    rusqlite::Connection::open(target.join("conversation_summaries.db")).unwrap()
}

#[test]
fn permanent_deletion_replica_indexes_follow_owner_and_preserve_unrelated_rows() {
    for (owner, mirror) in [("antigravity", "antigravity-cli"), ("antigravity-cli", "antigravity")] {
        let (_temp, root, ids) = permanent_agy_fixture(owner);
        let replica = permanent_agy_replica(&root, owner, mirror);
        replica.execute("UPDATE conversation_summaries SET status='',step_count=step_count+100", []).unwrap();
        // 无关会话的副本关联不同，不能阻止本次目标；原生目标的实际数据仍只有一个所属目录。
        replica.execute("UPDATE conversation_summaries SET parent_conversation_id=?,not_fully_idle=1 WHERE conversation_id=?",
            rusqlite::params![uuid::Uuid::new_v4().to_string(), ids[2]]).unwrap();
        let before: (String, i64) = replica.query_row(
            "SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?",
            [&ids[2]], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"].as_array().unwrap().len(), 2);
        assert_eq!(prepared["plan"]["busyIds"], json!([]));
        let deleted = session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(replica.query_row("SELECT count(*) FROM conversation_summaries", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        let after: (String, i64) = replica.query_row(
            "SELECT parent_conversation_id,step_count FROM conversation_summaries WHERE conversation_id=?",
            [&ids[2]], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(after, before);
        assert!(root.join(owner).join("conversations").join(format!("{}.db", ids[2])).exists());
    }
}

#[test]
fn permanent_deletion_replica_indexes_keep_relation_ownership_and_activity_guards() {
    for case in ["parent", "missing-owner", "multiple-owners", "owner-source", "mirror-busy", "mirror-status", "owner-unknown"] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity");
        let replica = permanent_agy_replica(&root, "antigravity", "antigravity-cli");
        let owner = rusqlite::Connection::open(root.join("antigravity/conversation_summaries.db")).unwrap();
        match case {
            "parent" => { replica.execute("UPDATE conversation_summaries SET parent_conversation_id=? WHERE conversation_id=?",
                rusqlite::params![uuid::Uuid::new_v4().to_string(), ids[1]]).unwrap(); }
            "missing-owner" => { owner.execute("DELETE FROM conversation_summaries WHERE conversation_id=?", [&ids[0]]).unwrap(); }
            "multiple-owners" => {
                let path = root.join("antigravity-cli/conversations");
                std::fs::create_dir_all(&path).unwrap();
                std::fs::write(path.join(format!("{}.db", ids[0])), b"ambiguous").unwrap();
            }
            "owner-source" => { owner.execute("UPDATE conversation_summaries SET app_data_dir='antigravity-cli' WHERE conversation_id=?", [&ids[0]]).unwrap(); }
            "mirror-busy" => { replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap(); }
            "mirror-status" => { replica.execute("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_RUNNING' WHERE conversation_id=?", [&ids[1]]).unwrap(); }
            "owner-unknown" => { owner.execute("UPDATE conversation_summaries SET status='' WHERE conversation_id=?", [&ids[1]]).unwrap(); }
            _ => unreachable!(),
        }
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "{case}: {prepared}");
        assert_eq!(prepared["changed"], false);
        if matches!(case, "mirror-busy" | "mirror-status" | "owner-unknown") {
            let discovered = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
            assert_eq!(discovered["ok"], true, "{case}: {discovered}");
            assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]));
        }
        assert!(root.join("antigravity/conversations").join(format!("{}.db", ids[0])).exists());
    }
}

#[test]
fn permanent_deletion_replica_activity_is_rechecked_before_any_mutation() {
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let replica = permanent_agy_replica(&root, "antigravity", "antigravity-cli");
    replica.execute("UPDATE conversation_summaries SET status='',step_count=99", []).unwrap();
    let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap();
    let before = std::fs::read(root.join("antigravity/jetbox_summaries_proto.pb")).unwrap();
    let deleted = session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
    assert_eq!(deleted["ok"], false, "{deleted}");
    assert_eq!(deleted["changed"], false);
    assert_eq!(std::fs::read(root.join("antigravity/jetbox_summaries_proto.pb")).unwrap(), before);
    assert!(root.join("antigravity/conversations").join(format!("{}.db", ids[0])).exists());
}

#[test]
fn permanent_deletion_removes_native_tree_and_preserves_unrelated_data() {
    for product in ["antigravity-cli", "antigravity", "antigravity-ide"] {
        let (temp, root, ids) = permanent_agy_fixture(product);
        let data = root.join(product);
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"].as_array().unwrap().len(), 2);
        let deleted = session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        let checked = session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
        assert_eq!(checked["deleted"], true, "{checked}");
        for id in &ids[..2] {
            assert!(!data.join("conversations").join(format!("{id}.db")).exists());
            assert!(!data.join("brain").join(id).exists());
        }
        assert_eq!(std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap(), permanent_proto_entry(&ids[2]));
        assert!(data.join("conversations").join(format!("{}.db", ids[2])).exists());
        let cache: Value = serde_json::from_slice(&std::fs::read(data.join("cache/conversation_metadata.json")).unwrap()).unwrap();
        assert_eq!(cache["version"], 7);
        assert_eq!(cache["conversations"].as_object().unwrap().len(), 1);
        assert_eq!(cache["conversations"][&ids[2]]["summary"]["Title"], "保留原字段");
        assert_eq!(std::fs::read(temp.path().join("workspace/keep.txt")).unwrap(), b"project unchanged");
        // 其他存活 agy 进程可能将已删会话的幽灵摘要写回共享 proto / 摘要库；实体数据已清空时核对仍须通过，
        // 但只要任一实体路径（对话 .db / brain / 注释）残留则必须核对失败。
        std::fs::write(data.join("jetbox_summaries_proto.pb"), permanent_proto_entry(&ids[0])).unwrap();
        assert_eq!(session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"], true);
        std::fs::write(data.join("conversations").join(format!("{}.db", ids[0])), b"leftover").unwrap();
        let residual = session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
        assert_eq!(residual["deleted"], false);
        assert_eq!(residual["remainingPath"], json!(format!("{product}/conversations/{}.db", ids[0])));
    }
}

#[test]
fn permanent_deletion_rejects_busy_children_changed_files_and_invalid_scope() {
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let data = root.join("antigravity");
    let db = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    db.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap();
    assert_eq!(session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["ok"], false);
    let discovery = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovery["ok"], true);
    assert_eq!(discovery["plan"]["busyIds"], json!([ids[1]]));
    let blocked = session_deletion::agy::call(&root, json!({"action":"delete","plan":discovery["plan"]}));
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["changed"], false);
    db.execute("UPDATE conversation_summaries SET not_fully_idle=0", []).unwrap();
    drop(db);
    let plan = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"].clone();
    let changed = data.join("brain").join(&ids[1]).join("transcript.jsonl");
    std::fs::write(&changed, b"new child activity").unwrap();
    let reply = session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}));
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["changed"], false);
    assert!(data.join("conversations").join(format!("{}.db", ids[0])).exists());
    let mut plan = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"].clone();
    plan["paths"] = json!(["../workspace/keep.txt"]);
    assert_eq!(session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}))["ok"], false);
    std::fs::write(data.join("jetbox_summaries_proto.pb"), [0xff, 0xff]).unwrap();
    assert_eq!(session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["ok"], false);
}

#[cfg(windows)]
#[test]
fn permanent_deletion_holds_windows_handles_before_any_history_mutation() {
    use std::os::windows::fs::OpenOptionsExt;
    let (_temp, root, ids) = permanent_agy_fixture("antigravity");
    let data = root.join("antigravity");
    let plan = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}))["plan"].clone();
    let before = std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap();
    let held = std::fs::OpenOptions::new().read(true).share_mode(0)
        .open(data.join("conversations").join(format!("{}.db", ids[1]))).unwrap();
    let result = session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}));
    assert_eq!(result["ok"], false, "{result}");
    assert_eq!(result["changed"], false);
    assert_eq!(std::fs::read(data.join("jetbox_summaries_proto.pb")).unwrap(), before);
    drop(held);
    assert_eq!(session_deletion::agy::call(&root, json!({"action":"delete","plan":plan}))["ok"], true);
}

fn write_agy_steps_db(path: &std::path::Path, statuses: &[Option<i64>], wal_mode: bool) {
    let _ = std::fs::remove_file(path);
    let db = rusqlite::Connection::open(path).unwrap();
    if wal_mode {
        db.pragma_update(None, "journal_mode", "WAL").unwrap();
    }
    db.execute_batch("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER)").unwrap();
    for (idx, status) in statuses.iter().enumerate() {
        db.execute("INSERT INTO steps (idx, status) VALUES (?, ?)", rusqlite::params![idx as i64, status]).unwrap();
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
    let ids = [uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string()];
    let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
    summary.execute_batch("CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,not_fully_idle INTEGER,
            status TEXT,step_count INTEGER,app_data_dir TEXT)").unwrap();
    let mut cache = json!({"version":7,"conversations":{}});
    let mut proto = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        summary.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,0,'',6,'antigravity-cli')",
            rusqlite::params![id, if index == 1 { ids[0].as_str() } else { "" }],
        ).unwrap();
        let db_path = data.join("conversations").join(format!("{id}.db"));
        write_agy_steps_db(&db_path, &[Some(3), Some(4), Some(5), Some(6), Some(7), Some(12)], true);
        let brain = data.join("brain").join(id);
        std::fs::create_dir_all(&brain).unwrap();
        std::fs::write(brain.join("transcript.jsonl"), format!("message {id}")).unwrap();
        std::fs::write(data.join("annotations").join(format!("{id}.pbtxt")), id).unwrap();
        cache["conversations"][id] = json!({"summary":{"ID":id,"NumSteps":6}});
        proto.extend(permanent_proto_entry(id));
    }
    drop(summary);
    std::fs::write(data.join("jetbox_summaries_proto.pb"), proto).unwrap();
    std::fs::write(data.join("cache/conversation_metadata.json"), serde_json::to_vec(&cache).unwrap()).unwrap();

    let conv_dir = data.join("conversations");
    let discovered = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovered["ok"], true, "{discovered}");
    assert_eq!(discovered["plan"]["busyIds"], json!([]));
    // WAL 只读核验不得在原目录残留新建的 -wal / -shm 文件。
    assert!(!conv_dir.join(format!("{}.db-shm", ids[0])).exists());
    assert!(!conv_dir.join(format!("{}.db-wal", ids[0])).exists());

    let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    let deleted = session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
    assert_eq!(deleted["ok"], true, "{deleted}");
    let checked = session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}));
    assert_eq!(checked["deleted"], true, "{checked}");
    assert!(conv_dir.join(format!("{}.db", ids[2])).exists());
}

#[test]
fn permanent_deletion_empty_owner_status_rejects_active_steps_wal_locks_and_invalid_dbs() {
    for bad_status in [Some(0), Some(1), Some(2), Some(8), Some(9), Some(11), Some(99), None] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary.execute("UPDATE conversation_summaries SET status=''", []).unwrap();
        drop(summary);
        write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[0])), &[Some(3)], true);
        write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[1])), &[Some(3), bad_status], true);
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "status={bad_status:?}: {prepared}");
        assert_eq!(prepared["changed"], false);
        let discovered = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
        assert_eq!(discovered["ok"], true);
        assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]), "status={bad_status:?}");
    }

    // 未 checkpoint 的 -wal 中含非终态步骤时必须拦截，且不污染原目录。
    {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary.execute("UPDATE conversation_summaries SET status=''", []).unwrap();
        drop(summary);
        write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[0])), &[Some(3)], true);
        let wal_src = tempfile::tempdir().unwrap();
        let src_db = wal_src.path().join("child.db");
        let conn = rusqlite::Connection::open(&src_db).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        conn.execute_batch("CREATE TABLE steps (idx INTEGER PRIMARY KEY, status INTEGER); INSERT INTO steps VALUES (0, 3);").unwrap();
        conn.execute("INSERT INTO steps VALUES (1, 2)", []).unwrap();
        let dst_db = data.join("conversations").join(format!("{}.db", ids[1]));
        let dst_wal = data.join("conversations").join(format!("{}.db-wal", ids[1]));
        std::fs::copy(&src_db, &dst_db).unwrap();
        std::fs::copy(wal_src.path().join("child.db-wal"), &dst_wal).unwrap();
        drop(conn);
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "wal non-terminal should fail: {prepared}");
        assert!(!data.join("conversations").join(format!("{}.db-shm", ids[1])).exists());
    }

    // 空 steps 表、仅 .pb 文件、副本忙碌、presence 锁占用均必须拒绝。
    for case in ["empty-steps", "pb-only", "replica-busy", "presence-lock"] {
        let (_temp, root, ids) = permanent_agy_fixture("antigravity-cli");
        let data = root.join("antigravity-cli");
        let summary = rusqlite::Connection::open(data.join("conversation_summaries.db")).unwrap();
        summary.execute("UPDATE conversation_summaries SET status=''", []).unwrap();
        drop(summary);
        write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[0])), &[Some(3)], true);
        write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[1])), &[Some(3)], true);
        let mut _held_lock = None;
        match case {
            "empty-steps" => write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[1])), &[], true),
            "pb-only" => {
                std::fs::remove_file(data.join("conversations").join(format!("{}.db", ids[1]))).unwrap();
                std::fs::write(data.join("conversations").join(format!("{}.pb", ids[1])), b"legacy").unwrap();
            }
            "replica-busy" => {
                let replica = permanent_agy_replica(&root, "antigravity-cli", "antigravity");
                replica.execute("UPDATE conversation_summaries SET not_fully_idle=1 WHERE conversation_id=?", [&ids[1]]).unwrap();
            }
            "presence-lock" => {
                let presence_dir = data.join("presence");
                std::fs::create_dir_all(&presence_dir).unwrap();
                let lock_path = presence_dir.join(format!("{}.lock", ids[1]));
                let lock_file = std::fs::OpenOptions::new().create(true).read(true).write(true).open(&lock_path).unwrap();
                fs2::FileExt::try_lock_exclusive(&lock_file).unwrap();
                _held_lock = Some(lock_file);
            }
            _ => unreachable!(),
        }
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], false, "{case}: {prepared}");
        let discovered = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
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
    summary.execute("UPDATE conversation_summaries SET status=''", []).unwrap();
    drop(summary);
    write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[0])), &[Some(3)], true);
    write_agy_steps_db(&data.join("conversations").join(format!("{}.db", ids[1])), &[Some(3)], true);
    // 模拟外部 agy 进程以常规读写共享模式打开子会话 .db（对应运行中或外部打开的会话）。
    let held = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0x1 | 0x2)
        .open(data.join("conversations").join(format!("{}.db", ids[1])))
        .unwrap();
    let discovered = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":ids[0]}));
    assert_eq!(discovered["ok"], true, "{discovered}");
    assert_eq!(discovered["plan"]["busyIds"], json!([ids[1]]));
    let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], false, "{prepared}");
    drop(held);
    let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":ids[0]}));
    assert_eq!(prepared["ok"], true, "{prepared}");
    assert_eq!(session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}))["ok"], true);
}

#[test]
fn permanent_deletion_journal_survives_restart_and_binds_original_receipt() {
    let temp = tempfile::tempdir().unwrap();
    let native = uuid::Uuid::new_v4().to_string();
    let thread_id = format!("antigravity-{native}");
    let payload_hash = hash(&json!(["deleteThread", {"threadId":thread_id,"permanent":true}]).to_string());
    let mut record = session_deletion::Record {
        thread_id:thread_id.clone(), thread_ids:vec![thread_id.clone()], instance_id:"antigravity:local".into(),
        native_ids:vec![native.clone()], device_id:"owner".into(), request_id:Some("request".into()),
        state:"pending".into(), plan:json!({"ids":[native]}), environment:json!({}), payload_hash:payload_hash.clone(),
        deferred_at_ms:None, deferred_blocked_logged:false,
        root_native_ids:Vec::new(), deferred_step_counts:std::collections::BTreeMap::new(),
    };
    session_deletion::Store::new(temp.path(), "antigravity").unwrap().save(record.clone()).unwrap();
    let store = session_deletion::Store::new(temp.path(), "antigravity").unwrap();
    assert!(store.barrier("antigravity:local", &native).is_err());
    assert!(store.barrier("other-instance", &native).is_ok());
    assert_eq!(store.protected_receipts(), vec!["owner:request"]);
    let mut receipt = Receipt { device_id:"owner".into(),request_id:"request".into(),payload_hash,
        created_at_ms:1,state:"unknown".into(),result:None,compacted:false };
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
    crate::storage::test_write(temp.path(), crate::storage::Domain::AntigravityDeletions, br#"{"invalid":{}}"#).unwrap();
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
    async fn connect(executable: &FsPath, root: &FsPath, project: &FsPath, product: &str)
        -> (Arc<antigravity::acp::AcpClient>, antigravity::acp::AcpChannels) {
        let mut cmd = crate::process::hidden_tokio_command(executable);
        cmd.args(["acp","--disable-telemetry","--include-default-customizations=false","--gemini-dir"])
            .arg(root).args(["--app-data-dir",product]).current_dir(project)
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()).kill_on_drop(true);
        let pair = antigravity::acp::AcpClient::spawn_command(cmd).await.unwrap();
        pair.0.initialize().await.unwrap();
        pair
    }
    let executable = PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("agy/bin/agy.exe");
    assert!(executable.is_file());
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::Builder::new().prefix("permanent-native-").tempdir_in(parent).unwrap();
    for product in ["antigravity-cli", "antigravity"] {
        let root = temp.path().join(product).join("gemini");
        let project = temp.path().join(product).join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("keep.txt"), b"preserve").unwrap();
        let (client, _channels) = connect(&executable, &root, &project, product).await;
        let target = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"].as_str().unwrap().to_owned();
        let prompt = vec![json!({"type":"text","text":"这是会话删除的隔离验收。只回复 DELETE_TEST_OK 后结束，不调用工具或修改文件。"})];
        tokio::time::timeout(Duration::from_secs(60), client.session_prompt(&target, prompt)).await.unwrap().unwrap();
        let control = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"].as_str().unwrap().to_owned();
        let observed = session_deletion::agy::call(&root, json!({"action":"discover","nativeId":target}));
        assert_eq!(observed["ok"], true, "{observed}");
        assert!(observed["plan"]["ids"].as_array().unwrap().iter().any(|id| id == &target));
        client.session_close(&target).await.unwrap();
        client.session_close(&control).await.unwrap();
        client.close_idle_for_deletion().await.unwrap();
        let prepared = session_deletion::agy::call(&root, json!({"action":"prepare","nativeId":target}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        let reply = session_deletion::agy::call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(reply["ok"], true, "{reply}");
        for _ in 0..2 {
            let (fresh, _channels) = connect(&executable, &root, &project, product).await;
            let rows = fresh.request_with_timeout("session/list", json!({}), Some(Duration::from_secs(20))).await.unwrap();
            assert!(rows["sessions"].as_array().unwrap().iter().all(|row| row["sessionId"] != target));
            let failure = fresh.session_load(&target, project.to_str().unwrap(), None).await.unwrap_err();
            assert!(failure.to_string().contains("Session not found"), "{failure}");
            fresh.session_load(&control, project.to_str().unwrap(), None).await.unwrap();
            fresh.close_idle_for_deletion().await.unwrap();
            assert_eq!(session_deletion::agy::call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"], true);
        }
        assert_eq!(std::fs::read(project.join("keep.txt")).unwrap(), b"preserve");
    }
}

#[tokio::test]
async fn receipt_http_rejection_preserves_not_sent_and_unknown_evidence() {
    for code in [409, 503, 504] {
        for unknown in [false, true] {
            let message = "  原生错误\n保留原文  ";
            let error = ApiError::new(code, message).with_outcome_unknown(unknown);
            let response = error.into_response();
            assert_eq!(response.status().as_u16(), code);
            let body = axum::body::to_bytes(response.into_body(), 8192).await.unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["message"], message);
            assert_eq!(value["notSent"] == true, !unknown);
            assert_eq!(value["outcomeUnknown"] == true, unknown);
        }
    }
}

#[tokio::test]
async fn recent_priority_is_shared_across_authorized_clients_and_preserved_when_read() {
    struct PriorityCatalog(std::sync::Mutex<Value>);
    #[async_trait]
    impl TestRemoteBackend for PriorityCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            let mut catalog = self.0.lock().unwrap();
            match action {
                "sidebar" => Ok(catalog.clone()),
                "markRead" => {
                    for row in catalog["recent"].as_array_mut().unwrap() {
                        if row["id"] == payload["threadId"] {
                            row["hasUnreadTurn"] = json!(false);
                        }
                    }
                    Ok(json!({"ok":true}))
                }
                _ => anyhow::bail!("优先事项清除不允许调用原生写操作：{action}"),
            }
        }
    }
    let (dir, remote) = harness_authorization_fixture(None).await;
    let controller = &remote.controller;
    let desktop = Device {
        id: "priority-desktop".into(),
        key_id: desktop::DEVICE_KEY_ID.into(),
        ..remote.device.clone()
    };
    *controller.desktop_device.lock().await = Some(desktop.clone());
    controller.desktop_running.store(true, Ordering::Release);
    let local = controller.authorization(desktop, None);
    let catalog = Arc::new(PriorityCatalog(std::sync::Mutex::new(json!({"ok":true,
        "nativeBridge":"harness","complete":true,"sideThreadsComplete":true,"projects":[],"pinnedThreads":[],
        "recent":[
            {"id":"unread","status":{"type":"idle"},"hasUnreadTurn":true},
            {"id":"running","status":{"type":"active"},"hasUnreadTurn":false},
            {"id":"side-owner","status":{"type":"idle"},"hasUnreadTurn":false,"sideThreadAttention":{"waiting":true}},
            {"id":"side-child","status":{"type":"active"},"parentThreadId":"side-owner"},
            {"id":"old","status":{"type":"idle"},"hasUnreadTurn":false}
        ]}))));
    assert!(controller.test_backend.set(catalog.clone()).is_ok());
    let query = json!({"enabledInstanceIds":["codex:local"]});
    let local_list = controller.call_authorized("sidebar", query.clone(), &local).await.unwrap();
    assert_eq!(local_list["recentPriorityIds"], json!(["side-owner", "unread", "running"]));
    controller.call_authorized("markRead", json!({"threadId":"unread"}), &remote).await.unwrap();
    let reopened = controller.call_authorized("sidebar", query.clone(), &remote).await.unwrap();
    assert_eq!(reopened["recentPriorityIds"], local_list["recentPriorityIds"]);
    assert_eq!(reopened["recentPriorityClearableIds"], json!(["unread"]));
    let mut events = controller.events.subscribe();
    let clear = json!({"threadIds":["side-owner","unread","running","side-child","old"],
        "enabledInstanceIds":["codex:local"]});
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true, read_only: true, ..Default::default()
    });
    let blocked = controller.execute(remote.device.clone(), "read-only-priority".into(),
        "clearRecentPriority".into(), clear.clone()).await.unwrap_err();
    assert_eq!(blocked.code, 403);
    controller.publish_access_policy(&RemoteAccessSettings { enabled: true, ..Default::default() });
    let receipt = controller.execute(remote.device.clone(), "clear-priority-test".into(),
        "clearRecentPriority".into(), clear).await.unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 1);
    assert_eq!(receipt["result"]["removedIds"], json!(["unread"]));
    assert_eq!(receipt["result"]["recentPriorityIds"], json!(["side-owner", "running"]));
    assert!(receipt["result"]["priorityRevision"].as_u64().is_some());
    assert_eq!(receipt["result"]["priorityEpoch"], local_list["priorityEpoch"]);
    assert_eq!(local_list["recentPriorityClearableComplete"], true);
    let event = events.try_recv().unwrap();
    assert_eq!(event["method"], "remote/sidebarChanged");
    assert_eq!(event["params"]["reason"], "priority");
    assert_eq!(event["params"]["priorityRevision"], receipt["result"]["priorityRevision"]);
    assert_eq!(event["params"]["priorityEpoch"], receipt["result"]["priorityEpoch"]);
    assert_eq!(event["params"]["originDeviceId"], remote.device.id);
    assert_eq!(event["params"]["originRequestId"], "clear-priority-test");
    let local_list = controller.call_authorized("sidebar", query, &local).await.unwrap();
    assert_eq!(local_list["recentPriorityIds"], json!(["side-owner", "running"]));
    let restored = recent_priority::RecentPriority::new(dir.path());
    let mut idle = catalog.0.lock().unwrap().clone();
    idle["recent"][1]["status"]["type"] = json!("idle");
    idle["recent"][2]["sideThreadAttention"] = Value::Null;
    restored.annotate(&mut idle, restored.revision());
    assert_eq!(idle["recentPriorityIds"], json!(["side-owner", "running"]));
}

#[tokio::test]
async fn recent_priority_hydrates_unknown_codex_unread_state_before_clear() {
    struct HydratingCatalog(std::sync::Mutex<Value>);
    #[async_trait]
    impl TestRemoteBackend for HydratingCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => Ok(self.0.lock().unwrap().clone()),
                "thread" => Ok(json!({
                    "ok":true,
                    "thread":{
                        "id":payload["threadId"],
                        "hasUnreadTurn":false,
                        "readState":{"firstUnread":null,"revision":"r1"}
                    }
                })),
                _ => anyhow::bail!("unexpected priority hydration action: {action}"),
            }
        }
    }

    let (directory, remote) = harness_authorization_fixture(None).await;
    let log_path = directory.path().join("priority-diagnostics.jsonl");
    let _log_guard = crate::diagnostic_log::test_log_guard(log_path.clone());
    let controller = &remote.controller;
    let id = "codex-unknown-unread";
    let catalog = Arc::new(HydratingCatalog(std::sync::Mutex::new(json!({
        "ok":true,
        "nativeBridge":"harness",
        "complete":true,
        "sideThreadsComplete":true,
        "projects":[],
        "pinnedThreads":[],
        "recent":[{
            "id":id,
            "backend":"codex",
            "instanceId":"codex:local",
            "status":{"type":"notLoaded"},
            "priority":{"status":{"type":"notLoaded"},"active":false,"eligible":true,"attentionState":"idle"},
            "hasUnreadTurn":null,
            "requestsKnown":true,
            "requests":[],
            "parentThreadId":null,
            "attachedToThreadId":null,
            "ephemeral":false,
            "serviceSide":false,
            "threadSource":"user"
        }]
    }))));
    assert!(controller.test_backend.set(catalog).is_ok());
    controller.harness.recent_priority.promote(id);

    let receipt = controller
        .execute(
            remote.device.clone(),
            "clear-unknown-unread".into(),
            "clearRecentPriority".into(),
            json!({"threadIds":[id],"enabledInstanceIds":["codex:local"]}),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 1);
    let log = std::fs::read_to_string(log_path).unwrap();
    assert!(log.contains("\"event\":\"remote_access.priority_unread_hydration\""));
    assert!(log.contains("\"resolvedCount\":1"));
    assert!(log.contains("\"event\":\"remote_access.priority_clear\""));
    assert!(log.contains("\"removed\":1"));
    assert!(log.contains("\"usedCodexSidebar\":true"));
    assert!(log.contains("\"durationMs\":"));
}

#[tokio::test]
async fn clear_recent_priority_skips_codex_sidebar_for_non_codex_candidates() {
    struct ForbidCodexSidebar;
    #[async_trait]
    impl TestRemoteBackend for ForbidCodexSidebar {
        async fn call(&self, action: &str, _payload: Value) -> anyhow::Result<Value> {
            anyhow::bail!("纯 Antigravity/Claude 优先事项清除不应触发 Codex backend 调用：{action}");
        }
    }

    let (directory, remote) = harness_authorization_fixture(None).await;
    let log_path = directory.path().join("priority-skip-codex.jsonl");
    let _log_guard = crate::diagnostic_log::test_log_guard(log_path.clone());
    let controller = &remote.controller;
    assert!(controller.test_backend.set(Arc::new(ForbidCodexSidebar)).is_ok());

    let agy_id = "antigravity-11111111-1111-1111-1111-111111111111";
    let claude_id = "claude-22222222-2222-2222-2222-222222222222";
    let disabled_codex_id = "01a24e26-6658-7820-a1f5-e186c40d290e";
    controller.harness.recent_priority.promote(agy_id);
    controller.harness.recent_priority.promote(claude_id);
    controller.harness.recent_priority.promote(disabled_codex_id);

    let receipt = controller
        .execute(
            remote.device.clone(),
            "clear-non-codex-only".into(),
            "clearRecentPriority".into(),
            json!({
                "threadIds": [agy_id, claude_id, disabled_codex_id],
                "enabledInstanceIds": ["antigravity:local", "claude:local"]
            }),
        )
        .await
        .unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["result"]["removed"], 0);
    assert_eq!(receipt["result"]["removedIds"], json!([]));
    assert_eq!(
        receipt["result"]["recentPriorityIds"],
        json!([disabled_codex_id, claude_id, agy_id])
    );
    let log = std::fs::read_to_string(log_path).unwrap();
    assert!(log.contains("\"event\":\"remote_access.priority_clear\""));
    assert!(log.contains("\"usedCodexSidebar\":false"));
    assert!(log.contains("\"durationMs\":"));
}

#[tokio::test]
async fn harness_diagnostics_collects_local_runtime_priority_and_side_relationships() {
    struct DiagnosticsCatalog;
    #[async_trait]
    impl TestRemoteBackend for DiagnosticsCatalog {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "sidebar" => Ok(json!({
                    "ok":true,
                    "nativeBridge":"harness",
                    "complete":true,
                    "sideThreadsComplete":false,
                    "sideThreadsError":"持久侧边读取失败",
                    "sideThreadIds":["persistent-side"],
                    "unreadSideThreads":[{"id":"persistent-side","parentThreadId":"target-parent"}],
                    "projects":[],
                    "pinnedThreads":[],
                    "recent":[{
                        "id":"target",
                        "backend":"codex",
                        "instanceId":"codex:local",
                        "status":{"type":"idle"},
                        "hasUnreadTurn":null,
                        "requestsKnown":true,
                        "requests":[],
                        "parentThreadId":null,
                        "attachedToThreadId":null,
                        "ephemeral":false,
                        "serviceSide":false
                    }]
                })),
                "thread" if payload["threadId"] == "target" => Ok(json!({
                    "ok":true,
                    "thread":{
                        "id":"target",
                        "parentThreadId":"target-parent",
                        "attachedToThreadId":"target-parent",
                        "status":{"type":"idle"},
                        "hasUnreadTurn":false
                    }
                })),
                "relatedThreads" if payload["threadId"] == "target-parent" => Ok(json!({
                    "ok":true,
                    "threadId":"target-parent",
                    "sideThreads":[{"id":"persistent-side","parentThreadId":"target-parent"}],
                    "sideThreadsComplete":false,
                    "sideThreadsError":"持久侧边读取失败"
                })),
                _ => anyhow::bail!("unexpected diagnostics action: {action}"),
            }
        }
    }

    let (_directory, authorization) = harness_fixture_with_store(None).await;
    let authorization = desktop_authorization(authorization).await;
    let controller = &authorization.controller;
    assert!(controller
        .test_backend
        .set(Arc::new(DiagnosticsCatalog))
        .is_ok());

    let snapshot = controller
        .call_authorized(
            "harnessDiagnostics",
            json!({"threadId":"target"}),
            &authorization,
        )
        .await
        .unwrap();

    assert_eq!(snapshot["ok"], true);
    assert_eq!(snapshot["runtime"]["desktop"], true);
    assert_eq!(snapshot["runtime"]["desktopRunning"], true);
    assert_eq!(snapshot["target"]["requestedId"], "target");
    assert_eq!(snapshot["target"]["foundInSidebar"], true);
    assert_eq!(snapshot["target"]["relatedForId"], "target-parent");
    assert_eq!(snapshot["target"]["threadRead"]["id"], "target");
    assert_eq!(
        snapshot["target"]["relatedThreads"]["sideThreads"][0]["id"],
        "persistent-side"
    );
    assert_eq!(snapshot["priority"]["unknownUnreadIds"], json!(["target"]));
    assert_eq!(snapshot["persistentSides"]["ids"], json!(["persistent-side"]));
    assert_eq!(
        snapshot["priority"]["sideThreadsError"],
        "持久侧边读取失败"
    );
}

#[tokio::test]
async fn harness_diagnostics_is_rejected_for_remote_read_entry() {
    let (_directory, authorization) = harness_authorization_fixture(None).await;
    let controller = authorization.controller.clone();
    let state = WebState {
        desktop: false,
        controller,
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=isolated-service-dispatch-token"),
    );

    let error = read(
        State(state),
        Path("harnessDiagnostics".into()),
        headers,
        Json(json!({})),
    )
    .await
    .unwrap_err();
    assert_eq!(error.status_code(), 403);
    assert_eq!(error.message, "Harness 诊断仅可在 Elves 独立客户端使用");
}

#[test]
fn recent_priority_keeps_unknown_or_new_work_and_rejects_late_catalog_promotions() {
    let dir = tempfile::tempdir().unwrap();
    let priority = recent_priority::RecentPriority::new(dir.path());
    priority.promote("active-again");
    priority.promote("done");
    priority.promote("unknown");
    let idle = json!({"sideThreadsComplete":true,"recent":[
        {"id":"active-again","status":{"type":"idle"},"hasUnreadTurn":false},
        {"id":"done","status":{"type":"notLoaded"},"hasUnreadTurn":false},
        {"id":"unknown","status":{"type":"unknown"},"hasUnreadTurn":false}
    ]});
    let observed = priority.revision();
    priority.promote("active-again");
    let ids = std::collections::HashSet::from(["active-again","done","unknown"]);
    let stale = priority.clear(&idle, &ids, observed).unwrap_err();
    assert_eq!(stale.downcast_ref::<ApiError>().unwrap().code, 409);
    let mut now = idle.clone();
    now["recent"][0]["status"]["type"] = json!("active");
    let mut incomplete = now.clone();
    incomplete["sideThreadsComplete"] = json!(false);
    assert_eq!(priority.clear(&incomplete, &ids, priority.revision()).unwrap(), 0);
    let observed = priority.revision();
    assert_eq!(priority.clear(&now, &ids, observed).unwrap(), 1);
    now["recent"][1]["hasUnreadTurn"] = json!(true);
    priority.annotate(&mut now, observed);
    assert_eq!(now["recentPriorityIds"], json!(["unknown","active-again"]));
    priority.promote("done");
    priority.annotate(&mut now, priority.revision());
    assert_eq!(now["recentPriorityIds"], json!(["done","unknown","active-again"]));
    priority.forget("unknown");
    priority.annotate(&mut now, priority.revision());
    assert_eq!(now["recentPriorityIds"], json!(["done","active-again"]));
}

#[tokio::test]
async fn claude_subagent_write_actions_are_rejected_before_any_engine_dispatch() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
    for action in [
        "sendText",
        "stop",
        "setModel",
        "setReasoningEffort",
        "respond",
        "rename",
        "delete",
    ] {
        let failure = authorization
            .controller
            .call_backend(
                action,
                json!({"threadId":child,"text":"不能发送","model":"test-model"}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().code,
            403,
            "{action}"
        );
    }
}

#[tokio::test]
async fn antigravity_subagent_write_actions_are_rejected_before_any_engine_dispatch() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let child = "antigravity-agent-00000000-0000-4000-8000-000000000001__00000000-0000-4000-8000-000000000002";
    for action in [
        "send",
        "sendText",
        "editQueued",
        "stop",
        "setModel",
        "setReasoningEffort",
        "setPermissions",
        "respond",
        "rename",
        "delete",
    ] {
        let failure = authorization
            .controller
            .call_backend(
                action,
                json!({
                    "threadId": child,
                    "text": "不能发送",
                    "prompt": "不能发送",
                    "model": "test-model",
                    "permissionMode": "auto",
                    "files": [{ "name": "a.txt", "dataBase64": "aGVsbG8=" }]
                }),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().code,
            403,
            "{action}"
        );
    }
}

#[tokio::test]
async fn claude_read_only_model_metadata_does_not_start_wsl_or_codex() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let controller = &authorization.controller;
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    // 故意使用不存在的项目；只读能力查询必须先返回，不得解析项目或启动任何执行引擎。
    for include_available in [false, true] {
        let response = controller
            .call_backend(
                "models",
                json!({"backend":"claude","projectId":"does-not-exist",
                    "includeAvailable":include_available,"forceReload":true}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(response["data"], json!([]));
        assert_eq!(response["readOnly"], true);
    }
}

#[tokio::test]
async fn claude_read_only_usage_does_not_resolve_projects_or_start_cli() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let controller = &authorization.controller;
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    let response = controller
        .call_backend(
            "claudeUsage",
            json!({"backend":"claude","projectId":"does-not-exist"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(response["ok"], true);
    assert_eq!(response["backend"], "claude");
    assert!(response["usage"].is_null());
    let failure = controller
        .call_backend("claudeUsage", json!({"backend":"codex"}), &authorization)
        .await
        .unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 400);
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "显式运行：需要项目指定的独立 Claude 测试发行版已配置测试 API"]
async fn claude_wsl_api_end_to_end() {
    struct SharedProjects {
        cwd: String,
    }
    #[async_trait]
    impl TestRemoteBackend for SharedProjects {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "workspaceContext" => Ok(json!({"ok":true,"hostId":"local",
                    "projectId":payload["projectId"],"cwd":self.cwd})),
                "sidebar" => Ok(json!({"ok":true,"nativeBridge":"harness","complete":true,
                    "recent":[],"pinnedThreads":[],"sideThreadIds":[],
                    "projects":[{"id":"shared-project","name":"Claude 隔离测试项目","cwd":self.cwd,
                        "roots":[self.cwd],"threads":[]}],
                    "preferences":{"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"}})),
                "models" => Ok(json!({"ok":true,"data":[{"model":"codex-fixture",
                    "displayName":"Codex 隔离样例","supportedReasoningEfforts":[]}]})),
                "skills" => Ok(json!({"ok":true,"data":[],"errors":[]})),
                "events" => Ok(json!({"ok":true,"events":[],"writeAvailable":true})),
                _ => anyhow::bail!("Claude 测试不允许进入 Codex 执行入口：{action}"),
            }
        }
    }
    async fn idle(controller: &HarnessController, id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(150), async {
            loop {
                let detail = controller.claude.detail(id).await.unwrap();
                if detail["thread"]["status"]["type"] == "idle" {
                    return controller
                        .claude
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap();
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("Claude 测试轮次超时")
    }
    async fn pending(controller: &HarnessController, id: &str, method: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(100), async {
            loop {
                let detail = controller.claude.detail(id).await.unwrap();
                if let Some(request) = detail["thread"]["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["method"] == method)
                {
                    return request.clone();
                }
                assert_ne!(
                    detail["thread"]["status"]["type"],
                    "idle",
                    "Claude 没有发出预期请求 {method}：{}",
                    controller
                        .claude
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap()
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("等待 Claude 原生交互请求超时")
    }
    let (directory, old_state) = login_lock_test_state();
    drop(old_state);
    let fixture = directory.path().join("shared-project");
    std::fs::create_dir_all(fixture.join(".claude")).unwrap();
    std::fs::write(
        fixture.join(".claude/settings.local.json"),
        br#"{"permissions":{"ask":["Bash","Write","Edit"]}}"#,
    )
    .unwrap();
    let native = Arc::new(SharedProjects {
        cwd: fixture.to_string_lossy().into_owned(),
    });
    let controller =
        HarnessController::with_test_backend(native, directory.path().to_path_buf()).unwrap();
    let settings = RemoteAccessSettings {
        enabled: true,
        allow_approvals: true,
        ..RemoteAccessSettings::default()
    };
    controller.publish_access_policy(&settings);
    controller.running.store(true, Ordering::SeqCst);
    let device = {
        let mut auth = controller.auth.lock().await;
        let device = Device {
            id: "claude-fixture-device".into(),
            name: "Claude 隔离联调".into(),
            token_hash: hash("claude-fixture-cookie"),
            client_id_hash: String::new(),
            key_id: auth.access_key.as_ref().unwrap().id.clone(),
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 3_600_000,
            public_origin: None,
        };
        auth.devices.push(device.clone());
        device
    };
    let authorization = controller.authorization(device.clone(), Some("create"));
    let catalog = controller
        .call_backend(
            "models",
            json!({"backend":"claude","projectId":"shared-project"}),
            &authorization,
        )
        .await
        .unwrap();
    let models = catalog["data"].as_array().unwrap();
    assert!(!models.is_empty());
    // 用户已添加 GPT 供手动验收；自动工具联调仍显式选择 Haiku，不能依赖选项顺序。
    let model = models
        .iter()
        .find(|m| m["model"] == "claude-haiku-5-5")
        .expect("测试环境必须提供 Haiku")["model"]
        .clone();
    let phrase = format!("elves-{}", uuid::Uuid::new_v4().simple());
    let payload = json!({"backend":"claude","projectId":"shared-project","model":model,
        "reasoningEffort":"low","prompt":format!("记住测试短语 {phrase}，只回复已记住，不使用工具。")});
    let receipt = "claude-fixture-create".to_owned();
    let created = controller
        .execute(
            device.clone(),
            receipt.clone(),
            "create".into(),
            payload.clone(),
        )
        .await
        .unwrap();
    assert_eq!(created["result"]["ok"], true, "{created}");
    let result = created["result"].clone();
    let id = result["threadId"].as_str().unwrap().to_owned();
    let repeated = controller
        .execute(device.clone(), receipt, "create".into(), payload)
        .await
        .unwrap();
    assert_eq!(
        repeated["result"]["threadId"], id,
        "同一回执不能重复创建会话"
    );
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    let sidebar = controller
        .call_backend("sidebar", json!({"includeClaude":true}), &authorization)
        .await
        .unwrap();
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == id && t["backend"] == "claude")
    );
    assert_eq!(sidebar["projects"][0]["id"], "shared-project");
    assert_eq!(sidebar["projects"][0]["threads"][0]["id"], id);
    assert!(
        controller
            .call_backend(
                "send",
                json!({"threadId":id,"backend":"codex","prompt":"禁止切换"}),
                &authorization
            )
            .await
            .is_err()
    );
    println!("真实 CLI 创建、共享项目、两种列表、类型锁定和幂等创建通过");

    controller.execute(device.clone(), "claude-fixture-write".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请只使用 Write 工具在当前项目目录创建 approval.txt，内容严格为 ELVES_APPROVAL_OK，不运行其他工具，完成后简短回复。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/commandExecution/requestApproval").await;
    assert_eq!(request["_claude"]["tool_name"], "Write");
    assert!(
        request["_claude"]["input"]["file_path"]
            .as_str()
            .unwrap()
            .ends_with("/approval.txt")
    );
    assert_eq!(
        request["_claude"]["input"]["content"]
            .as_str()
            .unwrap()
            .trim(),
        "ELVES_APPROVAL_OK"
    );
    let approved = controller
        .execute(
            device.clone(),
            "claude-fixture-approve".into(),
            "approve".into(),
            json!({"threadId":id,"requestId":request["id"],"decision":"accept"}),
        )
        .await
        .unwrap();
    assert_eq!(approved["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert_eq!(
        std::fs::read_to_string(fixture.join("approval.txt"))
            .unwrap()
            .trim(),
        "ELVES_APPROVAL_OK"
    );
    println!("真实 CLI 工具请求经远程批准后写入隔离文件通过");

    controller.execute(device.clone(), "claude-fixture-question".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请立即调用 AskUserQuestion 工具询问我选择方案一还是方案二，收到我的选择后复述选择。不使用文字代替工具询问。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/tool/requestUserInput").await;
    let question = &request["params"]["questions"][0];
    let choice = question["options"][0]["label"].as_str().unwrap();
    let answered = controller
        .execute(
            device.clone(),
            "claude-fixture-answer".into(),
            "answer".into(),
            json!({"threadId":id,"requestId":request["id"],"response":{"answers":{
                question["id"].as_str().unwrap():{"answers":[choice]}
            }}}),
        )
        .await
        .unwrap();
    assert_eq!(answered["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    println!("真实 AskUserQuestion 经远程回答后继续执行通过");

    controller
        .execute(
            device.clone(),
            "claude-fixture-stream".into(),
            "send".into(),
            json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请逐行输出从 1 到 2000 的全部整数，每行一个数字，不省略，不使用工具。"}),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(100), async {
        loop {
            let history = controller
                .claude
                .history(&json!({"threadId":id}))
                .await
                .unwrap();
            if history["data"][0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| {
                    item["type"] == "agentMessage"
                        && item["text"].as_str().is_some_and(|s| !s.is_empty())
                })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("等待首个真实流式输出超时");
    let stopped = controller
        .execute(
            device.clone(),
            "claude-fixture-stop".into(),
            "stop".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(stopped["result"]["ok"], true);
    let history = tokio::time::timeout(Duration::from_secs(20), idle(&controller, &id))
        .await
        .unwrap();
    assert_eq!(history["data"][0]["status"], "interrupted", "{history}");
    println!("真实流式生成被远程停止通过");

    // 关闭本后端启动的进程，重新加载持久记录；下一轮必须由 Claude --resume 恢复上下文。
    controller.claude.release().await;
    let restored = claude::Claude::new(directory.path()).unwrap();
    let sent = restored
        .command(
            "send",
            &json!({"threadId":id,"model":model,"reasoningEffort":"low",
        "prompt":"刚才让你记住的测试短语是什么？只回复该短语，不使用工具。"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    tokio::time::timeout(Duration::from_secs(150), async {
        while restored.detail(&id).await.unwrap()["thread"]["status"]["type"] != "idle" {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .unwrap();
    let history = restored.history(&json!({"threadId":id})).await.unwrap();
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert!(
        history["data"][0]["items"].to_string().contains(&phrase),
        "必须恢复 Claude 原生上下文：{history}"
    );
    restored.release().await;
    println!("重建后端后由原版 Claude --resume 恢复真实上下文通过");

    // 可选本机 UI 验收入口，使用隔离项目和测试访问密钥，不连接当前桌面会话。
    if let Ok(port) = std::env::var("ELVES_CLAUDE_UI_PORT") {
        let port = port.parse::<u16>().unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings { port, ..settings },
        );
        println!("Claude 隔离 UI：http://127.0.0.1:{port}；测试访问密钥：{LOGIN_TEST_KEY}");
        println!(
            "关闭验收：创建 {}",
            directory.path().join("finish-ui").display()
        );
        let service = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let stop = directory.path().join("finish-ui");
        while !stop.is_file() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        service.abort();
    }
    controller.claude.release().await;
}

#[test]
fn connection_diagnostics_accept_only_scoped_get_requests_and_bounded_ids() {
    let accepted = format!("/api/session?diag={}&ignored=secret", "a".repeat(80));
    let context = ConnectionDiagnosticContext::from_request(
        &axum::http::Method::GET,
        &accepted.parse().unwrap(),
    )
    .unwrap();
    assert_eq!(context.request_id.len(), 80);
    assert_eq!(context.path, "/api/session");
    for path in ["/api/session", "/api/channels", "/api/events/ws"] {
        let uri = format!("{path}?diag=http-Ab_12").parse().unwrap();
        assert!(
            ConnectionDiagnosticContext::from_request(&axum::http::Method::GET, &uri).is_some()
        );
        assert!(
            ConnectionDiagnosticContext::from_request(&axum::http::Method::HEAD, &uri)
                .is_none()
        );
        assert!(
            ConnectionDiagnosticContext::from_request(&axum::http::Method::POST, &uri)
                .is_none()
        );
    }
    for uri in [
        "/api/session".to_owned(),
        "/api/session?diag=".to_owned(),
        "/api/session?diag".to_owned(),
        "/api/session?diag=http-ok&diag=http-duplicate".to_owned(),
        "/api/session?diag=http-ok&diag".to_owned(),
        "/api/session?diag=bad%0Aid".to_owned(),
        "/api/session?diag=bad/id".to_owned(),
        "/api/login-status?diag=http-unscoped".to_owned(),
        format!("/api/session?diag={}", "a".repeat(81)),
    ] {
        assert!(
            ConnectionDiagnosticContext::from_request(
                &axum::http::Method::GET,
                &uri.parse().unwrap()
            )
            .is_none(),
            "{uri}"
        );
    }
}

#[tokio::test]
async fn connection_diagnostics_cover_http_boundaries_websocket_and_cancellation() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (directory, state) = login_lock_test_state();
    let log_path = directory.path().join("connection-diagnostics.jsonl");
    let mut log_guard = crate::diagnostic_log::test_log_guard(log_path.clone());
    {
        let mut auth = state.controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "diagnostic-fixture".into(),
            name: "diagnostic-fixture".into(),
            token_hash: hash("private-fixture-cookie"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        state.controller,
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let cookie = format!("{COOKIE_NAME}=private-fixture-cookie");
    for (path, authenticated, host, expected) in [
        (
            "/api/session?diag=http-ready&ignored=private-query-value",
            true,
            None,
            200,
        ),
        ("/api/channels?diag=http-unauthorized", false, None, 401),
        (
            "/api/session?diag=http-host-rejected",
            true,
            Some("private-rejected-host.example"),
            403,
        ),
        ("/api/events/ws?diag=ws-bad-handshake", true, None, 400),
        ("/api/session", true, None, 200),
        ("/api/session?diag=bad%0Aid", true, None, 200),
        ("/api/login-status?diag=http-unscoped", false, None, 200),
    ] {
        let mut request = client.get(format!("http://{address}{path}"));
        if authenticated {
            request = request.header("Cookie", &cookie);
        }
        if let Some(host) = host {
            request = request.header("Host", host);
        }
        assert_eq!(request.send().await.unwrap().status().as_u16(), expected);
    }
    let mut request = format!("ws://{address}/api/events/ws?diag=ws-ready")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(response.status().as_u16(), 101);
    let ready: Value =
        serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    socket
        .close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal,
            reason: "private-client-close-reason".into(),
        }))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let text = std::fs::read_to_string(&log_path).unwrap();
            if text.contains("\"phase\":\"websocket_handler_ended\"") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let entered = Arc::new(tokio::sync::Notify::new());
    let task_entered = entered.clone();
    let task = tokio::spawn(async move {
        let _diagnostic = ConnectionRequestDiagnostic::start(
            &axum::http::Method::GET,
            &"/api/session?diag=http-cancelled".parse().unwrap(),
        );
        task_entered.notify_one();
        std::future::pending::<()>().await;
    });
    entered.notified().await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());

    let text = std::fs::read_to_string(&log_path).unwrap();
    for secret in [
        "private-fixture-cookie",
        "private-query-value",
        "private-rejected-host",
        "private-client-close-reason",
        "127.0.0.1",
    ] {
        assert!(!text.contains(secret), "diagnostics leaked {secret}");
    }
    let records: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|record| record["event"] == "remote_access.connection_request")
        .map(|record| record["detail"].clone())
        .collect();
    assert_eq!(records.len(), 14);
    for (request_id, status) in [
        ("http-ready", 200),
        ("http-unauthorized", 401),
        ("http-host-rejected", 403),
        ("ws-bad-handshake", 400),
        ("ws-ready", 101),
    ] {
        let phases: Vec<_> = records
            .iter()
            .filter(|record| record["requestId"] == request_id)
            .collect();
        assert_eq!(phases[0]["phase"], "received");
        let response = phases
            .iter()
            .find(|record| record["phase"] == "response_headers_ready")
            .unwrap();
        assert_eq!(response["status"], status);
        assert_eq!(response["method"], "GET");
        assert!(response["durationMs"].as_u64().is_some());
        // 拒绝时记下服务端自己的说明，便于区分地址、来源和凭证问题；成功响应不带原因。
        // 400 的握手失败由框架直接拒绝，不经过 ApiError，不要求原因。
        if status != 400 {
            assert_eq!(
                response["reason"].as_str().is_some(),
                status >= 400,
                "{response}"
            );
        }
    }
    let closed = records
        .iter()
        .find(|record| record["phase"] == "websocket_handler_ended")
        .unwrap();
    assert_eq!(closed["requestId"], "ws-ready");
    assert_eq!(closed["closeReason"], "peer_close");
    assert_eq!(closed["closeCode"], 1000);
    let cancelled = records
        .iter()
        .find(|record| record["phase"] == "request_cancelled")
        .unwrap();
    assert_eq!(cancelled["requestId"], "http-cancelled");
    assert!(cancelled["status"].is_null());

    // An unusable log destination must not change the HTTP response.
    log_guard.set_path(directory.path().into());
    assert_eq!(
        client
            .get(format!("http://{address}/api/session?diag=http-log-failed"))
            .header("Cookie", &cookie)
            .send()
            .await
            .unwrap()
            .status()
            .as_u16(),
        200
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn storage_handoff_cancelled_admission_still_finishes_or_cleans_up_its_receipt() {
    for write_fails in [false, true] {
        let (directory, authorization) = service_dispatch_fixture().await;
        let controller = authorization.controller.clone();
        let blocked = write_fails.then(|| crate::storage::block_writes_for_tests(directory.path()));
        let paused = crate::storage::pause_writes_for_tests(directory.path());
        let request_id = "cancelled-during-receipt-write";
        let key = format!("{}:{request_id}", authorization.device.id);
        let task = {
            let controller = controller.clone();
            let device = authorization.device.clone();
            tokio::spawn(async move {
                // 这是允许的写操作；非法参数在业务层返回错误，不启动任何原生进程。
                controller.execute(device, request_id.into(), "clearRecentPriority".into(), json!({})).await
            })
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if controller.auth.lock().await.receipts.contains_key(&key) { break; }
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        task.abort();
        let _ = task.await;
        drop(paused);
        let finished = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let receipts = controller.auth.lock().await;
                let settled = if write_fails { !receipts.receipts.contains_key(&key) }
                    else { receipts.receipts.get(&key).is_some_and(|receipt| receipt.state == "failed") };
                drop(receipts);
                if settled { break; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await;
        drop(blocked);
        assert!(finished.is_ok(), "断开等待不能遗留永久 pending；写失败也必须撤销受理记录");
        let replay = controller.execute(authorization.device.clone(), request_id.into(),
            "clearRecentPriority".into(), json!({})).await.unwrap();
        assert_eq!(replay["state"], "failed");
        assert_eq!(replay["result"]["notSent"], true);
        let persisted = receipts::persisted(directory.path());
        assert_eq!(persisted[&key]["state"], "failed");
    }
}

pub(super) async fn service_dispatch_fixture() -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    let device = {
        let mut auth = controller.auth.lock().await;
        let device = Device {
            id: "service-dispatch-device".into(),
            name: "隔离派发测试".into(),
            token_hash: hash("isolated-service-dispatch-token"),
            client_id_hash: String::new(),
            key_id: auth.access_key.as_ref().unwrap().id.clone(),
            created_at_ms: now_ms(),
            // 功能回归在 Windows 并发构建时可能排队超过两分钟；过期行为由专门用例显式设置。
            expires_at_ms: now_ms() + 3_600_000,
            last_seen_at_ms: now_ms(),
            public_origin: None,
        };
        auth.devices.push(device.clone());
        device
    };
    (directory, controller.authorization(device, Some("send")))
}

pub(super) async fn harness_fixture() -> (tempfile::TempDir, HarnessAuthorization) {
    harness_fixture_with_store(None).await
}

pub(super) async fn desktop_authorization(
    mut authorization: HarnessAuthorization,
) -> HarnessAuthorization {
    authorization.device.key_id = desktop::DEVICE_KEY_ID.into();
    authorization.device.expires_at_ms = u64::MAX;
    let controller = &authorization.controller;
    *controller.desktop_device.lock().await = Some(authorization.device.clone());
    controller.desktop_running.store(true, Ordering::Release);
    controller.running.store(false, Ordering::SeqCst);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: false,
        read_only: true,
        allow_approvals: false,
        ..Default::default()
    });
    controller.auth.lock().await.devices.clear();
    authorization.check().await.unwrap();
    authorization
}

async fn harness_authorization_fixture(
    saved: Option<Value>,
) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) = service_dispatch_fixture().await;
    if let Some(saved) = saved {
        crate::storage::test_write(directory.path(), crate::storage::Domain::Codex,
            serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
    }
    let mut git = crate::process::hidden_command("git");
    git.args(["init", "--quiet"]).current_dir(directory.path());
    assert!(git.status().unwrap().success());
    let controller = HarnessController::new(directory.path().to_owned()).unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    controller
        .auth
        .lock()
        .await
        .devices
        .push(authorization.device.clone());
    let authorization = controller.authorization(authorization.device.clone(), Some("send"));
    (directory, authorization)
}

async fn harness_fixture_with_store(
    saved: Option<Value>,
) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) = harness_authorization_fixture(saved).await;
    let script = directory.path().join("engine.cjs");
    std::fs::write(&script,r#"
const fs=require('node:fs'),readline=require('node:readline'),crypto=require('node:crypto');
const persisted=fs.existsSync(__dirname+'/persistent-engine.json')?JSON.parse(fs.readFileSync(__dirname+'/persistent-engine.json','utf8')):{};
const threads=new Map(persisted.threads||[]),goals=new Map(persisted.goals||[]),modelContexts=new Map(persisted.contexts||[]),boundaryReads=new Map();let approval=null,related={rows:[],loaded:[]};
const output=v=>{
  if(fs.existsSync(__dirname+'/persistent-fixture'))fs.writeFileSync(__dirname+'/persistent-engine.json',JSON.stringify({
    threads:[...threads].filter(([,t])=>!t.ephemeral),goals:[...goals],contexts:[...modelContexts].filter(([id])=>!threads.get(id)?.ephemeral)}));
  process.stdout.write(JSON.stringify(v)+'\n');
};
const event=(method,params)=>output({method,params});
const logTurn=(t,type,turn)=>{if(t?.path)fs.appendFileSync(t.path,JSON.stringify({
  timestamp:new Date().toISOString(),type:'event_msg',payload:{type,turn_id:turn.id}})+'\n');};
const pageRows=(rows,p,prefix)=>{
  const ordered=p.sortDirection==='asc'?[...rows]:[...rows].reverse();
  const start=p.cursor?Number(String(p.cursor).slice(prefix.length+1)):0,limit=p.limit||100;
  const end=Math.min(start+limit,ordered.length);
  return {data:ordered.slice(start,end),nextCursor:end<ordered.length?`${prefix}:${end}`:null};
};
const permissionSnapshot=(p,base={})=>{
  const mode=p.sandbox||(p.permissions===':read-only'?'read-only':p.permissions===':danger-full-access'?'danger-full-access':null);
  const config=p.config||{};
  const sandbox=p.sandboxPolicy||(mode==='read-only'?{type:'readOnly'}:mode==='danger-full-access'?{type:'dangerFullAccess'}
    :mode==='workspace-write'?{type:'workspaceWrite',writableRoots:config['sandbox_workspace_write.writable_roots']||[p.cwd||__dirname],
      networkAccess:config['sandbox_workspace_write.network_access']||false,
      excludeTmpdirEnvVar:config['sandbox_workspace_write.exclude_tmpdir_env_var']||false,
      excludeSlashTmp:config['sandbox_workspace_write.exclude_slash_tmp']||false}:base.sandbox||{type:'readOnly'});
  return {approvalPolicy:p.approvalPolicy??base.approvalPolicy??'on-request',
    approvalsReviewer:p.approvalsReviewer??base.approvalsReviewer??'user',sandbox,
    activePermissionProfile:p.permissions?{id:p.permissions}:mode||p.sandboxPolicy?null:base.activePermissionProfile??null,
    runtimeWorkspaceRoots:p.runtimeWorkspaceRoots??base.runtimeWorkspaceRoots??[p.cwd||__dirname]};
};
const finish=(id,status='completed')=>{
  const t=threads.get(id),turn=t?.turns.at(-1);if(!turn)return;
  turn.status=status;t.status={type:'idle'};
  logTurn(t,status==='completed'?'task_complete':'turn_aborted',turn);
  event('turn/completed',{threadId:id,turn});
  event('thread/status/changed',{threadId:id,status:t.status});
};
readline.createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);fs.appendFileSync(__dirname+'/requests.jsonl',JSON.stringify(q)+'\n');
 if(!q.method){if(approval){finish(approval.threadId);approval=null;}return;}
 if(q.method==='initialized')return;
  const p=q.params||{},pinPath=__dirname+'/native-pins.json';
  const fastPolicyPath=__dirname+'/fast-policy.json';
  const fastPolicy=fs.existsSync(fastPolicyPath)?JSON.parse(fs.readFileSync(fastPolicyPath,'utf8')):{};
  const sidePolicyPath=__dirname+'/side-policy.json';
  const sidePolicy=fs.existsSync(sidePolicyPath)?JSON.parse(fs.readFileSync(sidePolicyPath,'utf8')):{};
 const nativePins=fs.existsSync(pinPath)?JSON.parse(fs.readFileSync(pinPath,'utf8')):null;
 const pinnedSection='01984de2-8f74-7c91-a3b2-5c5e937cf318';
 const t=threads.get(p.threadId)||nativePins?.rows?.find(row=>row.id===p.threadId)||related.rows.find(row=>row.id===p.threadId);let result={};
 switch(q.method){
 case 'initialize':result={userAgent:sidePolicy.userAgent||'codex_cli_rs/0.169.0-alpha.11.1 (Windows)'};break;
 case 'project/list':result={data:[{id:'project-a',name:'隔离项目',roots:[{path:__dirname}],position:0,metadata:{}}],nextCursor:null};break;
 case 'threadSection/list':
   if(!nativePins){output({id:q.id,error:{code:-32601,message:'unsupported sections'}});return;}
   if(nativePins.sectionError){output({id:q.id,error:{code:nativePins.sectionError,message:'section lookup failed'}});return;}
   result={data:nativePins.missingSection?[]:[{id:pinnedSection,name:'已改名的置顶分区'}],nextCursor:null};break;
 case 'thread/list':
   if(p.attachedToThreadId){
     if(Object.hasOwn(sidePolicy,'attachedResponse')){result=sidePolicy.attachedResponse;break;}
     const rows=[...threads.values(),...related.rows];
     const data=rows.filter(row=>!row.ephemeral&&!!row.archived===!!p.archived
       &&(row.attachedToThreadId===p.attachedToThreadId||sidePolicy.attachedUnrelated));
     const start=Number(p.cursor||0),end=start+(sidePolicy.attachedPageSize||100);
     result={data:data.slice(start,end),nextCursor:sidePolicy.attachedCursorLoop?'1':end<data.length?String(end):null};
   }else if(p.ancestorThreadId){
     if(related.listFailure){output({id:q.id,error:{code:-32000,message:'related lookup failed'}});return;}
     const all=new Map([...threads.values(),...related.rows].map(row=>[row.id,row]));
     const belongs=row=>{const seen=new Set([row.id]);for(let parent=row.parentThreadId;parent&&!seen.has(parent);parent=all.get(parent)?.parentThreadId){if(parent===p.ancestorThreadId)return true;seen.add(parent);}return false;};
     const data=related.rows.filter(row=>!row.ephemeral&&!!row.archived===!!p.archived&&(belongs(row)||related.injectUnrelated));
     const start=Number(p.cursor||0),end=start+(related.pageSize||100);
     result={data:data.slice(start,end),nextCursor:related.cursorLoop?'1':end<data.length?String(end):null};
   }else if(p.sectionId&&nativePins){
     const data=nativePins.ids.map(id=>threads.get(id)||nativePins.rows.find(row=>row.id===id))
       .map(row=>({...row,section:{id:nativePins.wrongSection?'custom':pinnedSection,name:'Pinned'}}));
     const start=Number(p.cursor||0),end=start+(nativePins.pageSize||100);
     result={data:data.slice(start,end),nextCursor:nativePins.cursorLoop?'1':end<data.length?String(end):null};
   }else result={data:[...threads.values(),...(nativePins?.recentIds||[]).map(id=>nativePins.rows.find(row=>row.id===id))]
     .filter(row=>!row.attachedToThreadId),nextCursor:null};
   break;
 case 'thread/loaded/list':result={data:related.loaded,nextCursor:null};break;
 case 'test/seedSubagents':
   related={rows:[],loaded:[],...p};
   for(const row of related.rows)if(related.emitStarted&&row.parentThreadId)event('thread/started',{thread:row});
   for(const e of related.events||[])output(e);
   break;
 case 'thread/section/move':
   if(!nativePins){output({id:q.id,error:{code:-32601,message:'unsupported sections'}});return;}
   if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   nativePins.ids=nativePins.ids.filter(id=>id!==p.threadId);
   if(p.sectionId===pinnedSection)nativePins.ids.push(p.threadId);
   nativePins.sections={...nativePins.sections,[p.threadId]:p.sectionId};
   nativePins.moved=true;fs.writeFileSync(pinPath,JSON.stringify(nativePins));
   event('thread/section/changed',{threadId:p.threadId,sectionId:p.sectionId});break;
 case 'thread/start':{
   const id=crypto.randomUUID();const thread={id,cwd:p.cwd,name:fs.existsSync(__dirname+'/naming-fixture')?null:'隔离会话',ephemeral:false,threadSource:'user',source:'appServer',
     projectId:p.projectId,attachedToThreadId:null,status:{type:'idle'},turns:[],createdAt:1,updatedAt:1,path:__dirname+'/'+id+'.jsonl'};
   modelContexts.set(id,{items:[],developerInstructions:p.developerInstructions||'',model:p.model||'gpt-6.1-sol',
     reasoningEffort:p.config?.model_reasoning_effort||'high',permissions:permissionSnapshot(p)});
   threads.set(id,thread);result={thread,model:'gpt-6.1-sol',reasoningEffort:'high',cwd:p.cwd};
   event('thread/started',{thread});break;
 }
 case 'thread/fork':{
   if(!t||t.ephemeral){output({id:q.id,error:{code:-32600,message:'invalid fork parent'}});return;}
   const cutoff=p.lastTurnId?t.turns.findIndex(turn=>turn.id===p.lastTurnId):t.turns.length-1;
   if(p.lastTurnId&&(cutoff<0||t.turns[cutoff].status==='inProgress')){
     output({id:q.id,error:{code:-32600,message:'invalid fork turn'}});return;
   }
   const id=crypto.randomUUID(),ephemeral=p.ephemeral===true;
   const turns=ephemeral||p.attachToSource?[]:structuredClone(t.turns.slice(0,cutoff+1));
   if(!p.lastTurnId&&turns.at(-1)?.status==='inProgress')turns.at(-1).status='interrupted';
   const thread={...t,id,ephemeral,path:ephemeral?null:__dirname+'/'+id+'.jsonl',forkedFromId:p.threadId,
     parentThreadId:null,attachedToThreadId:p.attachToSource?p.threadId:null,turns,status:{type:'idle'}};
   // fork 的界面轮次可以为空，但模型历史必须保留父上下文，避免测试漏掉主任务被继续执行的问题。
   const inherited=modelContexts.get(p.threadId)||{items:[],developerInstructions:''};
   const permissions={...permissionSnapshot(p,inherited.permissions),...sidePolicy.forkPermissions};
   const model=p.model??inherited.model??'gpt-6.1-sol',reasoningEffort=p.config?.model_reasoning_effort??inherited.reasoningEffort??'high';
   modelContexts.set(id,{...inherited,items:[...inherited.items],developerInstructions:p.developerInstructions??inherited.developerInstructions,
     model,reasoningEffort,permissions});
   threads.set(id,thread);result={thread:{...thread,turns:p.excludeTurns?[]:thread.turns},model,reasoningEffort,cwd:t.cwd,...permissions};
   event('thread/started',{thread});break;
 }
 case 'thread/inject_items':{
   if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   if(sidePolicy.boundaryDelayMs){
     setTimeout(()=>{modelContexts.get(p.threadId)?.items.push(...p.items);output({id:q.id,result:{}});},sidePolicy.boundaryDelayMs);return;
   }
   if(!sidePolicy.boundaryError||sidePolicy.acceptBoundaryBeforeError)modelContexts.get(p.threadId).items.push(...p.items);
   if(sidePolicy.boundaryError){output({id:q.id,error:{code:sidePolicy.boundaryError,message:'side boundary fixture failure'}});return;}
   break;
 }
 case 'thread/backgroundTerminals/list':{
   const pth=__dirname+'/fixture-terminals.json';
   const tasks=fs.existsSync(pth)?JSON.parse(fs.readFileSync(pth,'utf8')):{};
   result={data:tasks[p.threadId]||[],nextCursor:null};break;
 }
 case 'thread/backgroundTerminals/terminate':{
   const pth=__dirname+'/fixture-terminals.json',tasks=JSON.parse(fs.readFileSync(pth,'utf8'));
   const found=tasks[p.threadId]?.find(x=>x.processId===p.processId);
   if(!found){result={terminated:false};break;}
   tasks[p.threadId]=tasks[p.threadId].filter(x=>x!==found);fs.writeFileSync(pth,JSON.stringify(tasks));
   event('item/completed',{threadId:p.threadId,turnId:'bg-turn',item:{type:'commandExecution',source:'unifiedExecStartup',
     id:found.itemId,processId:found.processId,command:found.command,status:'failed',exitCode:-1,
     aggregatedOutput:'A\r\n',durationMs:100,completedAtMs:1000}});
   result={terminated:true};break;
 }
 case 'thread/unsubscribe':
   if(sidePolicy.idleEventBurst)for(let index=0;index<1024;index++)event('thread/status/changed',{threadId:'idle-background',status:{type:'idle'}});
   if(sidePolicy.idleUnsubscribeError){output({id:q.id,error:{code:-32000,message:'idle unsubscribe outcome unknown'}});return;}
   if(t?.ephemeral&&sidePolicy.unsubscribeError){output({id:q.id,error:{code:sidePolicy.unsubscribeError,message:'side unsubscribe fixture failure'}});return;}
   if(!t){result={status:'notLoaded'};break;}
   if(t.ephemeral){threads.delete(p.threadId);modelContexts.delete(p.threadId);}else t.status={type:'notLoaded'};
   event('thread/closed',{threadId:p.threadId});result={status:'unsubscribed'};break;
 case 'thread/read': if(!t){output({id:q.id,error:{code:-32600,message:'unknown thread'}});return;}
   if(sidePolicy.readFailures?.includes(p.threadId)){output({id:q.id,error:{code:-32000,message:'isolated side read failure'}});return;}
   if(fastPolicy.finishCompactionRead){
     const count=(boundaryReads.get(p.threadId)||0)+1;boundaryReads.set(p.threadId,count);
     if(count===2){const snapshot=structuredClone(t);finish(p.threadId);
       setTimeout(()=>output({id:q.id,result:{thread:snapshot,readState:{firstUnread:null,revision:'r1'}}}),200);return;}
   }
   if(nativePins?.confirmFailure&&nativePins.moved){output({id:q.id,error:{code:-32000,message:'confirmation failed'}});return;}
   if(t.ephemeral&&p.includeTurns&&related.snapshotError){output({id:q.id,error:related.snapshotError});return;}
   const sectionId=nativePins?.ids.includes(p.threadId)?pinnedSection:nativePins?.sections?.[p.threadId];
   const readThread=related.rows.includes(t)?{...t,turns:p.includeTurns?t.turns||[]:[]}:t;
   result={thread:nativePins?{...readThread,section:sectionId?{id:sectionId,name:'Section'}:null}
     :{...readThread,...sidePolicy.readOverrides?.[p.threadId]},
     readState:{firstUnread:null,revision:'r1'}};break;
 case 'thread/resume':
   if(t?.name==='external-writer'){output({id:q.id,error:{code:-32600,message:`thread ${p.threadId} already has an active writer`}});return;}
   result={thread:t,model:'gpt-6.1-sol',reasoningEffort:'high'};break;
 case 'thread/turns/list':
   if(t?.ephemeral&&related.ephemeralHistoryUnavailable){output({id:q.id,error:{code:-32600,message:'ephemeral threads do not support thread/turns/list'}});return;}
    result=pageRows(t?.turns||[],p,'turns');
    if(sidePolicy.sideUserMessagePending&&(t?.ephemeral||t?.attachedToThreadId))
      result.data=result.data.map(turn=>({...turn,items:turn.items.filter(item=>item.type!=='userMessage')}));
    break;
 case 'thread/items/list':{
   result=pageRows(t.turns.find(turn=>turn.id===p.turnId)?.items||[],p,'items');
   result.data=result.data.map(item=>({turnId:t.foreignHistoryTurn?'unrelated-turn':p.turnId,item}));
   if(t.historyCursorLoop&&p.cursor==='items:80')result.nextCursor='items:40';
   break;
 }
 case 'test/seedHistory':
   if(p.finish){finish(p.threadId,p.status||'completed');break;}
   if(p.nativeStatus&&t){t.status=p.nativeStatus;event('thread/status/changed',{threadId:p.threadId,status:t.status});break;}
   for(const frame of p.events||[])output(frame);
   for(const context of p.contexts||[])if(t?.path)fs.appendFileSync(t.path,JSON.stringify({type:'turn_context',payload:context})+'\n');
   if(!p.turns)break;
   t.turns=p.turns;t.historyCursorLoop=p.cursorLoop===true;t.foreignHistoryTurn=p.foreignTurn===true;
   t.status={type:t.turns.some(turn=>turn.status==='inProgress')?'active':'idle'};
   event('thread/status/changed',{threadId:p.threadId,status:t.status});break;
 case 'thread/goal/get':result={goal:goals.get(p.threadId)||null};break;
 case 'thread/goal/set':{
   const goal={...(goals.get(p.threadId)||{createdAt:1,tokensUsed:0,timeUsedSeconds:0,tokenBudget:null}),...p,updatedAt:2};
   goals.set(p.threadId,goal);result={goal};event('thread/goal/updated',{threadId:p.threadId,goal});break;
 }
 case 'thread/goal/clear':goals.delete(p.threadId);event('thread/goal/cleared',{threadId:p.threadId});break;
 case 'turn/start':{
   const context=modelContexts.get(p.threadId);
   if(context){
     context.model=p.model??context.model;context.reasoningEffort=p.effort??context.reasoningEffort;
     context.permissions=permissionSnapshot(p,context.permissions);
     context.items.push({type:'message',role:'user',content:p.input.map(item=>item.type==='text'?{type:'input_text',text:item.text}:item)});
     fs.appendFileSync(__dirname+'/model-inputs.jsonl',JSON.stringify({threadId:p.threadId,...context})+'\n');
   }
   const turn={id:crypto.randomUUID(),status:'inProgress',items:[{id:crypto.randomUUID(),type:'userMessage',content:p.input,clientUserMessageId:p.clientUserMessageId}]};
   if(t.path)fs.appendFileSync(t.path,JSON.stringify({type:'turn_context',payload:{turn_id:turn.id,
     collaboration_mode:p.collaborationMode||{mode:'default',settings:{developer_instructions:null}}}})+'\n');
   t.turns.push(turn);t.status={type:'active'};logTurn(t,'task_started',turn);
    // 侧边回执可能先到、正文条目仍未同步；回归测试不能总在 turn/started 中提前提供完整用户输入。
    const started=(t.ephemeral||t.attachedToThreadId)&&sidePolicy.sideUserMessagePending?{...turn,items:[]}:turn;
    event('turn/started',{threadId:p.threadId,turn:started});result={turn:started};
   const prompt=p.input.find(i=>i.type==='text')?.text||'';
   if(prompt.includes('uncertain')){
     setTimeout(()=>finish(p.threadId),20);
     output({id:q.id,error:{code:-32603,message:'test failure after acceptance'}});return;
   }
   if(prompt.includes('approval')){
     approval={threadId:p.threadId};output({id:q.id,method:'item/commandExecution/requestApproval',
       params:{threadId:p.threadId,turnId:turn.id,itemId:'command-a',command:'echo test',availableDecisions:['accept','decline']}});
   }else if(!prompt.includes('wait'))setTimeout(()=>finish(p.threadId),prompt.includes('linger')?500:20);
   break;
 }
 case 'turn/steer':result={turnId:t.turns.at(-1).id};break;
 case 'turn/interrupt':finish(p.threadId,'interrupted');break;
 case 'thread/compact/start':{
   if(fastPolicy.compactReject){output({id:q.id,error:{code:-32600,message:'compaction rejected before execution'}});return;}
   if(fastPolicy.nativeCompactionTurns){
     const compact=()=>{
       const turn={id:crypto.randomUUID(),status:'inProgress',items:[]},item={id:crypto.randomUUID(),type:'contextCompaction'};
       t.turns.push(turn);t.status={type:'active'};logTurn(t,'task_started',turn);
       event('turn/started',{threadId:p.threadId,turn});
       event('item/started',{threadId:p.threadId,turnId:turn.id,item});
       setTimeout(()=>{
         if(turn.status!=='inProgress')return;
         const status=fastPolicy.compactOutcome||'completed';
         if(status==='completed')event('item/completed',{threadId:p.threadId,turnId:turn.id,item});
         finish(p.threadId,status);
       },fastPolicy.compactDelayMs||20);
     };
     if(fastPolicy.compactReplyFirst){output({id:q.id,result:{}});setImmediate(compact);return;}
     compact();break;
   }
   event('item/started',{threadId:p.threadId,turnId:'compact',item:{id:'compact',type:'contextCompaction'}});
   setTimeout(()=>event('item/completed',{threadId:p.threadId,turnId:'compact',item:{id:'compact',type:'contextCompaction'}}),fastPolicy.compactDelayMs||20);break;
 }
 case 'thread/name/set':
   if(t.forkedFromId&&t.name==='reject-fork-name'){output({id:q.id,error:{code:-32000,message:'name fixture failure'}});return;}
   t.name=p.name;break;
 case 'thread/revert':{
   const index=t.turns.findIndex(turn=>turn.id===p.beforeTurnId);
   if(index<0||t.turns.some(turn=>turn.status==='inProgress')){
     output({id:q.id,error:{code:-32600,message:'invalid history revert'}});return;
   }
   t.turns=t.turns.slice(0,index);result={thread:t};
   event('thread/reverted',{threadId:p.threadId});break;
 }
  case 'thread/delete':
    if(t?.name==='reject-delete'){output({id:q.id,error:{code:-32001,message:'fixture deletion rejected'}});return;}
    if(t?.name==='busy-delete'){output({id:q.id,error:{code:-32600,message:`thread ${p.threadId} already has an active writer`}});return;}
    if(fs.existsSync(__dirname+'/delete-policy.json')){
      const policy=JSON.parse(fs.readFileSync(__dirname+'/delete-policy.json','utf8'));
      const complete=()=>{
        if(policy.blockStore){
          fs.writeFileSync(__dirname+'/test-storage-codex.blocked','blocked');
        }
        if(policy.error){output({id:q.id,error:policy.error});return;}
        if(policy.disconnect){process.exit(0);return;}
        if(policy.malformed){output({id:q.id,result:null});return;}
        threads.delete(p.threadId);related.rows=related.rows.filter(row=>row.id!==p.threadId);
        if(policy.notification)event('thread/deleted',{threadId:p.threadId});
        output({id:q.id,result:{}});
      };
      setTimeout(complete,policy.delayMs||0);return;
    }
    threads.delete(p.threadId);related.rows=related.rows.filter(row=>row.id!==p.threadId);break;
 case 'thread/readState/update':result={readState:{firstUnread:null,revision:'r2'}};break;
 case 'skills/list':result={data:p.cwds.map(cwd=>({cwd,skills:[],errors:[]}))};break;
 case 'model/list':result={data:[{id:'gpt-6.1-sol',model:'gpt-6.1-sol',serviceTiers:fastPolicy.noTiers?[]:[{id:'priority',name:'Fast'}],
   ...(fastPolicy.modelFlagsDisabled?{supports_fast:false,fastModeSupported:false}:{}),
   supportedReasoningEfforts:[{reasoningEffort:'high'}]}],nextCursor:null};break;
 case 'account/read':result={account:{type:fastPolicy.accountType||'apiKey'}};break;
 case 'configRequirements/read':result=fastPolicy.requirementsMalformed?{requirements:'unknown'}:fastPolicy.requirementsUnknown?{}:
   {requirements:fastPolicy.requirementsDenied?{featureRequirements:{fast_mode:false}}:null};break;
 case 'config/read':result={config:{model:'gpt-6.1-sol',model_reasoning_effort:'high',model_provider:fastPolicy.provider||'test',
   developer_instructions:sidePolicy.developerInstructions??null,
   approval_policy:fastPolicy.approvalPolicy||'on-request',sandbox_mode:fastPolicy.sandboxMode||'workspace-write',
   sandbox_workspace_write:{writable_roots:[],network_access:false},
   features:{fast_mode:fastPolicy.configFast!==false},service_tier:fastPolicy.defaultTier||null}};break;
 default: output({id:q.id,error:{code:-32601,message:'unsupported: '+q.method}});return;
 }
 if(q.method==='thread/read'&&sidePolicy.idleReadDelayMs&&p.threadId===sidePolicy.idleReadId){
   setTimeout(()=>output({id:q.id,result}),sidePolicy.idleReadDelayMs);return;
 }
 output({id:q.id,result});
});
"#).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .arg(&script)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut process =
        crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap();
    process.codex_home = Some(directory.path().join("codex-home"));
    authorization
        .controller
        .harness
        .install_test_process(process)
        .await;
    (directory, authorization)
}

#[tokio::test]
async fn harness_history_running_turn_restores_all_messages() {
    let (directory, authorization, id) =
        harness_history_fixture("inProgress", false, false).await;
    let controller = &authorization.controller;
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let turn = &history["data"][0];
    assert_eq!(turn["items"].as_array().unwrap().len(), 114);
    assert_eq!(turn["items"][0]["content"][0]["text"], "继续");
    assert_eq!(turn["items"][113]["id"], "item-113");
    assert_eq!(turn["itemsView"], "full");
    assert_eq!(turn["itemsComplete"], true);
    assert_eq!(turn["itemsPageComplete"], true);
    assert!(turn["itemsNextCursor"].is_null());
    let requests = harness_history_requests(directory.path());
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1]["params"]["cursor"], "items:40");
    assert_eq!(requests[2]["params"]["cursor"], "items:80");
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_finished_turn_keeps_input_and_advances_item_cursor() {
    for status in ["completed", "interrupted"] {
        let (directory, authorization, id) =
            harness_history_fixture(status, false, false).await;
        let controller = &authorization.controller;
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        let turn = &history["data"][0];
        assert_eq!(turn["items"].as_array().unwrap().len(), 42);
        assert_eq!(turn["items"][0]["content"][0]["text"], "继续");
        assert_eq!(turn["items"][0]["remoteHistoryContext"], true);
        assert_eq!(turn["itemsView"], "summary");
        assert_eq!(turn["itemsComplete"], false);
        assert_eq!(turn["itemsPageComplete"], true);
        assert_eq!(turn["itemsNextCursor"], "items:40");
        assert_eq!(turn["newestSnapshotItemId"], "item-113");
        assert_eq!(
            history["itemsPaginationByTurnId"]["history-turn"]["nextCursor"],
            turn["itemsNextCursor"]
        );
        let mut ids: std::collections::HashSet<String> = turn["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_owned())
            .collect();
        let mut cursor = turn["itemsNextCursor"].clone();
        for expected in ["items:80", ""] {
            let page = controller.call_authorized("history",
                json!({"threadId":id,"turnId":"history-turn","itemCursor":cursor,"turnStatus":status}),
                &authorization).await.unwrap();
            assert_ne!(page["itemsNextCursor"], cursor);
            assert_eq!(page["itemsNextCursor"].as_str().unwrap_or(""), expected);
            ids.extend(
                page["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| item["id"].as_str().unwrap().to_owned()),
            );
            cursor = page["itemsNextCursor"].clone();
            assert_eq!(page["itemsComplete"], cursor.is_null());
        }
        assert_eq!(ids.len(), 114);
        let requests = harness_history_requests(directory.path());
        assert_eq!(requests.len(), 4, "终态轮次只补开头，较早过程仍按需翻页");
        assert_eq!(requests[1]["params"]["sortDirection"], "asc");
        assert_eq!(requests[2]["params"]["cursor"], "items:40");
        assert_eq!(requests[3]["params"]["cursor"], "items:80");
        controller.harness.enabled.store(false, Ordering::Release);
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_history_rejects_cursor_cycles_and_invalid_client_cursor() {
    let (directory, authorization, id) =
        harness_history_fixture("inProgress", true, false).await;
    let controller = &authorization.controller;
    let error = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("游标循环"));
    assert_eq!(harness_history_requests(directory.path()).len(), 3);
    let error = controller
        .call_authorized(
            "history",
            json!({"threadId":id,"turnId":"history-turn","itemCursor":42}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert_eq!(error.downcast_ref::<ApiError>().unwrap().code, 400);
    assert_eq!(harness_history_requests(directory.path()).len(), 3);
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_rejects_items_from_another_turn() {
    let (_directory, authorization, id) =
        harness_history_fixture("completed", false, true).await;
    let controller = &authorization.controller;
    let error = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("归属"));
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

async fn harness_history_fixture(
    status: &str,
    cursor_loop: bool,
    foreign_turn: bool,
) -> (tempfile::TempDir, HarnessAuthorization, String) {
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
    let id = created["threadId"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let items: Vec<_> = (0..114).map(|index| {
        let item_id = format!("item-{index:03}");
        if index == 0 {
            json!({"id":item_id,"type":"userMessage","content":[{"type":"text","text":"继续"}]})
        } else if index == 1 || index == 113 {
            json!({"id":item_id,"type":"agentMessage","text":if index==1 {"开始处理"} else {"处理完成"}})
        } else {
            json!({"id":item_id,"type":"commandExecution","command":"echo check","status":"completed"})
        }
    }).collect();
    controller.harness.seed_test_history(
        json!({"threadId":id,"turns":[{"id":"history-turn","status":status,"startedAt":1000,"items":items}],
            "cursorLoop":cursor_loop,"foreignTurn":foreign_turn})).await.unwrap();
    (directory, authorization, id)
}

fn harness_engine_requests(directory: &FsPath) -> Vec<Value> {
    std::fs::read_to_string(directory.join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

#[tokio::test]
async fn background_task_api_confirms_native_receipts_and_excludes_foreground_terminals() {
    let (directory, auth) = harness_fixture().await;
    let ctrl = &auth.controller;
    let created = ctrl.call_authorized("create", json!({"projectId":"project-a","prompt":"ready"}), &auth).await.unwrap();
    let id = created["threadId"].as_str().unwrap();
    let home = directory.path().join("codex-home");
    let sessions = home.join("sessions");
    std::fs::create_dir_all(&sessions).unwrap();
    let path = sessions.join("rollout-test.jsonl");
    let rows = [
        json!({"type":"session_meta","payload":{"id":id}}),
        json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn"}}),
        json!({"type":"response_item","timestamp":"2026-11-30T00:00:00Z","payload":{
            "type":"function_call","name":"exec_command","call_id":"B","arguments":"{\"cmd\":\"background\"}"}}),
        json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"B",
            "output":"Chunk ID: test\nWall time: 10 seconds\nProcess running with session ID 222\nOutput:\nstarted"}}),
    ];
    std::fs::write(&path, rows.iter().map(|row| format!("{row}\n")).collect::<String>()).unwrap();
    let db = rusqlite::Connection::open(home.join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)").unwrap();
    db.execute("INSERT INTO threads VALUES (?1,?2)", rusqlite::params![id,path.to_string_lossy()]).unwrap();
    drop(db);
    std::fs::write(directory.path().join("fixture-terminals.json"), json!({
        (id):[{"itemId":"A","processId":"111","command":"ordinary"},
            {"itemId":"B","processId":"222","command":"background"}]
    }).to_string()).unwrap();
    let active = ctrl.call_authorized("backgroundTasks",json!({"threadId":id}),&auth).await.unwrap();
    assert_eq!(active["supported"],true);
    assert_eq!(active["items"].as_array().unwrap().len(),1);
    assert_eq!(active["items"][0]["id"],"B");
    assert_eq!(active["items"][0]["canStop"],false);
    assert!(active["items"][0].get("_processId").is_none());
    let sidebar_running = ctrl.call_authorized("sidebar", json!({}), &auth).await.unwrap();
    let sidebar_row = sidebar_running["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .expect("Codex 会话应出现在侧栏");
    assert_eq!(
        sidebar_row["backgroundTaskItems"].as_array().map(Vec::len),
        Some(1),
        "侧栏仅应包含已核对原生转后台回执的运行中任务，不含普通前台命令"
    );
    assert_eq!(sidebar_row["backgroundTaskItems"][0]["id"], "B");
    let detail_running = ctrl.call_authorized("thread", json!({"threadId": id}), &auth).await.unwrap();
    assert_eq!(
        detail_running["thread"]["backgroundTaskItems"].as_array().map(Vec::len),
        Some(1),
        "详情接口应同步返回 backgroundTaskItems，防止持久侧边 reloadThread 闪烁"
    );
    assert_eq!(detail_running["thread"]["backgroundTaskItems"][0]["id"], "B");
    let history = ctrl.call_authorized("backgroundTaskRecords",json!({"threadId":id}),&auth).await.unwrap();
    assert_eq!(history["records"],json!([]));
    let end = json!({"type":"event_msg","payload":{"type":"item_completed","thread_id":id,"turn_id":"turn",
        "started_at_ms":1000,"completed_at_ms":2000,
        "item":{"type":"CommandExecution","id":"B","process_id":"222","status":"completed","exit_code":0,
            "aggregated_output":"final output"}}});
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
    writeln!(file,"{end}").unwrap();
    drop(file);
    let history = ctrl.call_authorized("backgroundTaskRecords",json!({"threadId":id}),&auth).await.unwrap();
    assert_eq!(history["records"].as_array().unwrap().len(),1);
    assert_eq!(history["records"][0]["status"],"completed");
    assert!(history["records"][0].get("output").is_none());
    let detail = ctrl.call_authorized("backgroundTaskDetail",json!({"threadId":id,"taskId":"B"}),&auth).await.unwrap();
    assert_eq!(detail["task"]["output"],"final output");
    assert_eq!(detail["task"]["outputKind"],"final");
    let active = ctrl.call_authorized("backgroundTasks",json!({"threadId":id}),&auth).await.unwrap();
    assert_eq!(active["items"],json!([]),"迟到的终端快照不能复活已完成任务");
    let sidebar_done = ctrl.call_authorized("sidebar", json!({}), &auth).await.unwrap();
    let sidebar_done_row = sidebar_done["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .expect("Codex 会话应出现在侧栏");
    assert_eq!(
        sidebar_done_row["backgroundTaskItems"],
        json!([]),
        "后台任务完成后侧栏应撤下运行中任务明细"
    );
    let detail_done = ctrl.call_authorized("thread", json!({"threadId": id}), &auth).await.unwrap();
    assert_eq!(detail_done["thread"]["backgroundTaskItems"], json!([]));
    let requests=harness_engine_requests(directory.path());
    assert!(!requests.iter().any(|q| q["method"]=="thread/backgroundTerminals/terminate" || q["method"]=="turn/interrupt"));
    ctrl.harness.enabled.store(false, Ordering::Release);
    ctrl.harness.release().await;
}

#[tokio::test]
async fn background_task_api_rejects_codex_terminals_and_quarantines_legacy_records() {
    let (directory,auth)=harness_fixture().await;
    let ctrl=&auth.controller;
    let created=ctrl.call_authorized("create",json!({"projectId":"project-a","prompt":"ready"}),&auth).await.unwrap();
    let t=created["threadId"].as_str().unwrap();
    let other=ctrl.call_authorized("create",json!({"projectId":"project-a","prompt":"other"}),&auth).await.unwrap();
    let other=other["threadId"].as_str().unwrap();
    std::fs::write(directory.path().join("fixture-terminals.json"),serde_json::to_vec(&json!({
        (t):[{"itemId":"A","processId":"111","command":"first"},{"itemId":"B","processId":"222","command":"second"}],
        (other):[{"itemId":"A","processId":"333","command":"separate"}]})).unwrap()).unwrap();
    let legacy=json!({"id":"A","status":"completed","elapsedMs":522,"exitCode":0,
        "command":"git status --short --branch","nativeProcessId":"111"});
    ctrl.harness.seed_test_background_records(t,vec![legacy.clone(),
        json!({"id":"B","status":"unknown","nativeProcessId":"222"})]).await.unwrap();
    ctrl.harness.seed_test_background_records(other,vec![json!({
        "id":"A","status":"completed","command":"separate"})]).await.unwrap();
    for id in [t,other] {
        for action in ["backgroundTasks","backgroundTaskRecords"] {
            let failure=ctrl.call_authorized(action,json!({"threadId":id}),&auth).await.unwrap_err();
            assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code,503);
            assert!(failure.to_string().contains("原生后台任务回执"),"旧终端记录不能冒充后台任务历史");
        }
        for task in ["A","B"] {
            let failure=ctrl.call_authorized("backgroundTaskDetail",json!({"threadId":id,"taskId":task}),&auth).await.unwrap_err();
            assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code,503);
            assert!(failure.to_string().contains("普通命令"));
        }
    }
    let payload=json!({"threadId":t,"taskId":"A","token":"legacy-token"});
    assert!(validate_background_task("stopBackgroundTask",&json!({"threadId":t,"taskId":"A","token":"a","processId":"333"})).is_err());
    ctrl.access_policy.write().unwrap().read_only=true;
    assert!(ctrl.call_authorized("stopBackgroundTask",payload.clone(),&auth).await.is_err());
    ctrl.access_policy.write().unwrap().read_only=false;
    let stopped=ctrl.call_authorized("stopBackgroundTask",payload,&auth).await.unwrap_err();
    assert_eq!(stopped.downcast_ref::<ApiError>().unwrap().code,409);
    assert!(stopped.to_string().contains("普通命令"));
    // 旧记录由安装程序归档；业务库和后台任务接口均不读取它们。
    let saved:Value=serde_json::from_slice(&crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap()).unwrap();
    assert!(saved.get("taskRecords").is_none(),"主存档不再携带旧后台任务记录");
    let kept:Value=serde_json::from_slice(&std::fs::read(directory.path().join("migrations/test-background-records.json")).unwrap()).unwrap();
    assert_eq!(kept[t][0],legacy,"隔离旧记录不能删除或改写");
    assert_eq!(kept[t].as_array().unwrap().len(),2);
    assert_eq!(kept[other][0]["command"],"separate");
    let requests=harness_engine_requests(directory.path());
    assert!(!requests.iter().any(|q|q["method"].as_str().is_some_and(|m|
        m.starts_with("thread/backgroundTerminals/")||m=="thread/items/list"||m=="turn/interrupt")),
        "后台任务入口不得查询并误收终端，也不能补查旧记录或停止普通命令");
    ctrl.harness.enabled.store(false, Ordering::Release);ctrl.harness.release().await;
}

#[tokio::test]
async fn harness_external_writer_read_preserves_history_and_recovers_without_resume() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    controller
        .harness
        .seed_test_subagents(json!({"rows":[{
            "id":id,"name":"外部持有的会话","cwd":directory.path(),"ephemeral":false,
            "threadSource":"user","source":"vscode","status":{"type":"idle"},
            "turns":[],"createdAt":1,"updatedAt":1
        }]}))
        .await
        .unwrap();
    let read = || controller.call_authorized("thread", json!({"threadId":id}), &authorization);
    let initial = read().await.unwrap();
    assert_eq!(initial["thread"]["externalWriter"], false);
    let locks = directory.path().join("codex-home/thread-writer-locks");
    assert!(!locks.exists(), "读取不能创建原生锁目录");
    std::fs::create_dir_all(&locks).unwrap();
    let lock_path = locks.join(format!("{id}.lock"));
    let owner = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(&lock_path)
        .unwrap();
    std::fs::write(&lock_path, b"native-lock-marker").unwrap();
    assert_eq!(
        read().await.unwrap()["thread"]["externalWriter"],
        false,
        "未被加锁的残留文件不能显示外部占用"
    );
    owner.lock().unwrap();
    let blocked = read().await.unwrap();
    assert_eq!(blocked["thread"]["externalWriter"], true);
    assert_eq!(blocked["thread"]["readOnly"], true);
    assert_eq!(
        blocked["thread"]["readOnlyReason"],
        "请先在那边关闭会话，才能在这里继续。"
    );
    controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    owner.unlock().unwrap();
    let released = read().await.unwrap();
    assert_eq!(released["thread"]["externalWriter"], false);
    assert_eq!(released["thread"]["readOnly"], false);
    assert_eq!(std::fs::read(&lock_path).unwrap(), b"native-lock-marker");
    assert!(
        harness_engine_requests(directory.path())
            .iter()
            .all(|frame| !matches!(
                frame["method"].as_str(),
                Some(
                    "thread/resume"
                        | "turn/start"
                        | "thread/fork"
                        | "thread/delete"
                        | "thread/unsubscribe"
                )
            )),
        "检查和重试只读取，不产生写操作"
    );
    // 模拟原生连接已由本服务恢复并持有 writer；同代次的锁不能阻止本服务继续输入。
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"测试自身写入者"}),
            &authorization,
        )
        .await
        .unwrap();
    owner.lock().unwrap();
    let own = read().await.unwrap();
    assert_eq!(own["thread"]["externalWriter"], false);
    assert_eq!(own["thread"]["readOnly"], false);
    owner.unlock().unwrap();
    drop(owner);
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

fn harness_history_requests(directory: &FsPath) -> Vec<Value> {
    harness_engine_requests(directory)
        .into_iter()
        .filter(|frame| frame["method"] == "thread/items/list")
        .collect()
}

#[tokio::test]
async fn harness_fork_history_is_persistent_inclusive_paginated_and_idempotent() {
    let (directory, authorization, id) =
        harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let turns: Vec<_> = (0..105).map(|index| json!({
        "id":format!("fork-turn-{index}"),"status":"completed",
        "items":[{"id":format!("fork-user-{index}"),"type":"userMessage",
            "content":[{"type":"text","text":format!("问题 {index}")}]},
            {"id":format!("fork-agent-{index}"),"type":"agentMessage","text":format!("回复 {index}")}]
    })).collect();
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"turns":turns}))
        .await
        .unwrap();
    let payload = json!({"threadId":id,"turnId":"fork-turn-1"});
    let mut receipt = controller
        .execute(
            authorization.device.clone(),
            "fork-once".into(),
            "forkThread".into(),
            payload.clone(),
        )
        .await
        .unwrap();
    // HTTP 等待窗口可能先返回 pending；后续只能核对同一请求，不能重新生成分支操作 ID。
    tokio::time::timeout(Duration::from_secs(90), async {
        while receipt["state"] == "pending" {
            tokio::time::sleep(Duration::from_millis(100)).await;
            receipt = controller
                .execute(
                    authorization.device.clone(),
                    "fork-once".into(),
                    "forkThread".into(),
                    payload.clone(),
                )
                .await
                .unwrap();
        }
    })
    .await
    .unwrap();
    assert_eq!(receipt["state"], "completed");
    let result = &receipt["result"];
    let branch = result["threadId"].as_str().unwrap();
    assert_ne!(branch, id);
    assert_eq!(result["sourceThreadId"], id);
    let replay = controller
        .execute(
            authorization.device.clone(),
            "fork-once".into(),
            "forkThread".into(),
            payload,
        )
        .await
        .unwrap();
    assert_eq!(replay, receipt);
    let history = controller
        .call_authorized("history", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    assert_eq!(history["data"][0]["id"], "fork-turn-1");
    assert_eq!(history["data"][1]["id"], "fork-turn-0");
    let detail = controller
        .call_authorized("thread", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["ephemeral"], false);
    assert_eq!(detail["thread"]["capabilities"]["forkThread"], true);
    assert_eq!(detail["thread"]["forkedFrom"]["threadId"], id);
    assert_eq!(detail["thread"]["title"], "隔离会话 (2)");
    assert_eq!(
        std::fs::canonicalize(detail["thread"]["cwd"].as_str().unwrap()).unwrap(),
        std::fs::canonicalize(directory.path()).unwrap()
    );
    let original = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(original["data"][0]["id"], "fork-turn-104");
    let persisted: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(persisted["forkSources"][branch]["threadId"], id);
    let before_latest = harness_engine_requests(directory.path());
    let write_count = before_latest
        .iter()
        .filter(|frame| frame["method"] == "turn/start")
        .count();
    let latest = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let latest_detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(latest_detail["thread"]["title"], "隔离会话 (3)");
    let latest_history = controller
        .call_authorized(
            "history",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(latest_history["data"][0]["id"], "fork-turn-104");
    let requests = harness_engine_requests(directory.path());
    let forks: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "thread/fork")
        .collect();
    assert_eq!(forks.len(), 2);
    assert_eq!(forks[0]["params"]["lastTurnId"], "fork-turn-1");
    assert_eq!(forks[0]["params"]["ephemeral"], false);
    assert_eq!(forks[0]["params"]["excludeTurns"], true);
    assert!(forks[1]["params"].get("lastTurnId").is_none());
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        write_count
    );
    assert!(
        !requests
            .iter()
            .any(|frame| frame["method"] == "thread/revert")
    );
    assert!(
        requests
            .iter()
            .any(|frame| frame["method"] == "thread/turns/list"
                && frame["params"]["cursor"] == "turns:100")
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_fork_guards_side_running_foreign_turn_and_destination() {
    let (directory, authorization, id) =
        harness_history_fixture("inProgress", false, false).await;
    let controller = &authorization.controller;
    // 侧边会话从主会话最近轮次的原生 turn_context 继承协作模式（5936c9c8），夹具补写这条记录，
    // 否则下面的 createSideThread 会因缺少模式记录返回 503。
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"contexts":[{"turn_id":"history-turn",
            "collaboration_mode":{"mode":"default","settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    for payload in [
        json!({"threadId":id,"turnId":"history-turn"}),
        json!({"threadId":id,"turnId":"foreign-turn"}),
        json!({"threadId":id,"cwd":"C:/other"}),
        json!({"threadId":id,"worktree":true}),
        json!({"threadId":id,"ephemeral":true}),
    ] {
        assert!(
            controller
                .call_authorized("forkThread", payload, &authorization)
                .await
                .is_err()
        );
    }
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/fork")
    );
    // 最新分支不停止源会话；只有新分支中的执行轮次变成中断快照。
    let latest = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let original = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(original["data"][0]["status"], "inProgress");
    let branch = controller
        .call_authorized(
            "history",
            json!({"threadId":latest["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(branch["data"][0]["status"], "interrupted");
    let side = controller
        .call_authorized("createSideThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let side_id = side["threadId"].as_str().unwrap();
    assert!(
        controller
            .call_authorized("forkThread", json!({"threadId":side_id}), &authorization)
            .await
            .is_err()
    );
    let requests = harness_engine_requests(directory.path());
    assert!(!requests.iter().any(
        |frame| frame["method"] == "thread/fork" && frame["params"]["threadId"] == side_id
    ));
    assert!(
        !requests
            .iter()
            .any(|frame| frame["method"] == "turn/interrupt")
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_fork_name_failure_keeps_created_thread_and_inherits_permissions() {
    let (directory, authorization, id) =
        harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"reject-fork-name"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":id,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap();
    let result = controller
        .call_authorized("forkThread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(result["ok"], true);
    assert!(
        result["warning"]
            .as_str()
            .unwrap()
            .contains("标题设置未确认")
    );
    let branch = result["threadId"].as_str().unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":branch}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "full-access");
    let requests = harness_engine_requests(directory.path());
    let fork = requests
        .iter()
        .find(|frame| frame["method"] == "thread/fork")
        .unwrap();
    assert_eq!(fork["params"]["sandbox"], "danger-full-access");
    assert_eq!(
        requests
            .iter()
            .filter(|frame| frame["method"] == "thread/fork")
            .count(),
        1
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_edit_reverts_paginated_suffix_and_preserves_original_inputs() {
    let (directory, authorization, id) =
        harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let turns: Vec<_> = (0..105).map(|index| json!({
        "id":format!("round-{index}"),"status":"completed","startedAt":1000+index,
        "items":[{"id":format!("user-{index}"),"type":"userMessage","content":[
            {"type":"text","text":format!("问题 {index}"),"text_elements":[{"start":0,"end":1}]},
            {"type":"image","url":"data:image/png;base64,fixture"},
            {"type":"skill","name":"review","path":"C:/fixture/SKILL.md"}
        ]}]
    })).collect();
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"turns":turns}))
        .await
        .unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["capabilities"]["messageEditHistory"], true);
    assert_eq!(detail["thread"]["messageEditReady"], true);
    let first_page = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        first_page["data"][0]["items"][0]["messageMetadata"]["editable"],
        true
    );
    let older = controller
        .call_authorized(
            "history",
            json!({"threadId":id,"cursor":"turns:102"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(older["data"][1]["id"], "round-1");
    assert_eq!(
        older["data"][1]["items"][0]["messageMetadata"]["editable"],
        true
    );
    let payload = json!({"threadId":id,"turnId":"round-1","messageId":"user-1",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"historical-edit",
        "prompt":"修改较早的问题","model":"gpt-6.1-sol","reasoningEffort":"low"});
    let result = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(result["deliveryState"], "accepted");
    assert_eq!(result["clientUserMessageId"], "historical-edit");
    let replay = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(replay, result);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    assert_eq!(history["data"][1]["id"], "round-0");
    assert!(!history["data"].to_string().contains("user-1\""));
    let requests = harness_engine_requests(directory.path());
    let edits: Vec<_> = requests
        .iter()
        .filter(|frame| frame["method"] == "thread/revert")
        .collect();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0]["params"]["beforeTurnId"], "round-1");
    assert!(
        requests
            .iter()
            .any(|frame| frame["method"] == "thread/turns/list"
                && frame["params"]["cursor"] == "turns:100")
    );
    let start = requests
        .iter()
        .rfind(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["input"][0]["text"], "修改较早的问题");
    assert_eq!(start["params"]["input"][0]["text_elements"], json!([]));
    assert_eq!(
        start["params"]["input"].as_array().unwrap()[1..],
        turns[1]["items"][0]["content"].as_array().unwrap()[1..]
    );
    assert_eq!(start["params"]["effort"], "low");
    assert!(!requests.iter().any(
        |frame| frame["method"] == "thread/read" && frame["params"]["includeTurns"] == true
    ));
    let mut collision = payload;
    collision["prompt"] = json!("同 ID 不同内容");
    assert!(
        controller
            .call_authorized("editMessage", collision, &authorization)
            .await
            .is_err()
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_edit_rejects_stale_foreign_and_running_targets_before_revert() {
    let (directory, authorization, id) =
        harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let baseline = json!({"threadId":id,"turnId":"history-turn","messageId":"item-000",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"stale-edit","prompt":"新内容"});
    let mut stale = baseline.clone();
    stale["historyHead"] = json!("old-history-head");
    assert!(
        controller
            .call_authorized("editMessage", stale, &authorization)
            .await
            .is_err()
    );
    let mut foreign = baseline.clone();
    foreign["messageId"] = json!("another-message");
    assert!(
        controller
            .call_authorized("editMessage", foreign, &authorization)
            .await
            .is_err()
    );
    controller.harness.seed_test_history(json!({"threadId":id,"turns":[{
        "id":"history-turn","status":"inProgress","items":[{"id":"item-000","type":"userMessage",
            "content":[{"type":"text","text":"继续"}]}]
    }]})).await.unwrap();
    assert!(
        controller
            .call_authorized("editMessage", baseline, &authorization)
            .await
            .is_err()
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/revert")
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_edit_unknown_send_confirms_only_the_same_new_message_without_replay() {
    let (directory, authorization, id) =
        harness_history_fixture("completed", false, false).await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let payload = json!({"threadId":id,"turnId":"history-turn","messageId":"item-000",
        "historyHead":detail["thread"]["editHistoryHead"],"clientUserMessageId":"uncertain-edit",
        "prompt":"uncertain 历史编辑"});
    assert!(
        controller
            .call_authorized("editMessage", payload.clone(), &authorization)
            .await
            .is_err()
    );
    let replay = controller
        .call_authorized("editMessage", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(replay["outcomeUnknown"], true);
    let state = controller
        .call_authorized(
            "sendState",
            json!({"threadId":id,"clientUserMessageId":"uncertain-edit"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(state["deliveryState"], "accepted");
    assert_eq!(state["clientUserMessageId"], "uncertain-edit");
    let replay = controller
        .call_authorized("editMessage", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(replay, state);
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/revert")
            .count(),
        1
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_history_edit_allows_paused_queue_and_blocks_unconfirmed_messages() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let wait_idle = |thread_id: &str| {
        let controller = controller.clone();
        let authorization = authorization.clone();
        let tid = thread_id.to_owned();
        async move {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let detail = controller
                        .call_authorized("thread", json!({"threadId":tid}), &authorization)
                        .await
                        .unwrap();
                    if detail["thread"]["status"]["type"] == "idle" {
                        return detail;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .unwrap()
        }
    };
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait 首轮执行"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"排队待保留","clientUserMessageId":"codex-paused-q1"}),
            &authorization,
        )
        .await
        .unwrap();
    let q2_resp = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"排队草稿待保留","clientUserMessageId":"codex-paused-q2"}),
            &authorization,
        )
        .await
        .unwrap();
    let q2_msg = q2_resp["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["clientUserMessageId"] == "codex-paused-q2")
        .unwrap()
        .clone();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let detail = wait_idle(&id).await;
    assert_eq!(
        detail["thread"]["messageEditReady"], true,
        "点击停止后保留已暂停排队消息时，Codex 仍须允许编辑历史消息"
    );
    assert!(
        detail["thread"]["editableMessage"].is_object(),
        "兼容字段 editableMessage 须与 messageEditReady 同口径保持可用"
    );
    assert_eq!(
        detail["thread"]["queuedMessages"].as_array().unwrap().len(),
        2
    );
    assert_eq!(detail["thread"]["queuedMessages"][0]["paused"], true);
    assert_eq!(detail["thread"]["queuedMessages"][1]["paused"], true);
    // 取回其中一条作为排队编辑草稿后，仍须允许编辑历史；重发后再撤销取回仍保持系统暂停。
    controller
        .call_authorized(
            "beginQueuedEdit",
            json!({
                "threadId": id,
                "messageId": q2_msg["id"],
                "editId": "draft-paused-q2",
                "originalText": q2_msg["text"],
                "clientUserMessageId": "codex-paused-q2",
                "createdAt": q2_msg["createdAt"]
            }),
            &authorization,
        )
        .await
        .unwrap();
    let detail_with_draft = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        detail_with_draft["thread"]["messageEditReady"], true,
        "存在排队取回草稿（editing）时，Codex 仍须允许编辑历史消息"
    );
    assert_eq!(
        detail_with_draft["thread"]["queuedEdits"].as_array().unwrap().len(),
        1
    );
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let first_turn = &history["data"][0];
    let turn_id = first_turn["id"].as_str().unwrap().to_owned();
    let message_id = first_turn["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "userMessage")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let edited = controller
        .call_authorized(
            "editMessage",
            json!({
                "threadId": id,
                "turnId": turn_id,
                "messageId": message_id,
                "historyHead": detail_with_draft["thread"]["editHistoryHead"],
                "clientUserMessageId": "codex-edit-with-paused-queue",
                "prompt": "修改首轮内容"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(edited["deliveryState"], "accepted");
    let uncertain_detail = wait_idle(&id).await;
    let queue_after = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        queue_after["queuedMessages"].as_array().unwrap().len(),
        1,
        "编辑重发完成后，原已暂停排队消息必须保留且不被自动续发"
    );
    assert_eq!(queue_after["queuedMessages"][0]["paused"], true);
    let canceled_draft = controller
        .call_authorized(
            "cancelQueuedEdit",
            json!({"threadId":id,"editId":"draft-paused-q2"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        canceled_draft["queuedMessages"].as_array().unwrap().len(),
        2
    );
    assert_eq!(canceled_draft["queuedMessages"][1]["paused"], true);
    let reverts = harness_engine_requests(directory.path())
        .into_iter()
        .filter(|frame| frame["method"] == "thread/revert" && frame["params"]["threadId"] == id)
        .count();
    assert_eq!(reverts, 1);

    // 存在送达状态未确认消息（direct-unknown）时，必须阻断历史编辑并下发 messageEditReady=false。
    let uncertain_history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let latest_turn = &uncertain_history["data"][0];
    let latest_turn_id = latest_turn["id"].as_str().unwrap().to_owned();
    let latest_msg_id = latest_turn["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "userMessage")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        controller
            .call_authorized(
                "send",
                json!({
                    "threadId": id,
                    "prompt": "uncertain 未确认发送",
                    "clientUserMessageId": "codex-uncertain-block"
                }),
                &authorization,
            )
            .await
            .is_err()
    );
    let blocked_detail = wait_idle(&id).await;
    assert_eq!(blocked_detail["thread"]["status"]["type"], "idle");
    assert_eq!(blocked_detail["thread"]["messageEditReady"], false);
    assert!(blocked_detail["thread"]["editableMessage"].is_null());
    let blocked_err = controller
        .call_authorized(
            "editMessage",
            json!({
                "threadId": id,
                "turnId": latest_turn_id,
                "messageId": latest_msg_id,
                "historyHead": uncertain_detail["thread"]["editHistoryHead"],
                "clientUserMessageId": "codex-edit-blocked-by-unknown",
                "prompt": "不应放行"
            }),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(
        blocked_err.to_string().contains("未确认消息"),
        "存在未确认消息时必须返回拒绝提示: {blocked_err:#}"
    );
    controller.harness.release().await;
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
                |line| serde_json::from_str::<Value>(line).unwrap()["method"]
                    == "thread/delete"
            )
            .count(),
        1
    );
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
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
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_delete_unloaded_thread_uses_only_app_server_and_keeps_rejection_receipt() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    // 导入一条由其他客户端创建、从未在本服务 resume 的主会话，覆盖旧 owner IPC 误路由。
    controller
        .harness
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
    let audit = controller.harness.audit.snapshot();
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
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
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
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().code, 410);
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
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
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
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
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
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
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
    controller.harness.release().await;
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
        .lock()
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
        assert!(controller.call_authorized(action,
            json!({"threadId":id,"title":"changed","prompt":"do not send","enabled":true}),
            &authorization).await.is_err(), "{action}");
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
    controller.harness.release().await;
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
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_delete_accepts_thread_left_in_system_error() {
    // 用户要求（2026-11-21）：上游或引擎报错后原生状态为 systemError 的会话已不在执行，必须能删除，
    // 不能一直提示“执行状态未确认”。
    let (_directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    controller
        .harness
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
    controller.harness.release().await;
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
    let original = controller.auth.lock().await.receipts
        [&format!("{}:delete-cleanup", authorization.device.id)]
        .clone();
    let receipt_directory = tempfile::tempdir().unwrap();
    crate::storage::test_write(receipt_directory.path(), crate::storage::Domain::Codex,
        crate::storage::test_bytes(directory.path(), crate::storage::Domain::Codex)).unwrap();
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
    controller.harness.release().await;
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
        .harness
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
    let original = controller.auth.lock().await.receipts
        [&format!("{}:delete-late", authorization.device.id)]
        .clone();
    for changed_field in ["device", "request", "operation"] {
        let mut altered = original.clone();
        match changed_field {
            "device" => altered.device_id = "unrelated-device".into(),
            "request" => altered.request_id = "unrelated-request".into(),
            _ => altered.payload_hash = hash(&json!(["rename", {"threadId":id}]).to_string()),
        }
        let value = receipt_value(&altered);
        assert_eq!(
            controller
                .harness
                .recover_delete_receipt(&altered, value)
                .await["state"],
            "unknown"
        );
    }
    controller.harness.seed_test_history(json!({"threadId":id,"events":[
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
    controller.harness.release().await;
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
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_delete_intent_persistence_failure_does_not_dispatch() {
    let (directory, authorization, id) = deletion_fixture().await;
    let controller = &authorization.controller;
    let blocker = crate::storage::block_domain_for_tests(directory.path(), crate::storage::Domain::Codex);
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
    controller.harness.release().await;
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
    controller.harness.release().await;
}

#[test]
fn service_legacy_delete_receipt_recovery_requires_exact_success_and_operation_identity() {
    let id = "01234567-89ab-4cde-8123-456789abcdef";
    let receipt = Receipt {
        device_id: "device".into(),
        request_id: "legacy-delete".into(),
        payload_hash: hash(&json!(["deleteThread", {"threadId":id}]).to_string()),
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
    renamed.payload_hash = hash(&json!(["rename", {"threadId":id}]).to_string());
    assert!(receipt_value(&renamed)["result"].get("deleted").is_none());
}

#[tokio::test]
async fn harness_restart_compaction_snapshot_recovers_display_and_new_send() {
    for read_after_completion in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = controller.call_authorized("create",
            json!({"projectId":"project-a","prompt":"wait initial"}), &authorization).await.unwrap();
        let id = created["threadId"].as_str().unwrap();
        let mut compact = json!({"id":"native-compact","status":"inProgress","itemsView":"full","items":[
            {"id":"native-compact-item","type":"contextCompaction"}]});
        // 模拟重装后已接回原生任务，但新连接没有收到此前的 item/started。
        controller.harness.seed_test_history(json!({"threadId":id,"turns":[compact]})).await.unwrap();
        let running = controller.call_authorized("thread", json!({"threadId":id}), &authorization).await.unwrap();
        assert_eq!(running["thread"]["compaction"]["state"], "running");
        assert_eq!(running["thread"]["priority"]["active"], true);
        let queued = controller.call_authorized("send",
            json!({"threadId":id,"prompt":"wait queued","clientUserMessageId":"during-compaction"}),
            &authorization).await.unwrap();
        assert_eq!(queued["deliveryState"], "queued");

        compact["status"] = json!("completed");
        // 只读快照已结束，但没有 turn/completed 或 item/completed 推送；不能继续沿用旧压缩锁。
        controller.harness.seed_test_history(json!({"threadId":id,"turns":[compact]})).await.unwrap();
        if read_after_completion {
            let idle = controller.call_authorized("thread", json!({"threadId":id}), &authorization).await.unwrap();
            assert_eq!(idle["thread"]["compaction"]["state"], "idle");
            assert_eq!(idle["thread"]["priority"]["active"], false);
        }
        let sent = controller.call_authorized("send",
            json!({"threadId":id,"prompt":"wait explicit-new","clientUserMessageId":"after-compaction"}),
            &authorization).await.unwrap();
        assert_eq!(sent["deliveryState"], "accepted", "已空闲时新消息应直接发送");
        let requests = harness_engine_requests(directory.path());
        assert_eq!(requests.iter().filter(|r| r["method"] == "turn/start").count(), 2,
            "只发送首条与新的显式消息；缺少正常完成回执时不自动重发旧队列");
        assert!(!requests.iter().any(|r| r["method"] == "thread/compact/start"),
            "恢复显示不能重新发起压缩");
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_compaction_history_reopens_without_sending_another_message() {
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
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let history = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            // 每次读取都模拟重新进入会话；fixture 的持久化历史没有压缩轮，必须从真实事件恢复。
            let history = controller
                .call_authorized("history", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            if history["transcriptEvents"][0]["item"]["completed"] == true {
                break history;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert!(
        history["data"]
            .as_array()
            .unwrap()
            .iter()
            .any(|turn| turn["id"] == "compact")
    );
    let thread = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(thread["thread"]["compaction"]["state"], "idle");
    assert_eq!(
        thread["thread"]["transcriptEvents"][0]["item"]["completed"],
        true
    );
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let methods: Vec<_> = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect();
    assert_eq!(
        methods
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        1
    );
    assert_eq!(
        methods
            .iter()
            .filter(|frame| frame["method"] == "thread/compact/start")
            .count(),
        1
    );
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_session_permissions_persist_and_override_only_the_selected_thread() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let first = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait first","permissionMode":"read-only"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let id = first["threadId"].as_str().unwrap();
    let created = harness_engine_requests(directory.path());
    let start = created
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .unwrap();
    let turn = created
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["sandbox"], "read-only");
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "read-only");
    controller
        .call_authorized(
            "stop",
            json!({"threadId":id,"turnId":first["turnId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let permission_auth =
        controller.authorization(authorization.device.clone(), Some("setPermissions"));
    let saved = controller
        .call_authorized(
            "setPermissions",
            json!({
                "threadId":id,"instanceId":"codex:local","permissionMode":"full-access"
            }),
            &permission_auth,
        )
        .await
        .unwrap();
    assert_eq!(saved["permissionRevision"], 2);
    let reopened = permissions::SessionPermissions::open(directory.path()).unwrap();
    assert_eq!(reopened.get(id).await.unwrap().mode, "full-access");
    controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"wait next","clientUserMessageId":"permission-next"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .rev()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "dangerFullAccess");
    assert_eq!(turn["params"]["approvalPolicy"], "never");
    let other = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait other"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .rev()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["threadId"], other["threadId"]);
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "workspaceWrite");
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    let detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":other["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "auto");
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_new_session_defaults_use_independent_config_and_ignore_app_preferences() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join(".codex-global-state.json"),
        serde_json::to_vec(&json!({
            "electron-renderer-content-owner":"fixture",
            "electron-owner-atoms:fixture":{"permission-selection-by-host-id:local":
                {"kind":"agent-mode","agentMode":"full-access"}}
        }))
        .unwrap(),
    )
    .unwrap();
    let defaults = controller
        .call_authorized(
            "newSessionDefaults",
            json!({"instanceId":"codex:local","projectId":"project-a"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(defaults["model"], "gpt-6.1-sol");
    assert_eq!(defaults["reasoningEffort"], "high");
    assert_eq!(defaults["permissionMode"], "auto");
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "thread/start")
    );
    // App 私有文件即使损坏也不能改变或阻断独立服务的新建配置。
    std::fs::write(
        directory.path().join(".codex-global-state.json"),
        "{invalid app state",
    )
    .unwrap();
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait defaults"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(created["permissionMode"], "auto");
    let frames = harness_engine_requests(directory.path());
    let start = frames
        .iter()
        .find(|frame| frame["method"] == "thread/start")
        .unwrap();
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(start["params"]["model"], defaults["model"]);
    assert_eq!(
        start["params"]["config"]["model_reasoning_effort"],
        defaults["reasoningEffort"]
    );
    assert_eq!(start["params"]["sandbox"], "workspace-write");
    assert_eq!(turn["params"]["effort"], defaults["reasoningEffort"]);
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "workspaceWrite");
    assert!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "config/read"
                && frame["params"]["cwd"] == start["params"]["cwd"])
            .count()
            >= 2,
        "新建页读取及实际创建都必须核对目标项目配置；Fast 目录的全局读取独立保留"
    );
    let detail = controller
        .call_authorized(
            "thread",
            json!({"threadId":created["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(detail["thread"]["permissionMode"], "auto");
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_external_writer_rejection_never_delegates_or_reports_a_false_stop() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let id = uuid::Uuid::new_v4().to_string();
    controller
        .harness
        .seed_test_subagents(json!({"rows":[{
            "id":id,"name":"external-writer","cwd":directory.path(),"ephemeral":false,
            "forkedFromId":null,"threadSource":"user","source":"vscode",
            "status":{"type":"notLoaded"},"turns":[],"createdAt":1,"updatedAt":1
        }]}))
        .await
        .unwrap();
    let send = || {
        controller.execute(authorization.device.clone(), "standalone-send".into(),
        "send".into(), json!({"threadId":id,"prompt":"must not be dispatched","clientUserMessageId":"standalone-user"}))
    };
    let rejected = send().await.unwrap();
    assert_eq!(rejected["state"], "failed");
    assert_eq!(rejected["result"]["notSent"], true);
    assert_eq!(send().await.unwrap(), rejected);
    let stopped = controller
        .execute(
            authorization.device.clone(),
            "standalone-stop".into(),
            "stop".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(stopped["state"], "failed");
    assert_eq!(stopped["result"]["notSent"], true);
    let frames = harness_engine_requests(directory.path());
    assert_eq!(
        frames
            .iter()
            .filter(|frame| frame["method"] == "thread/resume")
            .count(),
        1
    );
    assert!(!frames.iter().any(|frame| matches!(
        frame["method"].as_str(),
        Some("turn/start" | "turn/interrupt" | "thread/compact/start")
    )));
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"], json!([]));
    let audit = controller.harness.audit.snapshot();
    for record in audit["records"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|record| record["action"] == "send")
    {
        assert_eq!(record["transports"], json!(["app-server-stdio"]));
    }
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_configured_permissions_are_resolved_on_server_and_preserve_approvals() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"approvalPolicy":"on-request","sandboxMode":"danger-full-access"}"#,
    )
    .unwrap();
    controller.call_authorized("create", json!({
        "projectId":"project-a","prompt":"wait configured","permissionMode":"configured",
        "permissionConfig":{"approvalPolicy":"never","sandboxPolicy":{"type":"dangerFullAccess"}}
    }), &authorization).await.unwrap();
    let frames = harness_engine_requests(directory.path());
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .unwrap();
    assert_eq!(turn["params"]["sandboxPolicy"]["type"], "dangerFullAccess");
    assert_eq!(
        turn["params"]["approvalPolicy"], "on-request",
        "不能接受客户端伪造的免审批配置"
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_fast_running_toggle_applies_only_to_new_turns_and_queued_dispatch() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"noTiers":true,"modelFlagsDisabled":true}"#,
    )
    .unwrap();
    let created = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"wait approval current","model":"gpt-6.1-sol"}),
        &authorization).await.unwrap();
    assert_eq!(created["ok"], true, "{created}");
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let starts = |frames: Vec<Value>| {
        frames
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>()
    };
    let first = starts(harness_engine_requests(directory.path()));
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["params"]["serviceTier"], "default");
    let queued = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait approval queued fast","clientUserMessageId":"fast-queued-a"}),
        &authorization).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let enabled = controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert_eq!(enabled["effectiveFrom"], "nextTurn");
    assert_eq!(
        starts(harness_engine_requests(directory.path())),
        first,
        "执行中开关只保存偏好，不启动、引导、重发或改写当前轮次"
    );
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["fastMode"], true);
    assert_eq!(detail["thread"]["serviceTier"], "default");
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(saved["settings"][id]["fastMode"], true);
    let approve = controller.authorization(authorization.device.clone(), Some("approve"));
    let request = &detail["thread"]["requests"][0];
    controller
        .call_authorized(
            "approve",
            json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
            &approve,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let result = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"fast-queued-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if result["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let second = starts(harness_engine_requests(directory.path()));
    assert_eq!(second.len(), 2);
    assert_eq!(
        second[1]["params"]["serviceTier"], "priority",
        "入队发生在开启之前，派发仍须读取最新 Fast 设置"
    );
    controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait queued standard","clientUserMessageId":"fast-queued-b"}),
        &authorization).await.unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert_eq!(starts(harness_engine_requests(directory.path())), second);
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = &detail["thread"]["requests"][0];
    controller
        .call_authorized(
            "approve",
            json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
            &approve,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let result = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"fast-queued-b"}),
                    &authorization,
                )
                .await
                .unwrap();
            if result["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let final_starts = starts(harness_engine_requests(directory.path()));
    assert_eq!(final_starts.len(), 3);
    assert_eq!(final_starts[0]["params"]["serviceTier"], "default");
    assert_eq!(final_starts[1]["params"]["serviceTier"], "priority");
    assert_eq!(final_starts[2]["params"]["serviceTier"], "default");
    assert_eq!(
        final_starts[1]["params"]["clientUserMessageId"],
        "fast-queued-a"
    );
    assert_eq!(
        final_starts[2]["params"]["clientUserMessageId"],
        "fast-queued-b"
    );
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| matches!(
                frame["method"].as_str(),
                Some("turn/steer" | "turn/interrupt" | "thread/resume")
            ))
    );
    let explicit = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"wait explicit fast","model":"gpt-6.1-sol","fastMode":true}),
        &authorization).await.unwrap();
    let normal = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"wait default standard","model":"gpt-6.1-sol"}),
        &authorization).await.unwrap();
    let final_starts = starts(harness_engine_requests(directory.path()));
    assert_eq!(final_starts[3]["params"]["serviceTier"], "priority");
    assert_eq!(final_starts[4]["params"]["serviceTier"], "default");
    assert_ne!(explicit["threadId"], normal["threadId"]);
}

#[tokio::test]
async fn harness_fast_respects_account_admin_model_and_readonly_boundaries() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let saved_fast = || {
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        saved["settings"][id]["fastMode"] == true
    };
    for policy in [
        json!({"accountType":"unknown"}),
        json!({"requirementsDenied":true}),
        json!({"requirementsUnknown":true}),
        json!({"requirementsMalformed":true}),
        json!({"configFast":false}),
        json!({"provider":"copilot"}),
    ] {
        std::fs::write(
            directory.path().join("fast-policy.json"),
            serde_json::to_vec(&policy).unwrap(),
        )
        .unwrap();
        let result = controller
            .call_authorized(
                "setFast",
                json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
                &fast_auth,
            )
            .await;
        assert!(result.is_err(), "{policy}");
        assert!(!saved_fast());
    }
    std::fs::write(directory.path().join("fast-policy.json"), b"{}").unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"requirementsDenied":true}"#,
    )
    .unwrap();
    controller
        .call_authorized("models", json!({"forceReload":true}), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    assert!(!saved_fast());
    controller.access_policy.write().unwrap().read_only = true;
    let result = controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await;
    assert!(result.is_err());
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_fast_side_toggle_keeps_current_steer_and_ephemeral_preferences_separate() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":main["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let fast_auth = controller.authorization(authorization.device.clone(), Some("setFast"));
    let send =
        |client: &str| json!({"threadId":id,"prompt":"wait","clientUserMessageId":client});
    controller
        .call_authorized("send", send("side-first"), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":true}),
            &fast_auth,
        )
        .await
        .unwrap();
    let queued = controller
        .call_authorized("send", send("side-steer"), &authorization)
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/steer"),
        "普通发送不能自动引导侧边任务"
    );
    controller
        .call_authorized(
            "steerQueued",
            json!({"threadId":id,"messageId":queued["messageId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let first: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .collect();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["params"]["serviceTier"], "default");
    let steer = frames
        .iter()
        .find(|frame| frame["method"] == "turn/steer")
        .unwrap();
    assert!(steer["params"].get("serviceTier").is_none());
    let saved: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert!(saved["settings"].get(id).is_none(), "临时侧边偏好不能落盘");
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized("send", send("side-next-fast"), &authorization)
        .await
        .unwrap();
    controller
        .call_authorized(
            "setFast",
            json!({"threadId":id,"model":"gpt-6.1-sol","enabled":false}),
            &fast_auth,
        )
        .await
        .unwrap();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller
        .call_authorized("send", send("side-next-standard"), &authorization)
        .await
        .unwrap();
    let frames = harness_engine_requests(directory.path());
    let starts: Vec<_> = frames
        .iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .collect();
    assert_eq!(starts.len(), 3);
    assert_eq!(starts[1]["params"]["serviceTier"], "priority");
    assert_eq!(starts[2]["params"]["serviceTier"], "default");
}

#[tokio::test]
async fn harness_session_queue_and_approval_share_one_runtime() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait approval"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["ok"], true);
    tokio::time::sleep(Duration::from_millis(50)).await;
    let thread = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = thread["thread"]["requests"][0].clone();
    assert_eq!(request["method"], "item/commandExecution/requestApproval");
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(1, 1)
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    let data_url = format!("data:image/png;base64,{}", STANDARD.encode(png.get_ref()));
    let mut queued = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"queued text","clientUserMessageId":"client-a",
                "images":[{"name":"test.png","mime":"image/png","dataUrl":data_url,"size":png.get_ref().len()}]}),
            &authorization,
        )
        .await
        .unwrap();
    controller.attach_response_images(&mut queued);
    let message = queued["queuedMessages"][0].clone();
    let source = message["remoteImages"][0]["source"].clone();
    assert!(source.as_str().unwrap().starts_with("inline:"));
    let edit = json!({"threadId":id,"messageId":message["id"],"editId":"edit-a","originalText":"queued text",
        "clientUserMessageId":"client-a","createdAt":message["createdAt"],"expectedImageSources":[source]});
    assert_eq!(
        controller
            .call_authorized("beginQueuedEdit", edit, &authorization)
            .await
            .unwrap()["editState"],
        "editing"
    );
    assert_eq!(controller.call_authorized("editQueued",json!({"threadId":id,"editId":"edit-a","prompt":"edited text","retainedImageSources":[source],"images":[]}),&authorization).await.unwrap()["editState"],"committed");
    assert!(controller.call_authorized("editQueued",json!({"threadId":id,"editId":"edit-a","prompt":"different text","retainedImageSources":[source],"images":[]}),&authorization).await.is_err());
    let approve = controller.authorization(authorization.device.clone(), Some("approve"));
    assert_eq!(
        controller
            .call_authorized(
                "approve",
                json!({"threadId":id,"requestId":request["id"],
        "method":request["method"],"decision":"accept"}),
                &approve
            )
            .await
            .unwrap()["ok"],
        true
    );
    let delivered = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let sent = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"client-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if sent["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    assert!(
        delivered.is_ok(),
        "queue did not complete; state={}, methods={}",
        crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).map(|bytes| String::from_utf8(bytes).unwrap()).unwrap(),
        std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap()
    );
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 2);
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let frames: Vec<Value> = requests
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "initialize")
            .count(),
        1
    );
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "turn/start")
            .count(),
        2
    );
    assert!(frames.iter().any(
        |f| f["method"] == "turn/start" && f["params"]["input"][0]["text"] == "edited text"
    ));
    assert!(
        frames
            .iter()
            .any(|f| f["method"] == "turn/start" && f["params"]["input"][1]["url"] == data_url)
    );
    assert!(
        frames
            .iter()
            .any(|f| f.get("method").is_none() && f["result"]["decision"] == "accept")
    );
}

#[tokio::test]
async fn harness_desktop_queue_dispatches_with_remote_access_disabled() {
    let (directory, authorization) = harness_fixture().await;
    let authorization = desktop_authorization(authorization).await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait desktop first"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let queued = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"desktop followup","clientUserMessageId":"desktop-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"finish":true}))
        .await
        .unwrap();
    harness_wait_side_starts(directory.path(), id, 2).await;
    assert!(
        harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/start"
                && frame["params"]["clientUserMessageId"] == "desktop-queued")
    );
    assert!(controller.auth.lock().await.devices.is_empty());
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_queue_edit_is_unsent_and_resend_preserves_remaining_order() {
    for resend in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait approval active"}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let mut first = Value::Null;
        for client in ["B", "C", "D"] {
            let queued = controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":format!("wait approval {client}"),
                        "clientUserMessageId":client}),
                    &authorization,
                )
                .await
                .unwrap();
            if client == "B" {
                first = queued["queuedMessages"][0].clone();
            }
        }
        let taken = controller
            .call_authorized(
                "beginQueuedEdit",
                json!({"threadId":id,"messageId":first["id"],"editId":"draft-B",
                    "originalText":first["text"],"clientUserMessageId":"B","createdAt":first["createdAt"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(
            taken["queuedMessages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|message| message["clientUserMessageId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["C", "D"]
        );
        let approve_current = || async {
            let approve =
                controller.authorization(authorization.device.clone(), Some("approve"));
            let request = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let detail = controller
                        .call_authorized("thread", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
                    if let Some(request) = detail["thread"]["requests"]
                        .as_array()
                        .and_then(|requests| requests.first())
                    {
                        break request.clone();
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            controller
                .call_authorized(
                    "approve",
                    json!({"threadId":id,"requestId":request["id"],
                        "method":request["method"],"decision":"accept"}),
                    &approve,
                )
                .await
                .unwrap();
        };
        let wait_authorization = &authorization;
        let delivered = |client: &'static str| async move {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let result = controller
                        .call_authorized(
                            "sendState",
                            json!({"threadId":id,"clientUserMessageId":client}),
                            wait_authorization,
                        )
                        .await
                        .unwrap();
                    if result["deliveryState"] == "accepted" {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .expect("取回编辑的草稿不应阻塞后续队列");
        };
        approve_current().await;
        delivered("C").await;
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["edits"]["draft-B"]["state"], "editing");
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "B"),
            "取回后未点击发送，不能自动恢复或派发原消息"
        );
        if resend {
            let restored = controller
                .call_authorized(
                    "editQueued",
                    json!({"threadId":id,"editId":"draft-B","prompt":"wait approval B edited"}),
                    &authorization,
                )
                .await
                .unwrap();
            assert_eq!(
                restored["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["clientUserMessageId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                ["B", "D"],
                "已执行的 C 不回退，重新发送的 B 仍位于尚未执行的 D 之前"
            );
            approve_current().await;
            delivered("B").await;
        }
        approve_current().await;
        delivered("D").await;
        let starts = harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .map(|frame| {
                frame["params"]["input"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_owned()
            })
            .collect::<Vec<_>>();
        let expected = if resend {
            vec![
                "wait approval active",
                "wait approval C",
                "wait approval B edited",
                "wait approval D",
            ]
        } else {
            vec!["wait approval active", "wait approval C", "wait approval D"]
        };
        assert_eq!(starts, expected);
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_queue_recovery_requires_normal_completion_and_keeps_manual_retry_available() {
    for mode in ["missing", "before-restart", "after-reconnect"] {
        let completed = mode == "before-restart";
        let (original_dir, original_auth) = harness_fixture().await;
        let original = &original_auth.controller;
        let created = original
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait original"}),
                &original_auth,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let old_turn = created["turnId"].as_str().unwrap();
        let mut old_messages = Value::Null;
        for client in ["B", "C"] {
            let queued = original.call_authorized("send", json!({
                "threadId":id,"prompt":format!("wait {client}"),"clientUserMessageId":client
            }), &original_auth).await.unwrap();
            old_messages = queued["queuedMessages"].clone();
        }
        let saved: Value = serde_json::from_slice(
            &crate::storage::test_read(original_dir.path(), crate::storage::Domain::Codex).unwrap(),
        )
        .unwrap();
        let device = original_auth.device.clone();
        let key = original.auth.lock().await.access_key.clone();
        original.harness.release().await;
        let rollout = original_dir.path().join(format!("{id}.jsonl"));
        if completed {
            use std::io::Write;
            let record = json!({"timestamp":chrono::DateTime::from_timestamp_millis(now_ms() as i64)
                .unwrap().to_rfc3339(),"type":"event_msg",
                "payload":{"type":"task_complete","turn_id":old_turn}});
            writeln!(
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(&rollout)
                    .unwrap(),
                "{record}"
            )
            .unwrap();
        }
        let (recovered_dir, recovered_auth) = harness_fixture_with_store(Some(saved)).await;
        let controller = &recovered_auth.controller;
        {
            // 恢复沿用同一设备和密钥，模拟真实重启；仅复制隔离测试目录中的密钥材料。
            let _key_store = lock_access_key_store(recovered_dir.path()).unwrap();
            crate::settings::atomic_write(
                &recovered_dir.path().join("remote-access-key.json"),
                &serde_json::to_vec(key.as_ref().unwrap()).unwrap(),
            )
            .unwrap();
        }
        {
            let mut auth = controller.auth.lock().await;
            auth.access_key = key;
            auth.devices = vec![device.clone()];
        }
        let authorization = controller.authorization(device, Some("send"));
        controller.harness.seed_test_subagents(json!({"rows":[{
            "id":id,"cwd":recovered_dir.path(),"path":rollout,"ephemeral":false,
            "threadSource":"user","source":"appServer","status":{"type":"idle"},
            "turns":[{"id":old_turn,"status":"completed","items":[{
                "id":"original-input","type":"userMessage","content":[{"type":"text","text":"wait original"}]
            }]}]
        }],"loaded":[]})).await.unwrap();
        // 恢复读取故意返回 completed；没有原生结束记录时，不能据此认定异常前任务已完成。
        for action in ["thread", "history", "queue"] {
            controller
                .call_authorized(action, json!({"threadId":id}), &authorization)
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let state: Value = serde_json::from_slice(
                    &crate::storage::test_read(recovered_dir.path(), crate::storage::Domain::Codex)
                        .unwrap(),
                )
                .unwrap();
                if completed {
                    if state["sent"]
                        .as_object()
                        .unwrap()
                        .values()
                        .any(|result| result["clientUserMessageId"] == "B")
                    {
                        break;
                    }
                } else if state["queueGates"][id]["phase"] == "recovering"
                    && state["queueGates"][id]["reason"]
                        .as_str()
                        .is_some_and(|reason| !reason.is_empty())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let frames = harness_engine_requests(recovered_dir.path());
        let starts = frames
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>();
        if completed {
            assert_eq!(starts.len(), 1);
            assert_eq!(starts[0]["params"]["clientUserMessageId"], "B");
        } else {
            assert!(starts.is_empty(), "崩溃恢复读取不能启动排队消息");
            assert!(!frames.iter().any(|frame| matches!(
                frame["method"].as_str(),
                Some("thread/resume" | "turn/steer")
            )));
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(
                queue["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["id"].clone())
                    .collect::<Vec<_>>(),
                old_messages
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| message["id"].clone())
                    .collect::<Vec<_>>()
            );
            assert!(
                queue["queuedMessages"][0]["pausedReason"]
                    .as_str()
                    .unwrap()
                    .contains("未确认正常结束")
            );
            if mode == "after-reconnect" {
                // 临时连接丢失后，迟到的真实完成记录仍应自然释放原队列。
                use std::io::Write;
                let record = json!({"timestamp":chrono::DateTime::from_timestamp_millis(now_ms() as i64)
                    .unwrap().to_rfc3339(),"type":"event_msg",
                    "payload":{"type":"task_complete","turn_id":old_turn}});
                writeln!(
                    std::fs::OpenOptions::new()
                        .append(true)
                        .open(&rollout)
                        .unwrap(),
                    "{record}"
                )
                .unwrap();
                tokio::time::timeout(Duration::from_secs(30), async {
                    loop {
                        let state = controller
                            .call_authorized(
                                "sendState",
                                json!({"threadId":id,"clientUserMessageId":"B"}),
                                &authorization,
                            )
                            .await
                            .unwrap();
                        if state["deliveryState"] == "accepted" {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                })
                .await
                .unwrap();
            } else {
                controller
                    .call_authorized(
                        "steerQueued",
                        json!({
                            "threadId":id,"messageId":queue["queuedMessages"][0]["id"]
                        }),
                        &authorization,
                    )
                    .await
                    .unwrap();
            }
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
            assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], "C");
            assert_eq!(
                queue["queuedMessages"][0]["pausedReason"].is_string(),
                mode == "missing"
            );
        }
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_queue_waits_for_upstream_retry_then_respects_the_real_terminal_status() {
    for outcome in ["completed", "failed", "interrupted", "completed-with-error"] {
        let status = if outcome == "completed-with-error" {
            "completed"
        } else {
            outcome
        };
        let terminal_error = if outcome == "completed-with-error" {
            json!({"message":"upstream failure"})
        } else {
            Value::Null
        };
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        let created = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait upstream"}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        let turn = created["turnId"].as_str().unwrap();
        controller
            .call_authorized(
                "send",
                json!({
                    "threadId":id,"prompt":"wait queued","clientUserMessageId":"retry-queue"
                }),
                &authorization,
            )
            .await
            .unwrap();
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"events":[{
                "method":"error","params":{"threadId":id,"turnId":turn,"willRetry":true,
                    "error":{"message":"temporary upstream failure"}}
            }]}))
            .await
            .unwrap();
        // 队列每 750 毫秒检查一次，额外留 100 毫秒观察重试期间是否误派发。
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert!(
            queue["queuedMessages"][0]["pausedReason"].is_null(),
            "模型重试中不能暂停队列"
        );
        assert_eq!(
            harness_engine_requests(directory.path())
                .iter()
                .filter(|frame| frame["method"] == "turn/start")
                .count(),
            1,
            "重试期间不重放外层执行请求"
        );
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"turns":[{
                "id":turn,"status":status,"items":[],"error":terminal_error
            }],"events":[{"method":"turn/completed","params":{
                "threadId":id,"turn":{"id":turn,"status":status,"error":terminal_error}
            }}]}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let queue = controller
                    .call_authorized("queue", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                if outcome == "completed"
                    && queue["queuedMessages"].as_array().unwrap().is_empty()
                    || outcome != "completed"
                        && queue["queuedMessages"][0]["pausedReason"].is_string()
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let starts = harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "turn/start")
            .collect::<Vec<_>>();
        assert_eq!(starts.len(), if outcome == "completed" { 2 } else { 1 });
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_compaction_boundary_rejected_head_keeps_followers_paused() {
    for side in [false, true] {
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait reject compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        controller.harness.enabled.store(false, Ordering::Release);
        let compact = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait follower",
            "clientUserMessageId":"reject-follower"}),
                &authorization,
            )
            .await
            .unwrap();
        std::fs::write(
            directory.path().join("fast-policy.json"),
            br#"{"compactReject":true}"#,
        )
        .unwrap();
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            controller
                .call_authorized(
                    "steerQueued",
                    json!({"threadId":id,"messageId":compact["messageId"]}),
                    &authorization
                )
                .await
                .is_err()
        );
        controller
            .call_authorized(
                "removeQueued",
                json!({"threadId":id,"messageId":compact["messageId"]}),
                &authorization,
            )
            .await
            .unwrap();
        controller.harness.enabled.store(true, Ordering::Release);
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(
            queue["queuedMessages"].as_array().unwrap().len(),
            1,
            "side={side}: 删除失败压缩不能自动续发后续消息"
        );
        assert!(queue["queuedMessages"][0]["pausedReason"].is_string());
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_compaction_boundary_completion_during_admission_does_not_strand_the_request() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait admission boundary"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"finishCompactionRead":true}"#,
    )
    .unwrap();
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("任务在准入期间正常结束后，压缩仍必须执行");
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "thread/compact/start")
            .count(),
        1
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_compaction_boundary_native_turn_lifecycle_preserves_two_compactions_and_fifo()
{
    for side in [false, true] {
        for reply_first in [false, true] {
            let (directory, authorization, id) = if side {
                harness_active_side_fixture().await
            } else {
                let (directory, authorization) = harness_fixture().await;
                let created = authorization
                    .controller
                    .call_authorized(
                        "create",
                        json!({"projectId":"project-a","prompt":"wait native compactions"}),
                        &authorization,
                    )
                    .await
                    .unwrap();
                (
                    directory,
                    authorization,
                    created["threadId"].as_str().unwrap().to_owned(),
                )
            };
            let controller = &authorization.controller;
            std::fs::write(directory.path().join("fast-policy.json"), serde_json::to_vec(&json!({
                "nativeCompactionTurns":true,"compactReplyFirst":reply_first,"compactDelayMs":200
            })).unwrap()).unwrap();
            for _ in 0..2 {
                controller
                    .call_authorized("compact", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
            }
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"wait native follower",
                "clientUserMessageId":"native-follower"}),
                    &authorization,
                )
                .await
                .unwrap();
            controller
                .harness
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    let queue = controller
                        .call_authorized("queue", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
                    assert!(
                        queue["queuedMessages"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .all(|message| message["pausedReason"].is_null()),
                        "side={side}, first={reply_first}: {queue}"
                    );
                    if queue["queuedMessages"].as_array().unwrap().is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .unwrap();
            let requests = harness_engine_requests(directory.path());
            let compacts: Vec<_> = requests
                .iter()
                .enumerate()
                .filter(|(_, frame)| frame["method"] == "thread/compact/start")
                .collect();
            assert_eq!(compacts.len(), 2);
            assert!(
                requests
                    .iter()
                    .position(|frame| frame["method"] == "turn/start"
                        && frame["params"]["clientUserMessageId"] == "native-follower")
                    .unwrap()
                    > compacts[1].0
            );
            controller.harness.release().await;
        }
    }
}

#[tokio::test]
async fn harness_compaction_boundary_native_failure_and_stop_keep_followers_paused() {
    for side in [false, true] {
        for stop in [false, true] {
            let (directory, authorization, id) = if side {
                harness_active_side_fixture().await
            } else {
                let (directory, authorization) = harness_fixture().await;
                let created=authorization.controller.call_authorized("create",
                    json!({"projectId":"project-a","prompt":"wait native terminal boundary"}), &authorization).await.unwrap();
                (
                    directory,
                    authorization,
                    created["threadId"].as_str().unwrap().to_owned(),
                )
            };
            let controller = &authorization.controller;
            std::fs::write(
                directory.path().join("fast-policy.json"),
                serde_json::to_vec(&json!({
                    "nativeCompactionTurns":true,"compactReplyFirst":true,
                    "compactDelayMs":if stop {5000} else {200},
                    "compactOutcome":if stop {"completed"} else {"failed"}
                }))
                .unwrap(),
            )
            .unwrap();
            controller
                .call_authorized("compact", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"wait terminal follower",
                "clientUserMessageId":"terminal-follower"}),
                    &authorization,
                )
                .await
                .unwrap();
            controller
                .harness
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
            if stop {
                let compact = tokio::time::timeout(Duration::from_secs(5), async {
                    loop {
                        let view = controller
                            .call_authorized("thread", json!({"threadId":id}), &authorization)
                            .await
                            .unwrap();
                        if view["thread"]["compaction"]["state"] == "running" {
                            break view["thread"]["compaction"].clone();
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                })
                .await
                .unwrap();
                controller
                    .call_authorized("stop", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                assert!(
                    harness_engine_requests(directory.path())
                        .iter()
                        .any(|request| request["method"] == "turn/interrupt"
                            && request["params"]["turnId"] == compact["turnId"])
                );
            }
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let queue = controller
                        .call_authorized("queue", json!({"threadId":id}), &authorization)
                        .await
                        .unwrap();
                    if queue["queuedMessages"].as_array().unwrap().len() == 1
                        && queue["queuedMessages"][0]["pausedReason"].is_string()
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            assert!(
                !harness_engine_requests(directory.path())
                    .iter()
                    .any(|request| request["method"] == "turn/start"
                        && request["params"]["clientUserMessageId"] == "terminal-follower")
            );
            let view = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert_eq!(view["thread"]["compaction"]["state"], "idle");
            controller.harness.release().await;
        }
    }
}

#[tokio::test]
async fn harness_manual_compaction_queues_in_order_for_main_and_side_sessions() {
    for side in [false, true] {
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait manual compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        std::fs::write(
            directory.path().join("fast-policy.json"),
            br#"{"compactDelayMs":1500}"#,
        )
        .unwrap();
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait before manual compact",
            "clientUserMessageId":"before-manual-compact"}),
                &authorization,
            )
            .await
            .unwrap();
        let queued = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(queued["queuedMessages"][1]["action"], "compact");
        let compact = queued["queuedMessages"][1].clone();
        assert!(
            controller
                .call_authorized(
                    "steerQueued",
                    json!({"threadId":id,"messageId":compact["id"]}),
                    &authorization
                )
                .await
                .is_err()
        );
        assert!(controller.call_authorized("beginQueuedEdit", json!({"threadId":id,
            "messageId":compact["id"],"editId":"compact-edit","originalText":compact["text"],
            "clientUserMessageId":compact["clientUserMessageId"],"createdAt":compact["createdAt"]}),
            &authorization).await.is_err());
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait after manual compact",
            "clientUserMessageId":"after-manual-compact"}),
                &authorization,
            )
            .await
            .unwrap();
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
        );
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if harness_engine_requests(directory.path())
                    .iter()
                    .any(|frame| {
                        frame["method"] == "turn/start"
                            && frame["params"]["clientUserMessageId"] == "before-manual-compact"
                    })
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start"),
            "压缩不能越过前面的排队消息"
        );
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let queue = controller
                    .call_authorized("queue", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                if queue["queuedMessages"].as_array().unwrap().is_empty() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let requests = harness_engine_requests(directory.path());
        let compact_calls: Vec<_> = requests
            .iter()
            .enumerate()
            .filter(|(_, frame)| frame["method"] == "thread/compact/start")
            .collect();
        assert_eq!(compact_calls.len(), 1);
        let after = requests
            .iter()
            .position(|frame| {
                frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "after-manual-compact"
            })
            .unwrap();
        assert!(compact_calls[0].0 < after, "后续消息不能越过压缩");
        let view = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(view["thread"]["compaction"]["state"], "idle");
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert!(
            history["transcriptEvents"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["item"]["type"] == "contextCompaction"),
            "压缩执行后的真实事件在重读主会话和侧边历史时均保留"
        );
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_manual_compaction_keeps_stop_pause_and_allows_idle_retry_of_the_same_item() {
    for side in [false, true] {
        let (directory, authorization, id) = if side {
            harness_active_side_fixture().await
        } else {
            let (directory, authorization) = harness_fixture().await;
            let created = authorization
                .controller
                .call_authorized(
                    "create",
                    json!({"projectId":"project-a","prompt":"wait stopped compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            (
                directory,
                authorization,
                created["threadId"].as_str().unwrap().to_owned(),
            )
        };
        let controller = &authorization.controller;
        let compact = controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        controller
            .call_authorized("stop", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(850)).await;
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert!(queue["queuedMessages"][0]["pausedReason"].is_string());
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "thread/compact/start")
        );
        controller
            .call_authorized(
                "steerQueued",
                json!({"threadId":id,"messageId":compact["messageId"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(
            harness_engine_requests(directory.path())
                .iter()
                .filter(|frame| frame["method"] == "thread/compact/start")
                .count(),
            1
        );
        assert!(
            controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap()["queuedMessages"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_queue_normal_compaction_completion_still_dispatches_in_order() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    // 隔离引擎保留 2 秒压缩窗口，供真实只读及入队 RPC 完成，不依赖事件竞速。
    std::fs::write(
        directory.path().join("fast-policy.json"),
        br#"{"compactDelayMs":2000}"#,
    )
    .unwrap();
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let detail = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            if detail["thread"]["priority"]["active"] == false {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let queued = controller.call_authorized("send", json!({
        "threadId":id,"prompt":"wait after compact","clientUserMessageId":"after-compact"
    }), &authorization).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let state: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap(),
    )
    .unwrap();
    assert_eq!(state["queueGates"][id]["kind"], "compaction");
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let sent = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"after-compact"}),
                    &authorization,
                )
                .await
                .unwrap();
            if sent["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|frame| frame["method"] == "turn/start")
            .count(),
        2
    );
    controller.harness.release().await;
}

async fn subagent_fixture() -> (tempfile::TempDir, HarnessAuthorization, String, Value) {
    let (directory, authorization) = harness_fixture().await;
    let created = authorization.controller.call_authorized("create", json!({
        "projectId":"project-a","prompt":"wait parent","model":"gpt-6.1-sol","reasoningEffort":"high"
    }), &authorization).await.unwrap();
    let root = created["threadId"].as_str().unwrap().to_owned();
    let row = |id: &str, parent: &str, ephemeral: bool, status: &str| {
        json!({
            "id":id,"parentThreadId":parent,"cwd":directory.path(),"ephemeral":ephemeral,
            "source":"appServer","threadSource":"subagent","agentNickname":id,
            "createdAt":1,"updatedAt":1,"status":{"type":status},"turns":[]
        })
    };
    let mut done = row("agent-done", &root, false, "notLoaded");
    let items: Vec<_> = (0..95).map(|i| if i == 0 {
        json!({"id":"child-user","type":"userMessage","content":[{"type":"text","text":"子任务"}]})
    } else { json!({"id":format!("child-item-{i}"),"type":"agentMessage","text":format!("结果 {i}")}) }).collect();
    done["turns"] =
        json!([{"id":"child-turn","status":"completed","startedAt":1,"items":items}]);
    let mut nested = row("agent-nested", "agent-done", false, "idle");
    nested["archived"] = json!(true);
    nested["turns"] = json!([{"id":"nested-turn","status":"failed","startedAt":2,"items":[]}]);
    let mut live = row("agent-live", &root, true, "active");
    live["turns"] = json!([{"id":"live-turn","status":"inProgress","startedAt":3,
        "items":[{"id":"live-message","type":"agentMessage","text":"运行中的输出"}]}]);
    let unrelated = row("agent-other", "other-parent", false, "active");
    let other = json!({"id":"other-parent","cwd":directory.path(),"ephemeral":false,
        "source":"appServer","threadSource":"user","status":{"type":"idle"},"turns":[]});
    let seed = json!({"rows":[done,nested,live,unrelated,other],"loaded":["agent-live","agent-other"],
        "pageSize":1,"ephemeralHistoryUnavailable":true,"emitStarted":true,
        "events":[{"method":"turn/started","params":{"threadId":"agent-live",
            "turn":{"id":"live-turn","status":"inProgress","startedAt":3}}}]});
    authorization
        .controller
        .harness
        .seed_test_subagents(seed.clone())
        .await
        .unwrap();
    (directory, authorization, root, seed)
}

#[tokio::test]
async fn harness_related_subagents_reuse_the_cached_summary_until_a_related_event() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let turn_reads = || {
        harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| frame["method"] == "thread/turns/list")
            .collect::<Vec<_>>()
    };
    let related = || async {
        controller
            .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
            .await
            .unwrap()
    };
    let summary = |value: &Value| {
        value["subagents"]
            .as_array()
            .into_iter()
            .chain(value["completedSubagents"].as_array())
            .flatten()
            .map(|row| (row["id"].clone(), row["status"].clone()))
            .collect::<Vec<_>>()
    };
    let first = related().await;
    assert_eq!(first["subagentsComplete"], true);
    let after_first = turn_reads();
    // 子智能体状态只读最近一轮的状态与开始时间，不再拉取条目正文。
    assert!(after_first.iter().any(|frame| frame["params"]["itemsView"] == "notLoaded"
        && frame["params"]["threadId"] == "agent-done"));
    assert!(!after_first.iter().any(|frame| frame["params"]["itemsView"] == "full"
        && frame["params"]["threadId"] == "agent-done"));
    // 等运行时读取缓存（200 毫秒）过期，确认第二次补读由关联汇总缓存直接返回。
    tokio::time::sleep(Duration::from_millis(300)).await;
    let second = related().await;
    assert_eq!(turn_reads().len(), after_first.len(), "没有关联事件时不重复读取引擎");
    assert_eq!(summary(&second), summary(&first));
    controller
        .harness
        .push_test_event(json!({"method":"remote/relatedThreadsChanged","params":{"threadId":root}}))
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let third = related().await;
    assert!(turn_reads().len() > after_first.len(), "关联事件后按最新状态重建");
    assert_eq!(summary(&third), summary(&first));
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_subagents_restore_nested_archived_and_ephemeral_children_read_only() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["subagents"].as_array().unwrap().len(), 1);
    assert_eq!(list["subagents"][0]["id"], "agent-live");
    assert_eq!(list["subagents"][0]["status"], "active");
    assert_eq!(list["completedSubagentCount"], 2);
    assert_eq!(list["subagentsComplete"], true);
    assert_eq!(list["sideThreads"], json!([]));
    assert_eq!(list["canCreateSideThread"], true);
    assert!(!list.to_string().contains("agent-other"));
    for id in ["agent-done", "agent-live"] {
        let detail = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(detail["thread"]["readOnly"], true);
        assert_eq!(detail["thread"]["viewKind"], "subagent");
        assert_eq!(detail["thread"]["parentThreadId"], root);
        assert_eq!(detail["thread"]["requests"], json!([]));
        assert_eq!(detail["thread"]["queuedMessages"], json!([]));
        assert!(detail["thread"]["editableMessage"].is_null());
    }
    let main = controller
        .call_authorized("thread", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(main["thread"]["viewKind"], "main");
    assert_eq!(main["thread"]["readOnly"], false);
    let log = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert!(
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|q| q["method"] == "thread/list" && q["params"]["ancestorThreadId"] == root)
            .count()
            >= 2
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_subagent_history_pages_and_all_write_guards_remain_separate() {
    let (directory, authorization, root, _) = subagent_fixture().await;
    let controller = &authorization.controller;
    let first = controller
        .call_authorized("history", json!({"threadId":"agent-done"}), &authorization)
        .await
        .unwrap();
    assert!(
        first["data"][0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == "child-user")
    );
    let cursor = &first["data"][0]["itemsNextCursor"];
    assert!(cursor.is_string());
    let next = controller.call_authorized("history", json!({
        "threadId":"agent-done","turnId":"child-turn","turnStatus":"completed","itemCursor":cursor
    }), &authorization).await.unwrap();
    assert_eq!(next["scope"], "items");
    assert_eq!(next["data"].as_array().unwrap().len(), 40);
    let ephemeral = controller
        .call_authorized("history", json!({"threadId":"agent-live"}), &authorization)
        .await
        .unwrap();
    assert_eq!(ephemeral["data"][0]["items"][0]["text"], "运行中的输出");
    assert_eq!(ephemeral["turnsComplete"], true);
    assert_eq!(ephemeral["data"][0]["itemsComplete"], true);
    for action in [
        "send",
        "stop",
        "rename",
        "compact",
        "pinThread",
        "approve",
        "answer",
        "editMessage",
        "deleteThread",
        "setGoal",
        "updateGoal",
        "markRead",
        "removeQueued",
        "reorderQueued",
        "beginQueuedEdit",
        "editQueued",
        "cancelQueuedEdit",
        "dismissQueuedEdit",
        "steerQueued",
        "createSideThread",
        "closeSideThread",
    ] {
        assert!(controller.call_authorized(action, json!({
            "threadId":"agent-live","prompt":"禁止发送","name":"禁止改名","pinned":true
        }), &authorization).await.is_err(), "{action} 不能对只读子智能体执行");
    }
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let child_writes: Vec<_> = requests
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|q| {
            q["params"]["threadId"] != root
                && matches!(
                    q["method"].as_str(),
                    Some(
                        "thread/resume"
                            | "turn/start"
                            | "turn/interrupt"
                            | "thread/name/set"
                            | "thread/compact/start"
                            | "thread/section/move"
                            | "thread/delete"
                            | "thread/goal/set"
                            | "thread/goal/update"
                            | "thread/readState/update"
                    )
                )
        })
        .collect();
    assert!(child_writes.is_empty(), "{child_writes:?}");
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_subagent_snapshot_unavailable_does_not_expire_an_active_child() {
    let (_directory, authorization, _root, mut seed) = subagent_fixture().await;
    let controller = &authorization.controller;
    for (code, message) in [
        (-32600, "ephemeral threads do not support includeTurns"),
        (-32000, "snapshot read temporarily failed"),
    ] {
        seed["snapshotError"] = json!({"code":code,"message":message});
        controller
            .harness
            .seed_test_subagents(seed.clone())
            .await
            .unwrap();
        let failure = controller
            .call_authorized("history", json!({"threadId":"agent-live"}), &authorization)
            .await
            .unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 503);
        let detail = controller
            .call_authorized("thread", json!({"threadId":"agent-live"}), &authorization)
            .await
            .unwrap();
        assert_eq!(detail["thread"]["readOnly"], true);
        assert_eq!(detail["thread"]["status"]["type"], "active");
    }
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_subagents_expiry_and_lookup_failures_do_not_restart_or_fake_empty() {
    let (_directory, authorization, root, mut seed) = subagent_fixture().await;
    let controller = &authorization.controller;
    controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    seed["rows"]
        .as_array_mut()
        .unwrap()
        .retain(|row| row["id"] != "agent-live");
    seed["loaded"] = json!([]);
    seed["events"] = json!([{"method":"thread/closed","params":{"threadId":"agent-live"}}]);
    controller
        .harness
        .seed_test_subagents(seed.clone())
        .await
        .unwrap();
    let failure = controller
        .call_authorized("thread", json!({"threadId":"agent-live"}), &authorization)
        .await
        .unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 410);
    seed["listFailure"] = json!(true);
    controller.harness.seed_test_subagents(seed).await.unwrap();
    let partial = controller
        .call_authorized("relatedThreads", json!({"threadId":root}), &authorization)
        .await
        .unwrap();
    assert_eq!(partial["subagentsComplete"], false);
    assert!(partial["subagentsError"].is_string());
    assert_eq!(partial["canCreateSideThread"], true);
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":root}), &authorization)
            .await
            .is_ok()
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_separates_active_parent_history_from_new_instructions() {
    let (directory, authorization) = harness_fixture().await;
    std::fs::write(
        directory.path().join("side-policy.json"),
        serde_json::to_vec(&json!({
            "developerInstructions":"Keep the configured project instruction."
        }))
        .unwrap(),
    )
    .unwrap();
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent-only active task"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let requests = harness_engine_requests(directory.path());
    let fork_index = requests
        .iter()
        .position(|request| request["method"] == "thread/fork")
        .unwrap();
    let instructions = requests[fork_index]["params"]["developerInstructions"]
        .as_str()
        .unwrap();
    assert!(instructions.starts_with("Keep the configured project instruction."));
    assert!(instructions.contains("read-only reference context"));
    assert!(instructions.contains("Do not continue, execute, or complete"));
    assert!(instructions.contains("Do not interact with existing or new sub-agents"));
    assert!(
        instructions
            .contains("unless the user explicitly requests that mutation in this side conversation"),
        "持久侧边指令必须按侧边语义约束修改权限，而非写死容易在压缩后漂移的 after the boundary"
    );
    assert!(
        !instructions.contains("wait for one"),
        "持久侧边指令不得包含 wait for one，避免中途自动压缩后模型误停"
    );
    let inject_index = requests
        .iter()
        .position(|request| {
            request["method"] == "thread/inject_items" && request["params"]["threadId"] == id
        })
        .unwrap();
    assert!(fork_index < inject_index);
    let boundary = &requests[inject_index]["params"]["items"][0];
    assert_eq!(boundary["role"], "user");
    assert_eq!(boundary["content"][0]["type"], "input_text");
    let boundary_text = boundary["content"][0]["text"].as_str().unwrap();
    assert!(boundary_text.starts_with("Side conversation boundary."));
    assert!(boundary_text.contains(&json!({"threadId":parent}).to_string()));
    assert!(
        boundary_text.contains("unless the user explicitly requests that mutation after this boundary"),
        "一次性物理分界条必须保留 after this boundary 隔离授权范围"
    );
    assert!(
        boundary_text.contains("If there is no user question after this boundary yet, wait for one."),
        "一次性物理分界条应承接无新请求时等待提问的规则"
    );
    assert!(
        !requests.iter().any(|request| {
            request["params"]["threadId"] == id && request["method"] == "turn/start"
        }),
        "边界注入不能自行启动侧边任务"
    );
    assert_eq!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["data"],
        json!([]),
        "边界消息只进入模型上下文，不进入聊天正文"
    );
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait side-only new question","clientUserMessageId":"side-boundary-message"}),
            &authorization,
        )
        .await
        .unwrap();
    let contexts: Vec<Value> =
        std::fs::read_to_string(directory.path().join("model-inputs.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
    let context = contexts
        .iter()
        .find(|value| value["threadId"] == id)
        .unwrap();
    assert_eq!(context["developerInstructions"], instructions);
    let texts: Vec<_> = context["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["content"][0]["text"].as_str())
        .collect();
    assert_eq!(
        texts,
        vec![
            "wait parent-only active task",
            boundary_text,
            "wait side-only new question"
        ],
        "父任务必须仍在边界前，侧边新要求必须位于边界后"
    );
    let requests = harness_engine_requests(directory.path());
    assert_eq!(
        requests
            .iter()
            .filter(|request| request["method"] == "thread/inject_items")
            .count(),
        1,
        "发送不会再次插入边界，避免把已有侧边要求变成历史参考"
    );
    assert!(!requests.iter().any(|request| {
        request["params"]["threadId"] == parent
            && matches!(
                request["method"].as_str(),
                Some("turn/steer" | "turn/interrupt")
            )
    }));
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap()
        .to_string();
    assert!(history.contains("side-only new question"));
    assert!(!history.contains("parent-only active task"));
    assert!(!history.contains("Side conversation boundary."));
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_inherits_selected_model_effort_and_parent_permissions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent","model":"parent-model",
                "reasoningEffort":"high","permissionMode":"guardian-approvals"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    controller
        .harness
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"plan",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent,"model":"parent-selected","reasoningEffort":"xhigh"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["thread"]["model"], "parent-selected");
    assert_eq!(created["thread"]["reasoningEffort"], "xhigh");
    assert_eq!(created["thread"]["permissionMode"], "guardian-approvals");
    assert_eq!(
        created["thread"]["capabilities"]["sessionPermissions"],
        false
    );
    let calls = harness_engine_requests(directory.path());
    let fork = calls
        .iter()
        .find(|call| call["method"] == "thread/fork")
        .unwrap();
    assert_eq!(fork["params"]["model"], "parent-selected");
    assert_eq!(fork["params"]["config"]["model_reasoning_effort"], "xhigh");
    assert_eq!(fork["params"]["config"]["thread_unload_delay_secs"], 0);
    assert_eq!(fork["params"]["config"]["features.goals"], false);
    assert!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/start")
            .all(|call| call["params"]["config"].get("features.goals").is_none()),
        "临时侧边的目标覆盖不能写入主会话"
    );
    assert_eq!(fork["params"]["approvalPolicy"], "on-request");
    assert_eq!(fork["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(fork["params"]["sandbox"], "workspace-write");
    assert_eq!(
        fork["params"]["config"]["sandbox_workspace_write.writable_roots"],
        json!([created["thread"]["cwd"]])
    );
    controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":parent,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .harness
        .seed_test_history(json!({"threadId":parent,"contexts":[{
            "turn_id":main["turnId"],"collaboration_mode":{"mode":"default",
                "settings":{"developer_instructions":null}}}]}))
        .await
        .unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait first side","clientUserMessageId":"inherited-permissions",
                "permissionMode":"full-access","collaborationMode":{"mode":"default"}}),
            &authorization,
        )
        .await
        .unwrap();
    let second = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent,"model":"second-selected","reasoningEffort":"low"}),
            &authorization,
        )
        .await
        .unwrap();
    let second_id = second["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":second_id,"prompt":"wait second side","clientUserMessageId":"second-permissions",
                "permissionMode":"read-only"}),
            &authorization,
        )
        .await
        .unwrap();
    let calls = harness_engine_requests(directory.path());
    let first_turn = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(first_turn["params"]["approvalPolicy"], "on-request");
    assert_eq!(first_turn["params"]["approvalsReviewer"], "auto_review");
    assert_eq!(
        first_turn["params"]["sandboxPolicy"]["type"],
        "workspaceWrite"
    );
    assert_eq!(
        first_turn["params"]["collaborationMode"],
        json!({"mode":"plan","settings":{"model":"parent-selected",
            "reasoning_effort":"xhigh","developer_instructions":null}}),
        "父模式后续变化及客户端覆盖不能改变已有侧边的 Plan 模式"
    );
    let second_turn = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == second_id)
        .unwrap();
    assert_eq!(second["thread"]["model"], "second-selected");
    assert_eq!(second["thread"]["reasoningEffort"], "low");
    assert_eq!(second_turn["params"]["approvalPolicy"], "never");
    assert_eq!(
        second_turn["params"]["collaborationMode"],
        json!({"mode":"default","settings":{"model":"second-selected",
            "reasoning_effort":"low","developer_instructions":null}})
    );
    assert_eq!(
        second_turn["params"]["sandboxPolicy"]["type"],
        "dangerFullAccess"
    );
    let failure = controller
        .call_authorized(
            "setPermissions",
            json!({"threadId":id,"permissionMode":"full-access"}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 409);
    assert!(controller.permissions.get(id).await.is_none());
    assert_eq!(
        controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["thread"]["permissionMode"],
        "guardian-approvals",
        "父会话后续改变权限不能覆盖已有侧边"
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_mode_uses_retained_history_and_rejects_missing_context() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait mode source"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let turn_id = main["turnId"].as_str().unwrap();
    controller
        .harness
        .seed_test_history(json!({"threadId":parent,"contexts":[
            {"turn_id":turn_id,"collaboration_mode":{"mode":"plan",
                "settings":{"developer_instructions":"mode-fixture"}}},
            {"turn_id":"reverted-turn","collaboration_mode":{"mode":"default"}}
        ],"turns":[
            {"id":turn_id,"status":"completed","items":[]},
            {"id":"standalone-compaction","status":"completed",
                "items":[{"id":"compact","type":"contextCompaction"}]}
        ]}))
        .await
        .unwrap();
    let side = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = side["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait inherited mode",
                "clientUserMessageId":"retained-mode","model":"changed-side-model",
                "reasoningEffort":"low"}),
            &authorization,
        )
        .await
        .unwrap();
    let calls = harness_engine_requests(directory.path());
    let start = calls
        .iter()
        .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
        .unwrap();
    assert_eq!(
        start["params"]["collaborationMode"],
        json!({"mode":"plan","settings":{"model":"changed-side-model",
            "reasoning_effort":"low","developer_instructions":"mode-fixture"}}),
        "跳过独立压缩和已回退轮次，保留模式指令并使用侧边当前模型"
    );
    for mode in [Value::Null, json!({"mode":"unsupported"})] {
        let contexts = if mode.is_null() {
            json!([])
        } else {
            json!([{"turn_id":"missing-context","collaboration_mode":mode}])
        };
        controller
            .harness
            .seed_test_history(json!({"threadId":parent,"contexts":contexts,
                "turns":[{"id":"missing-context","status":"completed","items":[]}]}))
            .await
            .unwrap();
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert_eq!(failure.downcast_ref::<ApiError>().unwrap().code, 503);
    }
    assert_eq!(
        harness_engine_requests(directory.path())
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count(),
        1,
        "无法确认模式时必须在创建临时分支前失败"
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_mode_reports_only_the_matching_running_compaction() {
    let (directory, auth) = harness_fixture().await;
    let controller = &auth.controller;
    let main = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"wait parent"}), &auth).await.unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let compact = "compact-in-progress";
    let event = |method: &str| json!({"method":method,"params":{"threadId":parent,
        "turnId":compact,"item":{"type":"contextCompaction","id":"cut"}}});
    let create = || controller.call_authorized("createSideThread", json!({"threadId":parent}), &auth);
    // 摘要列表尚无条目，turn_context 也未落盘；最近的旧轮次即使有模式也不能据此猜测。
    for (turn, events, code, text) in [
        (compact, json!([event("item/started")]), 409, "主会话正在压缩上下文，请在压缩完成后再创建侧边会话。"),
        ("different-turn", json!([]), 503, "尚未取得主会话最近轮次的原生协作模式，请稍后重试"),
        (compact, json!([event("item/completed")]), 503, "尚未取得主会话最近轮次的原生协作模式，请稍后重试"),
    ] {
        controller.harness.seed_test_history(json!({"threadId":parent,"events":events,
            "turns":[{"id":turn,"status":"inProgress","items":[]}]})).await.unwrap();
        let failure = create().await.unwrap_err();
        let failure = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!((failure.status_code(), failure.message.as_str()), (code, text));
    }
    assert!(!harness_engine_requests(directory.path()).iter().any(|c| c["method"] == "thread/fork"));
    for (next, mode) in [("bad-context", "unsupported"), ("ready-context", "plan")] {
        let running = json!({"method":"item/started","params":{"threadId":parent,"turnId":next,
            "item":{"type":"contextCompaction","id":next}}});
        controller.harness.seed_test_history(json!({"threadId":parent,"events":[running],
            "turns":[{"id":next,"status":"inProgress","items":[]}],
            "contexts":[{"turn_id":next,"collaboration_mode":{"mode":mode}}]})).await.unwrap();
        let result = create().await;
        if mode == "unsupported" {
            assert_eq!(result.unwrap_err().downcast_ref::<ApiError>().unwrap().message,
                "无法识别主会话的原生协作模式");
        } else {
            assert!(result.unwrap()["threadId"].is_string(), "同轮模式已就绪时仍可创建");
        }
    }
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_preserves_native_profiles_and_custom_permission_boundaries() {
    for named in [false, true] {
        let (directory, authorization) = harness_fixture().await;
        let sandbox = json!({"type":"workspaceWrite","writableRoots":[directory.path().join("scoped")],
            "networkAccess":false,"excludeTmpdirEnvVar":true,"excludeSlashTmp":true});
        let approval = json!({"reject":{"sandbox_approval":true,"rules":true}});
        std::fs::write(
            directory.path().join("side-policy.json"),
            serde_json::to_vec(&json!({"forkPermissions":{
                "approvalPolicy":approval,"approvalsReviewer":"user","sandbox":sandbox,
                "activePermissionProfile":named.then(|| json!({"id":"fixture-restricted-profile"})),
                "runtimeWorkspaceRoots":[directory.path().join("scoped")]
            }}))
            .unwrap(),
        )
        .unwrap();
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait parent"}),
                &authorization,
            )
            .await
            .unwrap();
        let created = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":main["threadId"]}),
                &authorization,
            )
            .await
            .unwrap();
        let id = created["threadId"].as_str().unwrap();
        controller
            .call_authorized("send", json!({"threadId":id,"prompt":"wait side","clientUserMessageId":"profile-side"}), &authorization)
            .await
            .unwrap();
        let calls = harness_engine_requests(directory.path());
        let turn = &calls
            .iter()
            .find(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .unwrap()["params"];
        assert_eq!(turn["approvalPolicy"], approval);
        assert_eq!(
            turn["runtimeWorkspaceRoots"],
            json!([directory.path().join("scoped")])
        );
        if named {
            assert_eq!(turn["permissions"], "fixture-restricted-profile");
            assert!(
                turn.get("sandboxPolicy").is_none(),
                "配置 ID 与沙盒覆盖不能同时发送"
            );
        } else {
            assert_eq!(
                turn["sandboxPolicy"], sandbox,
                "不能扩大目录、网络或临时目录权限"
            );
            assert!(turn.get("permissions").is_none());
        }
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_boundary_failure_never_opens_or_replays_an_unisolated_fork() {
    for (policy, outcome_unknown, inject) in [
        (json!({"boundaryError":-32601}), false, true),
        (
            json!({"boundaryError":-32603,"acceptBoundaryBeforeError":true}),
            false,
            true,
        ),
        (
            json!({"boundaryError":-32603,"acceptBoundaryBeforeError":true,"unsubscribeError":-32603}),
            true,
            true,
        ),
        (json!({"forkPermissions":{"sandbox":null}}), false, false),
    ] {
        let (directory, authorization) = harness_fixture().await;
        std::fs::write(
            directory.path().join("side-policy.json"),
            serde_json::to_vec(&policy).unwrap(),
        )
        .unwrap();
        let controller = &authorization.controller;
        let main = controller
            .call_authorized(
                "create",
                json!({"projectId":"project-a","prompt":"wait parent-only active task"}),
                &authorization,
            )
            .await
            .unwrap();
        let parent = main["threadId"].as_str().unwrap();
        let failure = controller
            .call_authorized(
                "createSideThread",
                json!({"threadId":parent}),
                &authorization,
            )
            .await
            .unwrap_err();
        let failure = failure.downcast_ref::<ApiError>().unwrap();
        assert_eq!(failure.status_code(), 503);
        assert_eq!(failure.outcome_unknown, outcome_unknown);
        assert!(failure.message.contains("侧边会话初始化失败"));
        let requests = harness_engine_requests(directory.path());
        let writes: Vec<_> = requests
            .iter()
            .filter(|request| {
                matches!(
                    request["method"].as_str(),
                    Some("thread/fork" | "thread/inject_items" | "thread/unsubscribe")
                )
            })
            .collect();
        assert_eq!(
            writes.len(),
            if inject { 3 } else { 2 },
            "创建、注入和释放均只能派发一次"
        );
        assert_eq!(writes[0]["method"], "thread/fork");
        assert_eq!(
            writes[1]["method"],
            if inject {
                "thread/inject_items"
            } else {
                "thread/unsubscribe"
            }
        );
        assert_eq!(writes.last().unwrap()["method"], "thread/unsubscribe");
        let id = writes[1]["params"]["threadId"].as_str().unwrap();
        assert_ne!(id, parent);
        assert_eq!(writes.last().unwrap()["params"]["threadId"], id);
        assert_eq!(
            controller
                .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
                .await
                .unwrap()["sideThreads"],
            json!([])
        );
        assert!(
            controller
                .call_authorized(
                    "send",
                    json!({"threadId":id,"prompt":"must not run","clientUserMessageId":"unisolated-side"}),
                    &authorization,
                )
                .await
                .is_err(),
            "即使关闭结果未知，也不能绕过登记向未初始化侧边发送"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|request| {
                    request["params"]["threadId"] == id && request["method"] == "turn/start"
                })
        );
        assert!(
            controller
                .call_authorized("thread", json!({"threadId":parent}), &authorization)
                .await
                .is_ok(),
            "边界失败不能关闭父会话"
        );
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_idle_presence_expiry_and_persistent_resume() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    let id = controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization)
        .await.unwrap()["threadId"].as_str().unwrap().to_owned();
    controller.call_authorized("send", json!({"threadId":id,"prompt":"持久侧边保留历史",
        "clientUserMessageId":"idle-first"}), &authorization).await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller.harness.release_idle_sides_for_test().await;
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"));
    // 同一设备两个页面分别租约，关闭一页不能使另一页仍在看的侧边被退订。
    for page in ["page-a", "page-b"] {
        controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":page,"sequence":1,"visible":true}),
            &authorization).await.unwrap();
    }
    controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":"page-a","sequence":2,"visible":false}),
        &authorization).await.unwrap();
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"));
    controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":"page-b","sequence":2,"visible":false}),
        &authorization).await.unwrap();
    controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":"page-b","sequence":1,"visible":true}),
        &authorization).await.unwrap();
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    let detail = controller.call_authorized("thread", json!({"threadId":id}), &authorization).await.unwrap();
    assert_eq!(detail["thread"]["ephemeral"], false);
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    let history = controller.call_authorized("history", json!({"threadId":id}), &authorization).await.unwrap();
    assert!(history.to_string().contains("持久侧边保留历史"));
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/resume"),
        "闲置后读取不应恢复执行");
    let sent = controller.call_authorized("send", json!({"threadId":id,"prompt":"退订后继续",
        "clientUserMessageId":"idle-second"}), &authorization).await.unwrap();
    assert_eq!(sent["deliveryState"], "accepted");
    let requests = harness_engine_requests(directory.path());
    assert_eq!(requests.iter().filter(|frame| frame["method"] == "thread/unsubscribe").count(), 1);
    assert_eq!(requests.iter().filter(|frame| frame["method"] == "thread/resume").count(), 1);
    assert!(!requests.iter().any(|frame| matches!(frame["method"].as_str(), Some("thread/delete" | "turn/interrupt"))));
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":"lost-page","sequence":1,"visible":true}),
        &authorization).await.unwrap();
    controller.harness.expire_side_views_for_test().await;
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    assert_eq!(harness_engine_requests(directory.path()).iter().filter(|frame| frame["method"] == "thread/unsubscribe").count(), 2,
        "页面直接离开且没有隐藏回执时，过期租约不能永久阻止闲置回收");
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_keeps_running_queue_questions_and_unknown_results() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    let id = controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization)
        .await.unwrap()["threadId"].as_str().unwrap().to_owned();
    controller.call_authorized("send", json!({"threadId":id,"prompt":"wait 执行中",
        "clientUserMessageId":"idle-active"}), &authorization).await.unwrap();
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    controller.call_authorized("send", json!({"threadId":id,"prompt":"队列保留",
        "clientUserMessageId":"idle-queued"}), &authorization).await.unwrap();
    controller.call_authorized("stop", json!({"threadId":id}), &authorization).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"),
        "暂停队列也不能被闲置回收清理");
    let queue = controller.call_authorized("queue", json!({"threadId":id}), &authorization).await.unwrap();
    controller.call_authorized("removeQueued", json!({"threadId":id,"messageId":queue["queuedMessages"][0]["id"]}),
        &authorization).await.unwrap();
    // 原生未知状态、待处理问答仍需保留，不能仅依赖计时器判断为空闲。
    controller.harness.seed_test_history(json!({"threadId":id,"events":[
        {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"unknown"}}}
    ]})).await.unwrap();
    let mut policy = json!({"readOverrides":{}});
    policy["readOverrides"][&id] = json!({"status":{"type":"unknown"}});
    std::fs::write(directory.path().join("side-policy.json"), policy.to_string()).unwrap();
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"));
    std::fs::write(directory.path().join("side-policy.json"), "{}").unwrap();
    controller.harness.seed_test_history(json!({"threadId":id,"events":[
        {"method":"thread/status/changed","params":{"threadId":id,"status":{"type":"idle"}}},
        {"id":991,"method":"item/tool/requestUserInput","params":{"threadId":id,"questions":[
            {"id":"idle-question","header":"确认","question":"保留待处理问答","options":[]}
        ]}}
    ]})).await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    controller.harness.age_side_for_test(&id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"));
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_persistent_overage_and_unknown_unsubscribe() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    let mut ids = Vec::new();
    for _ in 0..11 {
        ids.push(controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization)
            .await.unwrap()["threadId"].as_str().unwrap().to_owned());
    }
    std::fs::write(directory.path().join("side-policy.json"), r#"{"idleEventBurst":true}"#).unwrap();
    tokio::time::timeout(Duration::from_secs(10), controller.harness.release_idle_sides_for_test()).await
        .expect("回收不能持租约锁等待 RPC，阻断其他会话的流式事件");
    let requests = harness_engine_requests(directory.path());
    let unsubscribes: Vec<_> = requests.iter().filter(|frame| frame["method"] == "thread/unsubscribe").collect();
    assert_eq!(unsubscribes.len(), 1, "超过 10 个未活动持久加载项时只回收最早的超出项");
    assert_eq!(unsubscribes[0]["params"]["threadId"], ids[0]);
    std::fs::write(directory.path().join("side-policy.json"), r#"{"idleUnsubscribeError":true}"#).unwrap();
    controller.harness.age_side_for_test(&ids[1], 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    controller.harness.release_idle_sides_for_test().await;
    assert_eq!(harness_engine_requests(directory.path()).iter()
        .filter(|frame| frame["method"] == "thread/unsubscribe" && frame["params"]["threadId"] == ids[1]).count(), 1,
        "退订结果未知不能自动重试或误报成功");
    let detail = controller.call_authorized("thread", json!({"threadId":ids[1]}), &authorization).await.unwrap();
    assert_ne!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["sideIdleReleaseUnknown"], true);
    assert!(controller.call_authorized("send", json!({"threadId":ids[1],"prompt":"不能越过未知退订",
        "clientUserMessageId":"idle-unknown-barrier"}), &authorization).await.is_err());
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_new_view_cancels_before_unsubscribe() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    let id = controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization)
        .await.unwrap()["threadId"].as_str().unwrap().to_owned();
    std::fs::write(directory.path().join("side-policy.json"),
        json!({"idleReadDelayMs":300,"idleReadId":id}).to_string()).unwrap();
    let previous = harness_engine_requests(directory.path()).len();
    controller.harness.age_side_for_test(&id, 10801).await;
    let harness = controller.harness.clone();
    let release = tokio::spawn(async move { harness.release_idle_sides_for_test().await; });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !harness_engine_requests(directory.path()).iter().skip(previous).any(|frame|
            frame["method"] == "thread/read" && frame["params"]["threadId"] == id)
        { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    controller.call_authorized("sidePresence", json!({"threadId":id,"viewId":"reopened-page",
        "sequence":1,"visible":true}), &authorization).await.unwrap();
    release.await.unwrap();
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/unsubscribe"),
        "只读预检期间重新打开侧边时，最终派发必须取消旧闲置候选");
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_idle_temporary_history_and_capacity_removal() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    let mut ids = Vec::new();
    for _ in 0..17 {
        ids.push(controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization)
            .await.unwrap()["threadId"].as_str().unwrap().to_owned());
    }
    let id = &ids[0];
    controller.call_authorized("send", json!({"threadId":id,"prompt":"闲置前已取得的正文",
        "clientUserMessageId":"idle-temporary"}), &authorization).await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    controller.harness.age_side_for_test(id, 10801).await;
    controller.harness.release_idle_sides_for_test().await;
    let detail = controller.call_authorized("thread", json!({"threadId":id}), &authorization).await.unwrap();
    assert_eq!(detail["thread"]["sideIdleReleased"], true);
    assert_eq!(detail["thread"]["readOnly"], true);
    let history = controller.call_authorized("history", json!({"threadId":id}), &authorization).await.unwrap();
    assert!(history.to_string().contains("闲置前已取得的正文"));
    assert!(controller.call_authorized("send", json!({"threadId":id,"prompt":"不自动复活",
        "clientUserMessageId":"idle-expired"}), &authorization).await.is_err());
    let requests = harness_engine_requests(directory.path());
    assert_eq!(requests.iter().filter(|frame| frame["method"] == "thread/unsubscribe").count(), 1);
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_initialization_holds_child_lock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父上下文"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    std::fs::write(directory.path().join("side-policy.json"), r#"{"boundaryDelayMs":500}"#).unwrap();
    let create_auth = authorization.clone();
    let creating = tokio::spawn(async move {
        create_auth.controller.call_authorized("createSideThread", json!({"threadId":parent}), &create_auth).await
    });
    let id = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(frame) = harness_engine_requests(directory.path()).iter()
                .find(|frame| frame["method"] == "thread/inject_items")
            { return frame["params"]["threadId"].as_str().unwrap().to_owned(); }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    let delete_auth = authorization.clone();
    let deleted_id = id.clone();
    let deleting = tokio::spawn(async move {
        delete_auth.controller.call_authorized("deleteThread", json!({"threadId":deleted_id}), &delete_auth).await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!deleting.is_finished(), "边界注入尚未结束，删除必须等待该侧边初始化完成");
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/delete"));
    let created = creating.await.unwrap().unwrap();
    assert_eq!(created["threadId"], id);
    assert_eq!(deleting.await.unwrap().unwrap()["deleted"], true);
    let saved: Value = serde_json::from_slice(&crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap()).unwrap();
    assert!(saved["persistentSides"].get(&id).is_none());
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_external_unknown_delete_keeps_parent_relation() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = json!({"id":"external-parent","cwd":directory.path(),"ephemeral":false,
        "status":{"type":"idle"},"turns":[]});
    controller.harness.seed_test_subagents(json!({"rows":[parent,{
        "id":"external-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"external-parent",
        "status":{"type":"idle"},"turns":[]
    }]})).await.unwrap();
    std::fs::write(directory.path().join("delete-policy.json"),
        r#"{"error":{"code":-32000,"message":"unknown child deletion"}}"#).unwrap();
    assert!(controller.call_authorized("deleteThread", json!({"threadId":"external-parent"}), &authorization).await.is_err());
    let saved: Value = serde_json::from_slice(&crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap()).unwrap();
    assert_eq!(saved["deletions"]["external-child"]["attachedToThreadId"], "external-parent");
    assert_eq!(saved["deletions"]["external-child"]["state"], "unknown");
    assert!(saved["persistentSides"].get("external-child").is_none(), "外部侧边不能伪造创建权限快照");
    controller.harness.seed_test_subagents(json!({"rows":[parent]})).await.unwrap();
    let failure = controller.call_authorized("deleteThread", json!({"threadId":"external-parent"}), &authorization).await.unwrap_err();
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(!harness_engine_requests(directory.path()).iter().any(|frame|
        frame["method"] == "thread/delete" && frame["params"]["threadId"] == "external-parent"));
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_invalid_snapshot_stays_read_only() {
    let snapshot = json!({"parent":"snapshot-parent","permissions":{"approvalPolicy":"never",
        "approvalsReviewer":"user","sandboxPolicy":{"type":"readOnly"}},
        "collaborationMode":{"mode":"default","settings":{"developer_instructions":null}},
        "permissionMode":"read-only","initialized":true});
    for invalid in [json!({"permissions":{}}), json!({"collaborationMode":"bad"}),
        json!({"collaborationMode":{"mode":"default","settings":[]}})]
    {
        let mut side = snapshot.clone();
        side.as_object_mut().unwrap().extend(invalid.as_object().unwrap().clone());
        let (directory, authorization) = harness_fixture_with_store(Some(json!({"persistentSides":{"snapshot-side":side}}))).await;
        let controller = &authorization.controller;
        controller.harness.seed_test_subagents(json!({"rows":[{
            "id":"snapshot-side","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"snapshot-parent",
            "status":{"type":"idle"},"turns":[]
        }]})).await.unwrap();
        let view = controller.call_authorized("thread", json!({"threadId":"snapshot-side"}), &authorization).await.unwrap();
        assert_eq!(view["thread"]["readOnly"], true);
        assert!(controller.call_authorized("send", json!({"threadId":"snapshot-side","prompt":"不能扩大权限",
            "clientUserMessageId":"invalid-snapshot"}), &authorization).await.is_err());
        assert!(!harness_engine_requests(directory.path()).iter().any(|frame|
            matches!(frame["method"].as_str(), Some("turn/start" | "thread/resume"))));
        controller.harness.enabled.store(false, Ordering::Release);
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_boundary_malformed_attached_pages_never_delete() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    for response in [json!({}), json!({"data":null,"nextCursor":null}),
        json!({"data":[],"nextCursor":7}), json!({"data":[]})]
    {
        controller.harness.seed_test_subagents(json!({"rows":[{
            "id":"page-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},
            "attachedToThreadId":null,"turns":[]
        }]})).await.unwrap();
        std::fs::write(directory.path().join("side-policy.json"), json!({"attachedResponse":response}).to_string()).unwrap();
        let result = controller.call_authorized("deleteThread", json!({"threadId":"page-parent"}), &authorization).await;
        assert!(result.is_err(), "不完整的原生关联分页不能作为无侧边的证据：{response}");
        assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/delete"));
    }
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_delete_rechecks_relation_and_unknown_status() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    for changed in [json!({"status":null}), json!({"status":{"type":"future-status"}}),
        json!({"attachedToThreadId":"different-parent"}), json!({"id":"different-id"})]
    {
        controller.harness.seed_test_subagents(json!({"rows":[
            {"id":"relation-parent","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
            {"id":"relation-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"relation-parent",
                "status":{"type":"idle"},"turns":[]}
        ]})).await.unwrap();
        std::fs::write(directory.path().join("side-policy.json"),
            json!({"readOverrides":{"relation-child":changed}}).to_string()).unwrap();
        let result = controller.call_authorized("deleteThread", json!({"threadId":"relation-parent"}), &authorization).await;
        assert!(result.is_err(), "删除前必须核对准确关联及明确安全状态：{changed}");
        assert!(!harness_engine_requests(directory.path()).iter().any(|frame| frame["method"] == "thread/delete"));
    }
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_read_failure_preserves_other_sessions() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父会话"}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    let temporary = controller.call_authorized("createSideThread", json!({"threadId":parent}),
        &authorization).await.unwrap()["threadId"].clone();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    let persistent = controller.call_authorized("createSideThread", json!({"threadId":parent}),
        &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
    std::fs::write(directory.path().join("side-policy.json"),
        json!({"readFailures":[persistent]}).to_string()).unwrap();
    // 让已有的 200ms 只读缓存过期，避免把故障前的成功快照当成故障验证。
    tokio::time::sleep(Duration::from_millis(250)).await;
    let related = controller.call_authorized("relatedThreads", json!({"threadId":parent}), &authorization).await.unwrap();
    assert_eq!(related["sideThreadsComplete"], false);
    assert!(related["sideThreadsError"].as_str().is_some_and(|text| text.contains("read failure")));
    assert!(related["sideThreads"].as_array().unwrap().iter().any(|row| row["id"] == temporary));
    let sidebar = controller.call_authorized("sidebar", json!({}), &authorization).await.unwrap();
    assert!(sidebar["recent"].as_array().unwrap().iter().any(|row| row["id"] == parent));
    assert!(sidebar["sideThreadsError"].is_string());
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_boundary_overlapping_deletes_do_not_deadlock() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    controller.harness.seed_test_subagents(json!({"rows":[
        {"id":"root","cwd":directory.path(),"ephemeral":false,"status":{"type":"idle"},"turns":[]},
        {"id":"z-child","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"root",
            "status":{"type":"idle"},"turns":[]},
        {"id":"a-grandchild","cwd":directory.path(),"ephemeral":false,"attachedToThreadId":"z-child",
            "status":{"type":"idle"},"turns":[]}
    ]})).await.unwrap();
    let blocked = controller.harness.thread_lock("a-grandchild").await.lock_owned().await;
    let root_auth = authorization.clone();
    let mut root = tokio::spawn(async move {
        root_auth.controller.call_authorized("deleteThread", json!({"threadId":"root"}), &root_auth).await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !harness_engine_requests(directory.path()).iter().any(|frame|
            frame["method"] == "thread/read" && frame["params"]["threadId"] == "a-grandchild")
        { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    let child_auth = authorization.clone();
    let mut child = tokio::spawn(async move {
        child_auth.controller.call_authorized("deleteThread", json!({"threadId":"z-child"}), &child_auth).await
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(blocked);
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        let root_result = (&mut root).await.unwrap();
        let child_result = (&mut child).await.unwrap();
        assert!(root_result.is_ok(), "{root_result:?}");
        assert!(child_result.is_ok(), "{child_result:?}");
    }).await;
    if result.is_err() { root.abort(); child.abort(); }
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
    assert!(result.is_ok(), "祖先与后代删除不能互相持锁等待");
}

#[tokio::test]
async fn harness_service_side_persistent_setting_restart_queue_and_deletion() {
    let (directory, authorization) = harness_fixture().await;
    std::fs::write(directory.path().join("persistent-fixture"), "").unwrap();
    let controller = &authorization.controller;
    let main = controller.call_authorized("create",
        json!({"projectId":"project-a","prompt":"父会话参考历史","permissionMode":"read-only"}), &authorization).await.unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let temporary = controller.call_authorized("createSideThread",
        json!({"threadId":parent}), &authorization).await.unwrap();
    assert_eq!(temporary["thread"]["ephemeral"], true, "缺少偏好时必须默认临时侧边");
    controller.call_authorized("closeSideThread",
        json!({"threadId":temporary["threadId"],"parentThreadId":parent}), &authorization).await.unwrap();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    let side = controller.call_authorized("createSideThread",
        json!({"threadId":parent,"permissionMode":"read-only"}), &authorization).await.unwrap();
    let id = side["threadId"].as_str().unwrap();
    assert_eq!(side["thread"]["ephemeral"], false);
    assert_eq!(side["thread"]["parentThreadId"], parent);
    assert_eq!(side["thread"]["capabilities"]["sessionPermissions"], false);
    assert_eq!(controller.call_authorized("history", json!({"threadId":id}), &authorization).await.unwrap()["data"], json!([]));
    let sent = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"wait 持久侧边正文","clientUserMessageId":"persistent-first",
            "permissionMode":"full-access","collaborationMode":{"mode":"plan"}}), &authorization).await.unwrap();
    assert_eq!(sent["deliveryState"], "accepted");
    let queued = controller.call_authorized("send",
        json!({"threadId":id,"prompt":"保留的持久队列","clientUserMessageId":"persistent-queued"}), &authorization).await.unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    let closed = controller.call_authorized("closeSideThread",
        json!({"threadId":id,"parentThreadId":parent}), &authorization).await.unwrap();
    assert_eq!(closed["historyRetained"], true);
    assert_eq!(controller.call_authorized("relatedThreads", json!({"threadId":parent}), &authorization).await.unwrap()["sideThreads"][0]["id"], id);
    let blocked = controller.call_authorized("deleteThread", json!({"threadId":parent}), &authorization).await.unwrap_err();
    assert!(blocked.to_string().contains("侧边会话执行中"), "{blocked}");
    controller.call_authorized("stop", json!({"threadId":id}), &authorization).await.unwrap();
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":false}}}"#).unwrap();
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;

    let recovered = HarnessController::new(directory.path().to_owned()).unwrap();
    recovered.publish_access_policy(&RemoteAccessSettings { enabled:true, ..Default::default() });
    recovered.running.store(true, Ordering::SeqCst);
    recovered.auth.lock().await.devices.push(authorization.device.clone());
    let recovered_auth = recovered.authorization(authorization.device.clone(), Some("recovered"));
    let mut command = crate::process::hidden_tokio_command("node");
    command.arg(directory.path().join("engine.cjs")).stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    recovered.harness.install_test_process(crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap()).await;
    let related = recovered.call_authorized("relatedThreads", json!({"threadId":parent}), &recovered_auth).await.unwrap();
    assert_eq!(related["sideThreads"][0]["id"], id, "关闭开关和重启不能隐藏已有持久侧边");
    let history = recovered.call_authorized("history", json!({"threadId":id}), &recovered_auth).await.unwrap();
    assert!(history.to_string().contains("持久侧边正文"));
    assert!(!history.to_string().contains("父会话参考历史"));
    assert!(recovered.call_authorized("queue", json!({"threadId":id}), &recovered_auth).await.unwrap().to_string().contains("保留的持久队列"));
    let detail = recovered.call_authorized("thread", json!({"threadId":id}), &recovered_auth).await.unwrap();
    assert_eq!(detail["thread"]["capabilities"]["forkThread"], false);
    for action in ["forkThread", "createSideThread", "pinThread", "editMessage"] {
        assert!(recovered.call_authorized(action, json!({"threadId":id,"pinned":true}), &recovered_auth).await.is_err(), "{action}");
    }
    recovered.call_authorized("send", json!({"threadId":id,"prompt":"重启后继续",
        "clientUserMessageId":"persistent-recovered","model":"gpt-6.1-sol","permissionMode":"full-access"}), &recovered_auth).await.unwrap();
    let requests: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap()
        .lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let forks: Vec<_> = requests.iter().filter(|request| request["method"] == "thread/fork").collect();
    assert_eq!(forks[1]["params"]["attachToSource"], true);
    assert!(forks[1]["params"]["config"].get("features.goals").is_none());
    let resumed = requests.iter().find(|request| request["method"] == "thread/resume" && request["params"]["threadId"] == id).unwrap();
    assert_eq!(resumed["params"]["sandbox"], "read-only");
    let last = requests.iter().rev().find(|request| request["method"] == "turn/start" && request["params"]["threadId"] == id).unwrap();
    assert_eq!(last["params"]["sandboxPolicy"]["type"], "readOnly");
    assert_eq!(last["params"]["collaborationMode"]["mode"], "default");
    assert_eq!(last["params"]["collaborationMode"]["settings"]["model"], "gpt-6.1-sol");
    let sidebar = recovered.call_authorized("sidebar", json!({}), &recovered_auth).await.unwrap();
    assert!(!sidebar["recent"].as_array().unwrap().iter().any(|row| row["id"] == id));
    recovered.harness.seed_test_history(json!({"threadId":id,"finish":true})).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let goal = recovered.call_authorized("setGoal", json!({"threadId":id,"prompt":"持久侧边独立目标"}),
        &recovered_auth).await.unwrap();
    assert_eq!(goal["goal"]["objective"], "持久侧边独立目标");
    recovered.call_authorized("updateGoal", json!({"threadId":id,"operation":"pause",
        "objective":goal["goal"]["objective"],"expectedCreatedAt":goal["goal"]["createdAt"],
        "expectedObjective":goal["goal"]["objective"],"expectedStatus":goal["goal"]["status"]}),
        &recovered_auth).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    recovered.harness.seed_test_subagents(json!({"rows":[
        {"id":"archived-side","attachedToThreadId":parent,"ephemeral":false,"archived":true,
            "cwd":directory.path(),"status":{"type":"idle"},"turns":[]},
        {"id":"nested-side","attachedToThreadId":"archived-side","ephemeral":false,
            "cwd":directory.path(),"status":{"type":"idle"},"turns":[]}
    ]})).await.unwrap();
    recovered.call_authorized("deleteThread", json!({"threadId":parent}), &recovered_auth).await.unwrap();
    let saved: Value = serde_json::from_slice(&crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).unwrap()).unwrap();
    assert!(saved["persistentSides"].get(id).is_none());
    assert!(saved["queues"].get(id).is_none());
    let requests: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap()
        .lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let deletions: Vec<_> = requests.iter().filter(|request| request["method"] == "thread/delete")
        .map(|request| request["params"]["threadId"].clone()).collect();
    assert_eq!(deletions, vec![json!("nested-side"),json!("archived-side"),json!(id),json!(parent)]);
    recovered.harness.enabled.store(false, Ordering::Release);
    recovered.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_persistent_missing_native_child_keeps_unknown_delete_barrier() {
    let saved = json!({"persistentSides":{"lost-side":{"parent":"delete-parent",
        "permissions":{},"collaborationMode":null,"permissionMode":null,"initialized":true}},
        "deletions":{"lost-side":{"state":"unknown","deviceId":"device","requestId":"original-delete"}}});
    let (directory, authorization) = harness_fixture_with_store(Some(saved)).await;
    let controller = &authorization.controller;
    controller.harness.seed_test_subagents(json!({"rows":[{
        "id":"delete-parent","cwd":directory.path(),"ephemeral":false,"threadSource":"user",
        "attachedToThreadId":null,"status":{"type":"idle"},"turns":[]
    }]})).await.unwrap();
    let failure = controller.call_authorized("deleteThread", json!({"threadId":"delete-parent"}),
        &authorization).await.unwrap_err();
    assert!(failure.to_string().contains("尚未确认的删除"), "{failure}");
    assert!(!std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap().contains("\"thread/delete\""));
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_persistent_rejects_old_engine_and_uninitialized_history() {
    for policy in [json!({"userAgent":"codex_cli_rs/0.165.0-alpha.9"}), json!({"boundaryError":-32000})] {
        let (directory, authorization) = harness_fixture().await;
        let controller = &authorization.controller;
        std::fs::write(directory.path().join("side-policy.json"), policy.to_string()).unwrap();
        let parent = controller.call_authorized("create", json!({"projectId":"project-a","prompt":"父任务"}),
            &authorization).await.unwrap()["threadId"].as_str().unwrap().to_owned();
        crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
            r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
        let failure = controller.call_authorized("createSideThread", json!({"threadId":parent}), &authorization).await.unwrap_err();
        if policy.get("userAgent").is_some() {
            assert!(failure.to_string().contains("升级"), "{failure}");
            assert!(!std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap().contains("\"thread/fork\""));
        } else {
            assert!(failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
            let related = controller.call_authorized("relatedThreads", json!({"threadId":parent}), &authorization).await.unwrap();
            let id = related["sideThreads"][0]["id"].as_str().unwrap();
            let detail = controller.call_authorized("thread", json!({"threadId":id}), &authorization).await.unwrap();
            assert_eq!(detail["thread"]["readOnly"], true);
            assert!(controller.call_authorized("send", json!({"threadId":id,"prompt":"不能发送","clientUserMessageId":"uninitialized"}),
                &authorization).await.is_err());
        }
        controller.harness.enabled.store(false, Ordering::Release);
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_create_send_queue_stop_close_stays_in_memory() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({
                "projectId":"project-a","prompt":"wait parent","model":"gpt-6.1-sol"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_ne!(id, parent);
    assert_eq!(created["thread"]["viewKind"], "side");
    assert_eq!(created["thread"]["readOnly"], false);
    assert_eq!(created["thread"]["ephemeral"], true);
    let empty = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(empty["data"], json!([]));
    let payload = json!({"threadId":id,"prompt":"wait 侧边专属内容","clientUserMessageId":"side-message-1"});
    let first = controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    let retry = controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(first, retry);
    assert_eq!(first["deliveryState"], "accepted");
    assert!(controller.call_authorized("send",json!({
        "threadId":id,"prompt":"执行中改模型","model":"different-model","clientUserMessageId":"side-model-change"
    }),&authorization).await.is_err());
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(history.to_string().contains("侧边专属内容"));
    assert!(!history.to_string().contains("wait parent"));
    assert_eq!(history["sideHistoryVersion"], 1);
    let queued = controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"追加要求","clientUserMessageId":"side-message-2"
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued["deliveryState"], "queued");
    assert_eq!(queued["confirmed"], true);
    assert_eq!(queued["queuedMessages"].as_array().unwrap().len(), 1);
    let queued_retry = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"追加要求","clientUserMessageId":"side-message-2"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(queued_retry, queued, "重复提交不能产生第二条队列消息");
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(detail["thread"]["queuedMessages"], queued["queuedMessages"]);
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(
        !history.to_string().contains("追加要求"),
        "入队确认不能提前插入正文"
    );
    for action in [
        "createSideThread",
        "deleteThread",
        "pinThread",
        "setGoal",
        "editMessage",
    ] {
        assert!(
            controller
                .call_authorized(action, json!({"threadId":id,"pinned":true}), &authorization)
                .await
                .is_err(),
            "{action}"
        );
    }
    assert!(
        controller
            .call_authorized(
                "closeSideThread",
                json!({
                    "threadId":id,"parentThreadId":"wrong-parent"
                }),
                &authorization
            )
            .await
            .is_err()
    );
    assert!(
        controller
            .call_authorized(
                "closeSideThread",
                json!({
                    "threadId":parent,"parentThreadId":"wrong-parent"
                }),
                &authorization
            )
            .await
            .is_err()
    );
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let paused = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(paused["queuedMessages"][0]["pausedReason"], "消息已暂停");
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["sideThreads"][0]["id"], id);
    assert_eq!(list["sideThreads"][0]["title"], "wait 侧边专属内容");
    assert!(list["sideThreads"][0]["priority"].is_object(), "侧边列表保留七种状态所需的原生投影");
    assert_eq!(list["sideThreads"][0]["externalWriter"], false);
    assert!(list["sideThreads"][0]["requests"].is_array());
    assert_eq!(list["sideThreads"][0]["scheduledMessageSummary"]["count"], 0);
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({
                "threadId":id,"parentThreadId":parent
            }),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert_eq!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .code,
        410
    );
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":parent}), &authorization)
            .await
            .is_ok()
    );
    let state =
        crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).map(|bytes| String::from_utf8(bytes).unwrap()).unwrap();
    assert!(!state.contains(id));
    assert!(!state.contains("侧边专属内容"));
    let calls: Vec<Value> = std::fs::read_to_string(directory.path().join("requests.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "thread/fork")
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .count(),
        1
    );
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/steer" && call["params"]["threadId"] == id)
            .count(),
        0
    );
    assert!(!calls.iter().any(|call| call["params"]["threadId"] == id
        && matches!(
            call["method"].as_str(),
            Some("thread/resume" | "thread/turns/list" | "thread/items/list")
        )));
    controller.harness.release().await;
}

async fn harness_active_side_fixture() -> (tempfile::TempDir, HarnessAuthorization, String) {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent"}),
            &authorization,
        )
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":main["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap().to_owned();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait first","clientUserMessageId":"side-first"}),
            &authorization,
        )
        .await
        .unwrap();
    (directory, authorization, id)
}

async fn harness_wait_side_starts(directory: &std::path::Path, id: &str, expected: usize) {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if harness_engine_requests(directory)
                .iter()
                .filter(|frame| {
                    frame["method"] == "turn/start" && frame["params"]["threadId"] == id
                })
                .count()
                >= expected
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("侧边队列没有按正常完成事件继续派发");
}

#[tokio::test]
async fn harness_service_side_queue_waits_for_completion_and_dispatches_fifo_without_model_options()
 {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let cursor = controller
        .call_authorized("events", json!({}), &authorization)
        .await
        .unwrap();
    for index in 0..2 {
        let payload = json!({"threadId":id,"prompt":format!("wait queued {index}"),
            "clientUserMessageId":format!("queued-{index}"),"model":"gpt-6.1-sol","reasoningEffort":"high"});
        let queued = controller
            .call_authorized("send", payload.clone(), &authorization)
            .await
            .unwrap();
        assert_eq!(queued["deliveryState"], "queued");
        assert_eq!(
            queued["queuedMessages"].as_array().unwrap().len(),
            index + 1
        );
        assert!(queued["queuedMessages"][index]["submissionOptions"]["model"].is_null());
        assert!(
            queued["queuedMessages"][index]["submissionOptions"]["reasoningEffort"].is_null()
        );
        assert_eq!(
            controller
                .call_authorized("send", payload, &authorization)
                .await
                .unwrap(),
            queued
        );
    }
    let events = controller
        .call_authorized(
            "events",
            json!({"epoch":cursor["epoch"],"cursor":cursor["cursor"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert!(events["events"].as_array().unwrap().iter().any(|frame| {
        frame["method"] == "thread/queue/changed"
            && frame["params"]["threadId"] == id
            && frame["params"]["queuedMessages"]
                .as_array()
                .is_some_and(|queue| queue.len() == 2)
    }));
    let starts = || {
        harness_engine_requests(directory.path())
            .into_iter()
            .filter(|frame| {
                frame["method"] == "turn/start" && frame["params"]["threadId"] == id
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(starts().len(), 1);
    for expected in 2..=3 {
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        harness_wait_side_starts(directory.path(), &id, expected).await;
        let frames = starts();
        assert_eq!(frames.len(), expected);
        assert_eq!(
            frames[expected - 1]["params"]["clientUserMessageId"],
            format!("queued-{}", expected - 2)
        );
        assert!(frames[expected - 1]["params"].get("model").is_none());
        assert!(frames[expected - 1]["params"].get("effort").is_none());
        assert_eq!(
            frames[expected - 1]["params"]["collaborationMode"],
            json!({"mode":"default","settings":{"model":"gpt-6.1-sol",
                "reasoning_effort":"high","developer_instructions":null}}),
            "排队续发也必须显式保留侧边模式和自身模型、深度"
        );
    }
    assert!(
        !harness_engine_requests(directory.path())
            .iter()
            .any(|frame| frame["method"] == "turn/steer" && frame["params"]["threadId"] == id)
    );
    assert!(
        !crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).map(|bytes| String::from_utf8(bytes).unwrap())
            .unwrap()
            .contains(&id)
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_queue_supports_edit_reorder_remove_and_manual_retry() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let mut messages = Vec::new();
    for index in 0..3 {
        let queued = controller.call_authorized("send", json!({"threadId":id,
            "prompt":format!("wait queued {index}"),"clientUserMessageId":format!("queued-{index}")}),
            &authorization).await.unwrap();
        messages.push(queued["queuedMessages"][index].clone());
    }
    let ids: Vec<_> = messages
        .iter()
        .map(|message| message["id"].clone())
        .collect();
    controller
        .call_authorized(
            "reorderQueued",
            json!({"threadId":id,
        "messageIds":[ids[2],ids[1],ids[0]],"expectedMessageIds":ids}),
            &authorization,
        )
        .await
        .unwrap();
    let message = &messages[2];
    let editing = controller
        .call_authorized(
            "beginQueuedEdit",
            json!({"threadId":id,
        "editId":"side-edit","messageId":message["id"],"originalText":message["text"],
        "clientUserMessageId":message["clientUserMessageId"],"createdAt":message["createdAt"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(editing["editState"], "editing");
    let draft = controller
        .call_authorized(
            "queueEdit",
            json!({"threadId":id,"editId":"side-edit"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(draft["draftText"], "wait queued 2");
    let edited = controller
        .call_authorized(
            "editQueued",
            json!({"threadId":id,"editId":"side-edit","prompt":"wait edited","images":[]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(edited["editState"], "committed");
    assert_eq!(edited["queuedMessages"][0]["text"], "wait edited");
    controller
        .call_authorized(
            "removeQueued",
            json!({"threadId":id,"messageId":messages[1]["id"]}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(850)).await;
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 2);
    assert_eq!(queue["queuedMessages"][0]["pausedReason"], "消息已暂停");
    assert_eq!(queue["queuedMessages"][1]["pausedReason"], "消息已暂停");
    let starts = harness_engine_requests(directory.path())
        .into_iter()
        .filter(|frame| frame["method"] == "turn/start" && frame["params"]["threadId"] == id)
        .count();
    assert_eq!(starts, 1, "停止之后不能自动发送剩余队列");
    let retried = controller
        .call_authorized(
            "steerQueued",
            json!({"threadId":id,"messageId":messages[2]["id"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert!(
        retried["turnId"].is_string(),
        "手动重试回执保留实际接收轮次"
    );
    harness_wait_side_starts(directory.path(), &id, 2).await;
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert!(
        !queue["queuedMessages"][0]["pausedReason"].is_null(),
        "手动重试一条不能恢复其它暂停消息"
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_compaction_allows_queue_changes_and_resumes_fifo() {
    for active in [false, true] {
        let (directory, authorization, id) = harness_active_side_fixture().await;
        let controller = &authorization.controller;
        let history = controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        let turn = history["data"][0]["id"].as_str().unwrap();
        if !active {
            controller
                .harness
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
        }
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"events":[{
            "method":"item/started","params":{"threadId":id,"turnId":turn,
                "item":{"id":"compact-side","type":"contextCompaction"}}}]}))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let view = controller
                    .call_authorized("thread", json!({"threadId":id}), &authorization)
                    .await
                    .unwrap();
                if view["thread"]["compaction"]["state"] == "running" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let mut messages = Vec::new();
        for index in 0..3 {
            let payload = json!({"threadId":id,"prompt":format!("wait compact queued {index}"),
                "clientUserMessageId":format!("compact-queued-{index}"),"queueOnly":true});
            let queued = controller
                .call_authorized("send", payload.clone(), &authorization)
                .await
                .unwrap();
            assert_eq!(queued["deliveryState"], "queued");
            assert_eq!(
                queued["queuedMessages"].as_array().unwrap().len(),
                index + 1
            );
            assert_eq!(
                controller
                    .call_authorized("send", payload, &authorization)
                    .await
                    .unwrap(),
                queued,
                "压缩期间重复提交不能生成第二份队列消息"
            );
            messages.push(queued["queuedMessages"][index].clone());
        }
        let ids: Vec<_> = messages
            .iter()
            .map(|message| message["id"].clone())
            .collect();
        controller
            .call_authorized(
                "reorderQueued",
                json!({"threadId":id,
            "messageIds":[ids[2],ids[1],ids[0]],"expectedMessageIds":ids}),
                &authorization,
            )
            .await
            .unwrap();
        let message = &messages[2];
        let editing = controller.call_authorized("beginQueuedEdit", json!({"threadId":id,
            "editId":"compact-edit","messageId":message["id"],"originalText":message["text"],
            "clientUserMessageId":message["clientUserMessageId"],"createdAt":message["createdAt"]}),
            &authorization).await.unwrap();
        assert_eq!(editing["editState"], "editing");
        let edited = controller
            .call_authorized(
                "editQueued",
                json!({"threadId":id,
            "editId":"compact-edit","prompt":"wait edited during compaction"}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(
            edited["queuedMessages"][0]["text"],
            "wait edited during compaction"
        );
        let removed = controller
            .call_authorized(
                "removeQueued",
                json!({"threadId":id,
            "messageId":messages[1]["id"]}),
                &authorization,
            )
            .await
            .unwrap();
        assert_eq!(removed["queuedMessages"].as_array().unwrap().len(), 2);
        let failure = controller
            .call_authorized(
                "steerQueued",
                json!({"threadId":id,
            "messageId":messages[0]["id"]}),
                &authorization,
            )
            .await
            .unwrap_err();
        assert!(failure.to_string().contains("压缩期间不能引导"));
        tokio::time::sleep(Duration::from_millis(350)).await;
        let starts = || {
            harness_engine_requests(directory.path())
                .into_iter()
                .filter(|frame| {
                    frame["method"] == "turn/start" && frame["params"]["threadId"] == id
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(starts().len(), 1, "压缩期间不能派发排队消息");
        controller.harness.seed_test_history(json!({"threadId":id,"events":[{
            "method":"item/completed","params":{"threadId":id,"turnId":turn,
                "item":{"id":"compact-side","type":"contextCompaction","status":"completed"}}}]}))
            .await.unwrap();
        if active {
            controller
                .harness
                .seed_test_history(json!({"threadId":id,"finish":true}))
                .await
                .unwrap();
        }
        harness_wait_side_starts(directory.path(), &id, 2).await;
        assert_eq!(
            starts()[1]["params"]["clientUserMessageId"],
            "compact-queued-2"
        );
        assert_eq!(
            starts()[1]["params"]["input"][0]["text"],
            "wait edited during compaction"
        );
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true}))
            .await
            .unwrap();
        harness_wait_side_starts(directory.path(), &id, 3).await;
        assert_eq!(
            starts()[2]["params"]["clientUserMessageId"],
            "compact-queued-0"
        );
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/steer"
                    && frame["params"]["threadId"] == id)
        );
        assert!(
            !crate::storage::test_read(directory.path(), crate::storage::Domain::Codex).map(|bytes| String::from_utf8(bytes).unwrap())
                .unwrap()
                .contains(&id),
            "侧边压缩队列仍只保留在内存"
        );
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_queue_unknown_delivery_pauses_followers_without_replay() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    for (client, prompt) in [
        ("uncertain-side-queued", "uncertain queued"),
        ("follower", "wait follower"),
    ] {
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,
            "prompt":prompt,"clientUserMessageId":client}),
                &authorization,
            )
            .await
            .unwrap();
    }
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"finish":true}))
        .await
        .unwrap();
    harness_wait_side_starts(directory.path(), &id, 2).await;
    tokio::time::sleep(Duration::from_millis(850)).await;
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(
        queue["queuedMessages"][0]["submission"]["status"],
        "outcome-unknown"
    );
    assert!(!queue["queuedMessages"][1]["pausedReason"].is_null());
    let calls = harness_engine_requests(directory.path());
    assert_eq!(
        calls
            .iter()
            .filter(|frame| frame["method"] == "turn/start"
                && frame["params"]["clientUserMessageId"] == "uncertain-side-queued")
            .count(),
        1
    );
    assert!(!calls.iter().any(|frame| frame["method"] == "turn/start"
        && frame["params"]["clientUserMessageId"] == "follower"));
    let state = controller
        .call_authorized(
            "sendState",
            json!({"threadId":id,
        "clientUserMessageId":"uncertain-side-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        state["deliveryState"], "accepted",
        "只读原生证据可以确认已接收的同一消息"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_concurrent_queue_and_fast_operations_keep_sessions_independent() {
    let (_directory, authorization, first_id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    let detail = controller
        .call_authorized("thread", json!({"threadId":first_id}), &authorization)
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":detail["thread"]["parentThreadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let second_id = created["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":second_id,"prompt":"wait second",
        "clientUserMessageId":"second-first"}),
            &authorization,
        )
        .await
        .unwrap();
    let fast_authorization =
        controller.authorization(authorization.device.clone(), Some("setFast"));
    let (first, fast, second) = tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(
            controller.call_authorized(
                "send",
                json!({"threadId":first_id,
                "prompt":"wait queued one","clientUserMessageId":"concurrent-one"}),
                &authorization
            ),
            controller.call_authorized(
                "setFast",
                json!({"threadId":second_id,
                "model":"gpt-6.1-sol","enabled":true}),
                &fast_authorization
            ),
            controller.call_authorized(
                "send",
                json!({"threadId":second_id,
                "prompt":"wait queued two","clientUserMessageId":"concurrent-two"}),
                &authorization
            ),
        )
    })
    .await
    .expect("不同侧边的入队与 Fast 操作不能交叉持锁等待");
    assert_eq!(first.unwrap()["deliveryState"], "queued");
    assert_eq!(fast.unwrap()["enabled"], true);
    assert_eq!(second.unwrap()["deliveryState"], "queued");
    for (id, client) in [
        (first_id.as_str(), "concurrent-one"),
        (second_id, "concurrent-two"),
    ] {
        let queue = controller
            .call_authorized("queue", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
        assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], client);
    }
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_async_answer_steers_waiting_turn_without_consuming_queue() {
    let (directory, authorization, id) = harness_active_side_fixture().await;
    let controller = &authorization.controller;
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait queued",
        "clientUserMessageId":"queued"}),
            &authorization,
        )
        .await
        .unwrap();
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let turn = &history["data"][0]["id"];
    controller
        .harness
        .seed_test_history(json!({"threadId":id,"events":[
            {"method":"item/completed","params":{"threadId":id,"turnId":turn,
                "item":{"id":"async-question","type":"agentMessage","text":"请选择",
                    "questions":[{"title":"采用哪一种？","options":["第一种","第二种"]}]}}}
        ]}))
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let detail = controller
                .call_authorized("thread", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            if let Some(request) = detail["thread"]["requests"]
                .as_array()
                .unwrap()
                .iter()
                .find(|request| request["method"] == "remote/requestUserInputAsync")
            {
                break request.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let mut response = json!({"answers":{}});
    response["answers"][request["params"]["questions"][0]["id"].as_str().unwrap()] =
        json!({"answers":["第一种"]});
    controller
        .call_authorized(
            "answer",
            json!({"threadId":id,"method":request["method"],
        "requestId":request["id"],"response":response}),
            &authorization,
        )
        .await
        .unwrap();
    let calls = harness_engine_requests(directory.path());
    assert_eq!(calls.iter().filter(|frame| frame["method"] == "turn/steer"
        && frame["params"]["threadId"] == id).count(), 1, "询问答案需要立即补充到等待中的任务");
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(queue["queuedMessages"][0]["clientUserMessageId"], "queued");
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_queue_failed_turn_and_revoked_device_do_not_dispatch() {
    for revoke in [false, true] {
        let (directory, authorization, id) = harness_active_side_fixture().await;
        let controller = &authorization.controller;
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"wait queued",
            "clientUserMessageId":"queued"}),
                &authorization,
            )
            .await
            .unwrap();
        if revoke {
            controller.auth.lock().await.devices.clear();
        }
        controller
            .harness
            .seed_test_history(json!({"threadId":id,"finish":true,
            "status":if revoke {"completed"} else {"failed"}}))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(1600)).await;
        assert!(
            !harness_engine_requests(directory.path())
                .iter()
                .any(|frame| frame["method"] == "turn/start"
                    && frame["params"]["clientUserMessageId"] == "queued")
        );
        if !revoke {
            let queue = controller
                .call_authorized("queue", json!({"threadId":id}), &authorization)
                .await
                .unwrap();
            assert!(!queue["queuedMessages"][0]["pausedReason"].is_null());
        }
        controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_service_side_expiry_keeps_final_history_and_allows_read_ack_and_close() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"parent","model":"gpt-6.1-sol"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"wait side",
            "clientUserMessageId":"expiry-input"}),
            &authorization,
        )
        .await
        .unwrap();
    let pending = controller
        .call_authorized(
            "send",
            json!({"threadId":id,
        "prompt":"wait expired queued","clientUserMessageId":"expiry-queued"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(pending["deliveryState"], "queued");
    let history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let turn = history["data"][0]["id"].as_str().unwrap();
    controller.harness.seed_test_history(json!({"threadId":id,"events":[
        {"method":"item/completed","params":{"threadId":id,"turnId":turn,
            "item":{"id":"final-answer","type":"agentMessage","text":"过期前的最终回复"}}},
        {"method":"turn/completed","params":{"threadId":id,"turn":{"id":turn,"status":"completed","items":[]}}},
        {"method":"thread/unloaded","params":{"threadId":id}}
    ]})).await.unwrap();
    let mut detail = Value::Null;
    for _ in 0..100 {
        detail = controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap();
        if detail["thread"]["sideThreadExpired"] == true {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(detail["thread"]["sideThreadExpired"], true);
    assert_eq!(detail["thread"]["readOnly"], true);
    assert_eq!(detail["thread"]["priority"]["active"], false);
    assert_eq!(
        detail["thread"]["queuedMessages"],
        json!([]),
        "侧边过期时释放待发队列"
    );
    let retained = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(retained.to_string().contains("过期前的最终回复"));
    assert!(retained.to_string().contains("wait side"));
    assert_eq!(detail["thread"]["hasUnreadTurn"], true);
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["sideThreads"][0]["id"], id);
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], true);
    assert!(
        controller
            .call_authorized(
                "send",
                json!({"threadId":id,"prompt":"不能重启",
        "clientUserMessageId":"expired-send"}),
                &authorization
            )
            .await
            .is_err()
    );
    controller
        .call_authorized("markRead", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let list = controller
        .call_authorized("relatedThreads", json!({"threadId":parent}), &authorization)
        .await
        .unwrap();
    assert_eq!(list["sideThreads"][0]["hasUnreadTurn"], false);
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(sidebar["unreadSideThreads"], json!([]));
    // 引擎已退出时仍须读回同一份最终正文，已读与主动关闭都不能等待或重启引擎。
    controller.harness.release().await;
    let offline_history = controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(offline_history, retained);
    let offline_detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(offline_detail["thread"]["sideThreadExpired"], true);
    controller
        .call_authorized("markRead", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert!(
        controller
            .call_authorized("history", json!({"threadId":id}), &authorization)
            .await
            .is_err()
    );
    let calls = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let calls: Vec<Value> = calls
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|call| call["method"] == "turn/start" && call["params"]["threadId"] == id)
            .count(),
        1
    );
    assert!(!calls.iter().any(|call| call["params"]["threadId"] == id
        && matches!(
            call["method"].as_str(),
            Some("thread/resume" | "thread/unsubscribe")
        )));
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_service_side_unknown_send_is_not_replayed_and_approval_is_bound() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let main = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait parent"}),
            &authorization,
        )
        .await
        .unwrap();
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":main["threadId"]}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let payload =
        json!({"threadId":id,"prompt":"uncertain side","clientUserMessageId":"unknown-side"});
    assert!(
        controller
            .call_authorized("send", payload.clone(), &authorization)
            .await
            .is_err()
    );
    let retry = controller
        .call_authorized("send", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(retry["outcomeUnknown"], true);
    tokio::time::sleep(Duration::from_millis(100)).await;
    controller
        .call_authorized(
            "send",
            json!({
                "threadId":id,"prompt":"approval side","clientUserMessageId":"approval-side"
            }),
            &authorization,
        )
        .await
        .unwrap();
    let detail = controller
        .call_authorized("thread", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let request = &detail["thread"]["requests"][0];
    assert!(request["id"].is_number());
    controller.call_authorized("approve",json!({
        "threadId":id,"method":request["method"],"requestId":request["id"],"decision":"accept"
    }),&authorization).await.unwrap();
    let log = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|call| call["method"] == "turn/start"
                && call["params"]["clientUserMessageId"] == "unknown-side")
            .count(),
        1
    );
    controller.harness.release().await;
}

#[test]
#[ignore = "显式提供隔离原生引擎后验收服务侧边会话"]
fn harness_service_side_real_app_server_lifecycle() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        runtime.block_on(check_service_side_real_app_server_lifecycle())
    }));
    // 断言、原生进程及模拟上游关闭均在验收主体完成；管道的阻塞读取不能让测试运行时无限等待。
    runtime.shutdown_timeout(Duration::from_secs(3));
    if let Err(failure) = result {
        std::panic::resume_unwind(failure);
    }
}

async fn check_service_side_real_app_server_lifecycle() {
    let executable = std::env::var_os("ELVES_SERVICE_CHECK_EXE").unwrap();
    // 原生验收直接安装指定引擎，不先创建随后被覆盖且未消费输出的模拟子进程。
    let (directory, authorization) = harness_authorization_fixture(None).await;
    let controller = &authorization.controller;
    controller.harness.release().await;
    eprintln!("原生侧边验收：准备隔离配置");
    let home = directory.path().join("side-codex-home");
    std::fs::create_dir_all(&home).unwrap();
    struct SettingsGuard(Option<PathBuf>);
    impl Drop for SettingsGuard {
        fn drop(&mut self) {
            crate::paths::set_settings_path_for_tests(self.0.take());
        }
    }
    let settings_path = directory.path().join("settings.json");
    let settings = crate::settings::BackendSettings {
        codex_home_path: home.to_string_lossy().into_owned(),
        ..Default::default()
    };
    std::fs::write(&settings_path, serde_json::to_vec(&settings).unwrap()).unwrap();
    let _settings = SettingsGuard(crate::paths::set_settings_path_for_tests(Some(
        settings_path,
    )));
    let requests = Arc::new(tokio::sync::Mutex::new(Vec::<Value>::new()));
    let delay = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let router = Router::new().route("/v1/responses", post(
        |State((requests, delay)):State<(Arc<tokio::sync::Mutex<Vec<Value>>>,Arc<std::sync::atomic::AtomicU64>)>,
         Json(request):Json<Value>| async move {
            let mut rows=requests.lock().await; rows.push(request);
            let id=format!("side-native-{}",rows.len()); drop(rows);
            tokio::time::sleep(Duration::from_millis(delay.load(Ordering::SeqCst))).await;
            let item=json!({"id":id,"type":"message","role":"assistant","phase":"final_answer",
                "content":[{"type":"output_text","text":"SIDE_NATIVE_REPLY","annotations":[]}]});
            let frames=[
                json!({"type":"response.created","response":{"id":id,"status":"in_progress","output":[]}}),
                json!({"type":"response.output_item.added","output_index":0,"item":item}),
                json!({"type":"response.output_text.delta","output_index":0,"item_id":id,"content_index":0,"delta":"SIDE_NATIVE_REPLY"}),
                json!({"type":"response.output_item.done","output_index":0,"item":item}),
                json!({"type":"response.completed","response":{"id":id,"status":"completed","output":[item],
                    "usage":{"input_tokens":10,"output_tokens":10,"total_tokens":20}}}),
            ];
            ([("content-type","text/event-stream")],frames.iter().map(|frame|
                format!("event: {}\ndata: {frame}\n\n",frame["type"].as_str().unwrap())).collect::<String>())
        }
    )).with_state((requests.clone(),delay.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    std::fs::write(home.join("config.toml"),format!(
        "model=\"gpt-6-astra\"\nmodel_provider=\"side-test\"\napproval_policy=\"never\"\nsandbox_mode=\"read-only\"\n[model_providers.side-test]\nname=\"Isolated side test\"\nbase_url=\"http://127.0.0.1:{port}/v1\"\nwire_api=\"responses\"\nrequires_openai_auth=false\nsupports_websockets=false\n"
    )).unwrap();
    eprintln!("原生侧边验收：启动独立 app-server");
    let mut command = crate::process::hidden_tokio_command(executable);
    command
        .args(["app-server"])
        .env("CODEX_HOME", &home)
        .current_dir(directory.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    controller
        .harness
        .install_test_process(
            crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap(),
        )
        .await;
    controller.harness.prepare().await.unwrap();
    eprintln!("原生侧边验收：开始主会话和侧边轮次");
    async fn completed(auth: &HarnessAuthorization, id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Ok(history) = auth
                    .controller
                    .call_authorized("history", json!({"threadId":id}), auth)
                    .await
                {
                    if history["data"][0]["status"] == "completed" {
                        return history;
                    }
                    assert_ne!(history["data"][0]["status"], "failed", "{history}");
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("隔离会话未完成")
    }
    let main = controller
        .call_authorized(
            "create",
            json!({"prompt":"PARENT_NATIVE_CONTEXT","model":"gpt-6-astra"}),
            &authorization,
        )
        .await
        .unwrap();
    let parent = main["threadId"].as_str().unwrap();
    completed(&authorization, parent).await;
    controller
        .harness
        .start_test_turn(
            json!({"threadId":parent,"input":[{"type":"text","text":"PARENT_PLAN_MODE"}],
                "collaborationMode":{"mode":"plan","settings":{"model":"gpt-6-astra",
                    "reasoning_effort":"low","developer_instructions":null}}}),
            &authorization,
        )
        .await
        .unwrap();
    completed(&authorization, parent).await;
    let created = controller
        .call_authorized(
            "createSideThread",
            json!({"threadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    controller.call_authorized("send",json!({"threadId":id,"prompt":"SIDE_NATIVE_INPUT","clientUserMessageId":"native-side-send"}),&authorization).await.unwrap();
    let history = completed(&authorization, id).await;
    assert!(history.to_string().contains("SIDE_NATIVE_INPUT"));
    assert!(history.to_string().contains("SIDE_NATIVE_REPLY"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    let side_usage = controller
        .call_authorized("sessionMetrics", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(side_usage["metrics"]["source"], "codex-side");
    assert_eq!(side_usage["metrics"]["steps"], 1);
    assert_eq!(side_usage["metrics"]["turnTokens"], 20);
    assert_eq!(side_usage["metrics"]["totalTokens"], 20);
    assert!(requests.lock().await.iter().any(|request| {
        let input = request["input"].to_string();
        input.contains("SIDE_NATIVE_INPUT") && input.contains("PARENT_NATIVE_CONTEXT")
    }));
    fn effective_tools(request: &Value) -> String {
        if request["tools"].is_array() {
            return request["tools"].to_string();
        }
        request["input"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .find(|item| {
                item["type"] == "additional_tools"
                    && item["tools"].as_array().is_some_and(|tools| {
                        tools.iter().any(|tool| tool["name"] == "functions")
                    })
            })
            .unwrap()["tools"]
            .to_string()
    }
    fn latest_mode(request: &Value) -> String {
        request["input"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .filter(|item| item["role"] == "developer")
            .find_map(|item| {
                item["content"].as_array()?.iter().find_map(|content| {
                    content["text"]
                        .as_str()
                        .filter(|text| text.starts_with("<collaboration_mode>"))
                        .map(str::to_owned)
                })
            })
            .unwrap()
    }
    {
        let captured = requests.lock().await;
        let side_request = captured
            .iter()
            .find(|request| request["input"].to_string().contains("SIDE_NATIVE_INPUT"))
            .unwrap();
        assert!(latest_mode(side_request).contains("# Plan Mode"));
        let tools = effective_tools(side_request);
        for name in ["get_goal", "create_goal", "update_goal"] {
            assert!(!tools.contains(name), "临时侧边仍注册了 {name}");
            assert!(
                effective_tools(&captured[0]).contains(name),
                "父会话原生目标工具被侧边配置影响"
            );
        }
    }
    eprintln!("原生侧边验收：Plan 继承及目标工具隔离通过");
    controller
        .call_authorized("compact", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    controller
        .call_authorized("history", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    delay.store(5000, Ordering::SeqCst);
    controller.call_authorized("send",json!({"threadId":id,"prompt":"CLOSE_RUNNING_SIDE","clientUserMessageId":"native-side-stop"}),&authorization).await.unwrap();
    let closed = controller
        .call_authorized(
            "closeSideThread",
            json!({"threadId":id,"parentThreadId":parent}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(closed["closed"], true);
    assert_eq!(
        controller
            .call_authorized("thread", json!({"threadId":id}), &authorization)
            .await
            .unwrap_err()
            .downcast_ref::<ApiError>()
            .unwrap()
            .code,
        410
    );
    assert!(
        controller
            .call_authorized("thread", json!({"threadId":parent}), &authorization)
            .await
            .is_ok()
    );
    delay.store(0, Ordering::SeqCst);
    crate::storage::test_write(directory.path(), crate::storage::Domain::InstancePreferences,
        r#"{"instances":{"codex:local":{"persistentSideThreads":true}}}"#).unwrap();
    if controller.harness.require_persistent_sides().await.is_err() {
        let failure = controller.call_authorized("createSideThread",
            json!({"threadId":parent}), &authorization).await.unwrap_err();
        assert!(failure.to_string().contains("升级"), "{failure}");
        controller.harness.enabled.store(false, Ordering::Release);
        controller.harness.release().await;
        server.abort();
        let _ = server.await;
        eprintln!("原生侧边验收：旧引擎临时侧边通过，持久侧边在创建前提示升级");
        return;
    }
    let persistent = controller.call_authorized("createSideThread",
        json!({"threadId":parent}), &authorization).await.unwrap();
    let persistent_id = persistent["threadId"].as_str().unwrap();
    assert_eq!(persistent["thread"]["ephemeral"], false);
    controller.call_authorized("send", json!({"threadId":persistent_id,"prompt":"PERSISTENT_NATIVE_INPUT",
        "clientUserMessageId":"persistent-native-first"}), &authorization).await.unwrap();
    let persistent_history = completed(&authorization, persistent_id).await;
    assert!(persistent_history.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    assert!(!persistent_history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    let unsent = controller.call_authorized("createSideThread",
        json!({"threadId":parent}), &authorization).await.unwrap();
    let unsent_id = unsent["threadId"].as_str().unwrap();
    let closed = controller.call_authorized("closeSideThread",
        json!({"threadId":persistent_id,"parentThreadId":parent}), &authorization).await.unwrap();
    assert_eq!(closed["historyRetained"], true);
    controller.harness.enabled.store(false, Ordering::Release);
    controller.harness.release().await;
    eprintln!("原生侧边验收：重启独立服务，恢复已发送和未发送的持久侧边");
    let recovered = HarnessController::new(directory.path().to_owned()).unwrap();
    recovered.publish_access_policy(&RemoteAccessSettings { enabled:true, ..Default::default() });
    recovered.running.store(true, Ordering::SeqCst);
    recovered.auth.lock().await.devices.push(authorization.device.clone());
    let recovered_auth = recovered.authorization(authorization.device.clone(), Some("persistent-restart"));
    recovered.harness.install_test_process(
        crate::codex_service::RunningService::for_test(command.spawn().unwrap()).unwrap()).await;
    let related = recovered.call_authorized("relatedThreads", json!({"threadId":parent}), &recovered_auth).await.unwrap();
    assert!(related["sideThreads"].as_array().unwrap().iter().any(|row| row["id"] == persistent_id));
    assert!(related["sideThreads"].as_array().unwrap().iter().any(|row| row["id"] == unsent_id));
    let history = recovered.call_authorized("history", json!({"threadId":persistent_id}), &recovered_auth).await.unwrap();
    assert!(history.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    assert_eq!(recovered.call_authorized("history", json!({"threadId":unsent_id}), &recovered_auth).await.unwrap()["data"], json!([]));
    recovered.call_authorized("send", json!({"threadId":unsent_id,"prompt":"UNSENT_AFTER_RESTART",
        "clientUserMessageId":"unsent-after-restart"}), &recovered_auth).await.unwrap();
    completed(&recovered_auth, unsent_id).await;
    {
        let captured = requests.lock().await;
        for marker in ["PERSISTENT_NATIVE_INPUT", "UNSENT_AFTER_RESTART"] {
            let request = captured.iter().find(|request| request["input"].to_string().contains(marker)).unwrap();
            let input = request["input"].to_string();
            assert!(input.contains("PARENT_NATIVE_CONTEXT"), "持久侧边丢失父参考上下文");
            assert!(input.contains("Side conversation boundary."), "重启后丢失侧边任务边界");
            assert!(latest_mode(request).contains("# Plan Mode"));
            for name in ["get_goal","create_goal","update_goal"] {
                assert!(effective_tools(request).contains(name), "持久侧边未注册 {name}");
            }
        }
    }
    let metrics = recovered.call_authorized("sessionMetrics", json!({"threadId":persistent_id}), &recovered_auth).await.unwrap();
    assert_eq!(metrics["metrics"]["source"], "codex-side");
    assert_eq!(metrics["metrics"]["totalTokens"], 20, "持久侧边统计不能累加父会话用量");
    // 重启后只读不会加载线程；先明确执行一轮，确保下面验收的确是“加载后闲置退订”，而非原本就 notLoaded。
    recovered.call_authorized("send", json!({"threadId":persistent_id,"prompt":"PERSISTENT_BEFORE_IDLE",
        "clientUserMessageId":"persistent-before-idle"}), &recovered_auth).await.unwrap();
    completed(&recovered_auth, persistent_id).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let before_idle = recovered.call_authorized("thread", json!({"threadId":persistent_id}), &recovered_auth).await.unwrap();
    assert_eq!(before_idle["thread"]["status"]["type"], "idle");
    recovered.harness.age_side_for_test(persistent_id, 10801).await;
    recovered.harness.release_idle_sides_for_test().await;
    let unloaded = recovered.call_authorized("thread", json!({"threadId":persistent_id}), &recovered_auth).await.unwrap();
    assert_eq!(unloaded["thread"]["status"]["type"], "notLoaded");
    assert_ne!(unloaded["thread"]["sideThreadExpired"], true);
    recovered.call_authorized("send", json!({"threadId":persistent_id,"prompt":"PERSISTENT_AFTER_IDLE",
        "clientUserMessageId":"persistent-after-idle"}), &recovered_auth).await.unwrap();
    let resumed = completed(&recovered_auth, persistent_id).await;
    assert!(resumed.to_string().contains("PERSISTENT_AFTER_IDLE"));
    assert!(resumed.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    recovered.call_authorized("deleteThread", json!({"threadId":parent}), &recovered_auth).await.unwrap();
    recovered.harness.enabled.store(false, Ordering::Release);
    recovered.harness.release().await;
    server.abort();
    let _ = server.await;
    eprintln!("原生侧边验收：临时及持久侧边、重启恢复和删除均已通过");
}

async fn native_pin_fixture(options: Value) -> (tempfile::TempDir, HarnessAuthorization) {
    let (directory, authorization) =
        harness_fixture_with_store(Some(json!({"threadPins":["custom"]}))).await;
    // 先保留旧服务自己的置顶，再提供与它不同的原生分区，验证升级不能复活旧记录。
    let rows: Vec<_> = ["old-a", "old-b", "custom"]
        .into_iter()
        .map(|id| {
            json!({
                "id":id,"cwd":directory.path(),"name":id,"ephemeral":false,
                "threadSource":"user","source":"appServer","projectId":"project-a",
                "status":{"type":"idle"},"turns":[],"createdAt":1,"updatedAt":1
            })
        })
        .collect();
    let mut config = json!({"rows":rows,"ids":["old-b","old-a"],"pageSize":1,
        "recentIds":["custom"],"sections":{"custom":"custom-section"}});
    config
        .as_object_mut()
        .unwrap()
        .extend(options.as_object().unwrap().clone());
    std::fs::write(
        directory.path().join("native-pins.json"),
        serde_json::to_vec(&config).unwrap(),
    )
    .unwrap();
    (directory, authorization)
}

#[tokio::test]
async fn sidebar_requires_explicit_claude_opt_in_before_wsl_detection() {
    let (directory, authorization) = native_pin_fixture(json!({})).await;
    // 故意放入无效配置；未启用时不得尝试检测，显式启用仅报告配置错误，不连接真实 WSL。
    std::fs::write(directory.path().join("remote-claude-wsl.json"), b"{invalid").unwrap();
    for payload in [
        json!({}),
        json!({"includeClaude":false}),
        json!({"includeClaude":"true"}),
    ] {
        let sidebar = authorization
            .controller
            .call_authorized("sidebar", payload, &authorization)
            .await
            .unwrap();
        assert!(sidebar["claudeDiscoveryError"].is_null(), "{sidebar}");
        assert_eq!(sidebar["recent"].as_array().unwrap().len(), 3);
    }
    let sidebar = authorization
        .controller
        .call_authorized("sidebar", json!({"includeClaude":true}), &authorization)
        .await
        .unwrap();
    assert!(sidebar["claudeDiscoveryError"].is_string());
    authorization.controller.harness.release().await;
}

#[tokio::test]
async fn session_instances_route_rejects_cross_instance_writes_and_filters_disabled_rows() {
    let (_directory, authorization) = native_pin_fixture(json!({})).await;
    let controller = &authorization.controller;
    validate_goal_composer_payload(
        "create",
        &json!({"projectId":"project-a","prompt":"goal",
        "goalMode":true,"backend":"codex","instanceId":"codex:local"}),
    )
    .unwrap();
    for payload in [
        json!({"threadId":"old-a","instanceId":"codex:wsl:other","prompt":"must not dispatch"}),
        json!({"threadId":"old-a","instanceId":"claude:local","prompt":"must not dispatch"}),
        json!({"instanceId":"codex:wsl:other","prompt":"must not dispatch"}),
        json!({"instanceId":"future:local","prompt":"must not dispatch"}),
    ] {
        assert!(
            controller
                .call_authorized("send", payload, &authorization)
                .await
                .is_err()
        );
    }
    let none = controller
        .call_authorized("sidebar", json!({"enabledInstanceIds":[]}), &authorization)
        .await
        .unwrap();
    assert!(none["recent"].as_array().unwrap().is_empty());
    assert!(none["pinnedThreads"].as_array().unwrap().is_empty());
    assert!(none["claudeDiscoveryError"].is_null());
    let local = controller
        .call_authorized(
            "sidebar",
            json!({"enabledInstanceIds":["codex:local","claude:local"]}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(local["recent"].as_array().unwrap().len(), 3);
    assert!(local["claudeDiscoveryError"].is_null());
    assert!(
        local["recent"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["instanceId"] == "codex:local")
    );
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_native_pins_restore_all_pages_and_share_desktop_mutations() {
    let (directory, authorization) = native_pin_fixture(json!({})).await;
    let controller = &authorization.controller;
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    let ids = |sidebar: &Value| {
        sidebar["pinnedThreads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|thread| thread["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&sidebar),
        ["old-b", "old-a"],
        "保留原生顺序并补齐最近目录之外的全部置顶页"
    );
    assert_eq!(sidebar["recent"].as_array().unwrap().len(), 3);
    assert_eq!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "custom")
            .unwrap()["pinned"],
        false
    );
    let initial_moves = || {
        std::fs::read_to_string(directory.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .filter(|line| {
                serde_json::from_str::<Value>(line).unwrap()["method"] == "thread/section/move"
            })
            .count()
    };
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-a","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"custom","pinned":false}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(
        initial_moves(),
        0,
        "重复置顶不重排；取消未置顶项不清除自定义分区"
    );
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":false}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(ids(&sidebar), ["old-a"], "取消后不能返回写入前的置顶缓存");
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(ids(&sidebar), ["old-a", "old-b"]);
    let canonical: Value =
        read_json_or_default(&directory.path().join("native-pins.json")).unwrap();
    assert_eq!(canonical["ids"], json!(["old-a", "old-b"]));
    assert_eq!(canonical["sections"]["custom"], "custom-section");
    assert_eq!(initial_moves(), 2);
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert!(!requests.contains("\"thread/resume\"") && !requests.contains("\"turn/start\""));
    controller.harness.release().await;
}

#[tokio::test]
async fn harness_native_pins_never_hide_lookup_errors_or_invalid_pages() {
    for options in [
        json!({"sectionError":-32000}),
        json!({"sectionError":-32602}),
        json!({"missingSection":true}),
        json!({"cursorLoop":true}),
        json!({"wrongSection":true}),
        json!({"ids":["old-a","old-a"]}),
    ] {
        let (_directory, authorization) = native_pin_fixture(options.clone()).await;
        assert!(
            authorization
                .controller
                .call_authorized("sidebar", json!({}), &authorization)
                .await
                .is_err(),
            "原生异常不能退回私有置顶或伪造空列表：{options}"
        );
        authorization.controller.harness.release().await;
    }
}

#[tokio::test]
async fn harness_native_pin_confirmation_failure_preserves_unknown_outcome() {
    let (directory, authorization) = native_pin_fixture(json!({"confirmFailure":true})).await;
    let error = authorization
        .controller
        .call_authorized(
            "pinThread",
            json!({"threadId":"old-b","pinned":false}),
            &authorization,
        )
        .await
        .unwrap_err();
    assert!(error.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    let canonical: Value =
        read_json_or_default(&directory.path().join("native-pins.json")).unwrap();
    assert_eq!(
        canonical["ids"],
        json!(["old-a"]),
        "失败发生在写入后的确认，不能重放操作"
    );
    authorization.controller.harness.release().await;
}

#[tokio::test]
async fn harness_goals_controls_and_workspace_preview_work() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait goal",
        "goalMode":true,"model":"gpt-6.1-sol","reasoningEffort":"high"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    assert_eq!(created["goalSubmission"]["goalSet"], "succeeded");
    for (operation, before, after) in [
        ("pause", "active", "paused"),
        ("resume", "paused", "active"),
    ] {
        let response=controller.call_authorized("updateGoal",json!({"threadId":id,"objective":"wait goal",
            "expectedCreatedAt":1,"expectedObjective":"wait goal","expectedStatus":before,"operation":operation}),&authorization).await.unwrap();
        assert_eq!(response["goal"]["status"], after);
    }
    assert_eq!(
        controller
            .call_authorized("stop", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["ok"],
        true
    );
    assert_eq!(
        controller
            .call_authorized("compact", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["ok"],
        true
    );
    controller
        .call_authorized(
            "rename",
            json!({"threadId":id,"title":"服务模式重命名"}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinThread",
            json!({"threadId":id,"pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    controller
        .call_authorized(
            "pinProject",
            json!({"projectId":"project-a","pinned":true}),
            &authorization,
        )
        .await
        .unwrap();
    let sidebar = controller
        .call_authorized("sidebar", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(sidebar["pinnedThreads"][0]["title"], "服务模式重命名");
    assert_eq!(sidebar["projects"][0]["pinned"], true);
    let models = controller
        .call_authorized("models", json!({}), &authorization)
        .await
        .unwrap();
    assert_eq!(models["defaultModel"], "gpt-6.1-sol");
    assert_eq!(
        controller
            .call_authorized("skills", json!({"threadId":id}), &authorization)
            .await
            .unwrap()["data"],
        json!([])
    );
    std::fs::write(directory.path().join("preview.txt"), "远程预览正文").unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=isolated-service-dispatch-token"),
    );
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let response = workspace::file(
        State(state),
        headers,
        Json(json!({"threadId":id,"path":"preview.txt"})),
    )
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    assert!(String::from_utf8_lossy(&body).contains("远程预览正文"));
    let deleted=controller.call_authorized("updateGoal",json!({"threadId":id,"objective":"wait goal",
        "expectedCreatedAt":1,"expectedObjective":"wait goal","expectedStatus":"active","operation":"delete"}),&authorization).await.unwrap();
    assert!(deleted["goal"].is_null());
}

#[tokio::test]
async fn harness_idle_send_bypasses_old_queue_and_deduplicates_success() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"wait"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let old = controller
        .call_authorized(
            "send",
            json!({"threadId":id,"prompt":"old waiting","clientUserMessageId":"old-waiting"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(old["deliveryState"], "queued", "明确执行中才入队");
    controller
        .call_authorized("stop", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    let input = json!({"threadId":id,"prompt":"direct now","clientUserMessageId":"new-direct"});
    let sent = controller
        .call_authorized("send", input.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(
        sent["deliveryState"], "accepted",
        "旧队列不能让空闲普通消息继续入队"
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert_eq!(queue["queuedMessages"].as_array().unwrap().len(), 1);
    assert_eq!(
        queue["queuedMessages"][0]["clientUserMessageId"],
        "old-waiting"
    );
    assert_eq!(
        controller
            .call_authorized("send", input, &authorization)
            .await
            .unwrap(),
        sent
    );
    let frames = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        frames
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "new-direct")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_idle_direct_unknown_is_hidden_and_recovers_without_replay() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let input = json!({"threadId":id,"prompt":"uncertain direct","clientUserMessageId":"direct-unknown"});
    assert!(
        controller
            .call_authorized("send", input.clone(), &authorization)
            .await
            .is_err()
    );
    let queue = controller
        .call_authorized("queue", json!({"threadId":id}), &authorization)
        .await
        .unwrap();
    assert!(
        queue["queuedMessages"].as_array().unwrap().is_empty(),
        "直接发送的未知意图不能展示为等待队列"
    );
    let state = controller
        .call_authorized("sendState", input.clone(), &authorization)
        .await
        .unwrap();
    assert_eq!(
        state["deliveryState"], "accepted",
        "只能通过相同原生消息身份核对成功"
    );
    assert_eq!(
        controller
            .call_authorized("send", input, &authorization)
            .await
            .unwrap()["deliveryState"],
        "accepted"
    );
    let frames = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    assert_eq!(
        frames
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|request| request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "direct-unknown")
            .count(),
        1
    );
}

#[tokio::test]
async fn harness_uncertain_send_recovers_from_history_without_duplicate_turn() {
    let (directory, authorization) = harness_fixture().await;
    let controller = &authorization.controller;
    // 本用例验证排队消息派发后结果未知、再从历史恢复的路径：发送时首轮必须仍在执行才会入队。
    // 模拟引擎默认 20 毫秒结束一轮，机器繁忙时“创建返回到再次发送”可能超过 20 毫秒，消息改走直接发送并报错
    // （2026-11-29 全量测试中出现；6 份并行时改动前的版本也失败 5 次）。`linger` 让首轮保持 500 毫秒。
    let created = controller
        .call_authorized(
            "create",
            json!({"projectId":"project-a","prompt":"initial linger"}),
            &authorization,
        )
        .await
        .unwrap();
    let id = created["threadId"].as_str().unwrap();
    let payload =
        json!({"threadId":id,"prompt":"uncertain","clientUserMessageId":"uncertain-a"});
    controller
        .call_authorized("send", payload.clone(), &authorization)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let state = controller
                .call_authorized(
                    "sendState",
                    json!({"threadId":id,"clientUserMessageId":"uncertain-a"}),
                    &authorization,
                )
                .await
                .unwrap();
            if state["deliveryState"] == "accepted" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let repeated = controller
        .call_authorized("send", payload, &authorization)
        .await
        .unwrap();
    assert_eq!(repeated["deliveryState"], "accepted");
    let requests = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
    let count = requests
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|request| {
            request["method"] == "turn/start"
                && request["params"]["clientUserMessageId"] == "uncertain-a"
        })
        .count();
    assert_eq!(count, 1);
}

#[tokio::test]
async fn service_dispatch_rechecks_revocation_and_expiry_after_preflight() {
    for expired in [false, true] {
        let (_directory, authorization) = service_dispatch_fixture().await;
        authorization.check().await.unwrap();
        {
            let mut auth = authorization.controller.auth.lock().await;
            if expired {
                auth.devices[0].expires_at_ms = 0;
            } else {
                auth.devices.clear();
            }
        }
        // 原生/owner 预检期间授权变化，不能复用入口处已经通过的检查。
        let result = ServiceDispatchGuard::prepare_dispatch(&authorization).await;
        let Err(error) = result else {
            panic!("预检之后失效的授权不得取得 service 派发许可");
        };
        assert_eq!(error.downcast_ref::<ApiError>().unwrap().code, 401);
    }
}

#[tokio::test]
async fn service_dispatch_rechecks_policy_at_the_queue_commit_boundary() {
    for change in ["readonly", "stop", "closing", "expired"] {
        let (_directory, authorization) = service_dispatch_fixture().await;
        let mut permit = authorization.prepare_dispatch().await.unwrap();
        match change {
            "readonly" => {
                authorization
                    .controller
                    .publish_access_policy(&RemoteAccessSettings {
                        enabled: true,
                        read_only: true,
                        ..RemoteAccessSettings::default()
                    });
            }
            "stop" => authorization
                .controller
                .running
                .store(false, Ordering::SeqCst),
            "closing" => authorization
                .controller
                .closing
                .store(true, Ordering::Release),
            "expired" => permit.expires_at_ms = 0,
            _ => unreachable!(),
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let error = ServiceDispatchPermit::commit(
            Box::new(permit),
            Box::new(move || {
                sender.try_send("original-request")?;
                Ok(())
            }),
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<ApiError>().unwrap().code,
            match change {
                "readonly" => 403,
                "stop" | "closing" => 503,
                _ => 401,
            }
        );
        assert!(receiver.try_recv().is_err(), "{change} 之后不得入队");
        assert!(authorization.controller.auth.try_lock().is_ok());
    }
}

#[tokio::test]
async fn service_dispatch_holds_authorization_only_through_synchronous_enqueue() {
    let (_directory, authorization) = service_dispatch_fixture().await;
    let permit = ServiceDispatchGuard::prepare_dispatch(&authorization)
        .await
        .unwrap();
    let controller = authorization.controller.clone();
    let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
    permit
        .commit(Box::new(move || {
            // 撤权及只读切换不能插入最终检查与请求入队之间。
            assert!(controller.auth.try_lock().is_err());
            assert!(controller.access_policy.try_write().is_err());
            sender.try_send("original-request")?;
            Ok(())
        }))
        .unwrap();
    assert_eq!(receiver.try_recv().unwrap(), "original-request");
    assert!(receiver.try_recv().is_err());
    // 实际网络写入/回执等待发生时，授权锁已释放。
    assert!(authorization.controller.auth.try_lock().is_ok());
    assert!(authorization.controller.access_policy.try_write().is_ok());
}

#[tokio::test]
async fn prompt_optimization_uses_selected_instance_requires_model_and_is_device_scoped() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let captured = Arc::new(Mutex::new(Vec::<Value>::new()));
    {
        let captured = captured.clone();
        controller.prompt_optimization.set_test_runner(Arc::new(move |req| {
            let captured = captured.clone();
            Box::pin(async move {
                captured.lock().await.push(json!({
                    "instanceId": req.instance_id,
                    "model": req.model,
                    "reasoningEffort": req.reasoning_effort,
                    "instructions": req.instructions,
                    "userInput": req.user_input,
                }));
                if req.user_input.contains("cancel-after-start") {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                }
                Ok(prompt_optimization::OptimizeOutcome {
                    text: "优化结果".into(),
                    total_tokens: Some(23),
                    isolation_mode: Some("codex_isolated_home"),
                })
            })
        }));
    }
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        for (id, token) in [
            ("optimizer-a", "optimizer-cookie-a"),
            ("optimizer-b", "optimizer-cookie-b"),
        ] {
            auth.devices.push(Device {
                id: id.into(),
                name: id.into(),
                token_hash: hash(token),
                client_id_hash: String::new(),
                key_id: key_id.clone(),
                created_at_ms: now_ms(),
                last_seen_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                public_origin: None,
            });
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port,
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |path: &str, request_id: &str, payload: Value, cookie: &str| {
        client
            .post(format!("{base}{path}"))
            .header("Origin", &base)
            .header("Cookie", cookie)
            .header("Idempotency-Key", request_id)
            .json(&payload)
    };
    let cookie = "elves_device=optimizer-cookie-a";
    let other_cookie = "elves_device=optimizer-cookie-b";
    let start = "/api/action/optimizePrompt";
    let cancel = "/api/action/cancelPromptOptimize";
    let status = "/api/read/promptOptimization";
    let payload = json!({
        "input": "待优化文本",
        "recentContext": {"user": "背景输入", "assistant": "背景回复"}
    });

    // 首次未手动选择模型时必须返回 model_required，通知前端直接弹出设置框，不发起推理
    let missing_model = post(start, "need-model", payload.clone(), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(missing_model["state"], "failed");
    assert_eq!(
        missing_model["result"]["errorCode"],
        prompt_optimization::ERROR_CODE_MODEL_REQUIRED
    );
    assert_eq!(captured.lock().await.len(), 0);

    // 拒绝旧版前端透传 model 或任意系统提示词字段
    assert_eq!(
        post(start, "legacy-model-field", json!({"input": "x", "model": "gpt-6"}), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        post(start, "invalid", json!({"input": "x", "systemPrompt": "not allowed"}), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    // 保存选定的 Codex 实例与模型（经统一 /api/settings/shared 写入 promptOptimization）
    let shared_before = client
        .get(format!("{base}/api/settings/shared"))
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        shared_before["snapshot"]["settings"]["promptOptimization"]["instanceId"],
        "codex:local"
    );
    let save_resp = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": shared_before["snapshot"]["revision"],
            "base": shared_before["snapshot"]["settings"],
            "patch": {
                "promptOptimization": {
                    "instanceId": "codex:local",
                    "model": "gpt-optimizer-fixture",
                    "reasoningEffort": "high",
                    "includeRecentContext": true
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_resp.status(), 200);
    // 回归验证：大提示词模板（~141 KiB）二次修改时 POST /api/settings/shared 同时携带 base + patch（> 280 KiB），
    // 不得被 Axum 默认 256 KiB DefaultBodyLimit 413 拒收。
    let large_a = "优".repeat(16_000);
    let large_b = "化".repeat(16_000);
    let snap1 = save_resp.json::<Value>().await.unwrap()["snapshot"].clone();
    let save_large_1 = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap1["revision"],
            "base": snap1["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": {
                        "concise": large_a,
                        "structured": large_a,
                        "coding": large_a
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(save_large_1.status(), 200);
    let snap2 = save_large_1.json::<Value>().await.unwrap()["snapshot"].clone();
    let save_large_2 = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap2["revision"],
            "base": snap2["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": {
                        "concise": large_b,
                        "structured": large_b,
                        "coding": large_b
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        save_large_2.status(),
        200,
        "大提示词二次修改（base+patch > 256 KiB）不得触发 HTTP 413"
    );
    // 恢复默认模板供后续优化推理断言使用
    let snap3 = save_large_2.json::<Value>().await.unwrap()["snapshot"].clone();
    let restore_resp = client
        .post(format!("{base}/api/settings/shared"))
        .header("Origin", &base)
        .header("Cookie", cookie)
        .json(&json!({
            "operation": "save",
            "expectedRevision": snap3["revision"],
            "base": snap3["settings"],
            "patch": {
                "promptOptimization": {
                    "prompts": shared_before["snapshot"]["settings"]["promptOptimization"]["prompts"]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(restore_resp.status(), 200);
    let _ = &directory;

    assert_eq!(
        post(start, "request-1", payload.clone(), "")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..RemoteAccessSettings::default()
    });
    assert_eq!(
        post(start, "readonly", payload.clone(), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });

    let accepted = post(start, "request-1", payload.clone(), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(accepted["state"], "completed");
    let completed = tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let result = post(status, "read", json!({"requestId": "request-1"}), cookie)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if result["state"] != "pending" {
                break result;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(completed["state"], "completed", "{completed}");
    assert_eq!(completed["text"], "优化结果");
    assert_eq!(completed["totalTokens"], 23);
    assert_eq!(
        post(start, "request-1", payload, cookie)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        accepted
    );
    assert_eq!(captured.lock().await.len(), 1);
    let sent = captured.lock().await[0].clone();
    assert_eq!(sent["instanceId"], "codex:local");
    assert_eq!(sent["model"], "gpt-optimizer-fixture");
    assert_eq!(sent["reasoningEffort"], "high");
    assert!(
        sent["instructions"]
            .as_str()
            .unwrap()
            .starts_with(
                shared_before["snapshot"]["settings"]["promptOptimization"]["prompts"]
                    ["concise"]
                    .as_str()
                    .unwrap()
            )
    );
    assert!(sent["userInput"].as_str().unwrap().contains("背景输入"));
    assert_eq!(
        post(status, "read", json!({"requestId": "request-1"}), other_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    post(cancel, "cancel-first", json!({"requestId": "cancel-before-start"}), cookie)
        .send()
        .await
        .unwrap();
    let cancelled = post(start, "cancel-before-start", json!({"input": "不得发送"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cancelled["result"]["state"], "cancelled");
    assert_eq!(captured.lock().await.len(), 1);

    post(start, "slow", json!({"input": "cancel-after-start"}), cookie)
        .send()
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while captured.lock().await.len() < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    post(cancel, "cancel-slow", json!({"requestId": "slow"}), other_cookie)
        .send()
        .await
        .unwrap();
    let still_running = post(status, "read", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(still_running["state"], "pending");
    let cancelled = post(cancel, "cancel-slow", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cancelled["result"]["state"], "cancelled");
    tokio::time::sleep(Duration::from_millis(500)).await;
    let cancelled = post(status, "read", json!({"requestId": "slow"}), cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(cancelled["state"], "cancelled");
    controller.auth.lock().await.devices.clear();
    assert_eq!(
        post(status, "read", json!({"requestId": "request-1"}), cookie)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    server.abort();
}

#[test]
fn related_threads_payload_rejects_extra_fields_and_parent_self_close() {
    for action in ["relatedThreads", "createSideThread"] {
        assert!(
            validate_related_threads_payload(action, &json!({"threadId":"parent-1"})).is_ok()
        );
        for payload in [
            Value::Null,
            json!([]),
            json!({}),
            json!({"threadId":null}),
            json!({"threadId":"../private"}),
            json!({"threadId":"parent-1","cwd":"C:\\private"}),
            json!({"threadId":"parent-1","parentThreadId":"other"}),
            json!({"threadId":"parent-1","prompt":"不要注入额外消息"}),
        ] {
            assert_eq!(
                validate_related_threads_payload(action, &payload)
                    .unwrap_err()
                    .code,
                400
            );
        }
    }
    for effort in [json!("xhigh"), Value::Null] {
        assert!(validate_related_threads_payload(
            "createSideThread",
            &json!({"threadId":"parent-1","model":"selected-model","reasoningEffort":effort})
        ).is_ok());
    }
    for payload in [
        json!({"threadId":"parent-1","model":""}),
        json!({"threadId":"parent-1","model":"bad\nmodel"}),
        json!({"threadId":"parent-1","model":42}),
        json!({"threadId":"parent-1","reasoningEffort":"unbounded"}),
        json!({"threadId":"parent-1","permissionMode":"full-access"}),
        json!({"threadId":"parent-1","permissionConfig":{"approvalPolicy":"never"}}),
        json!({"threadId":"parent-1","permissions":":danger-full-access"}),
    ] {
        assert_eq!(
            validate_related_threads_payload("createSideThread", &payload)
                .unwrap_err()
                .code,
            400
        );
    }
    assert!(
        validate_related_threads_payload(
            "relatedThreads",
            &json!({"threadId":"parent-1","model":"selected-model"})
        )
        .is_err()
    );
    assert!(
        validate_related_threads_payload(
            "closeSideThread",
            &json!({"threadId":"side-1","parentThreadId":"parent-1"})
        )
        .is_ok()
    );
    for payload in [
        json!({"threadId":"side-1"}),
        json!({"threadId":"side-1","parentThreadId":null}),
        json!({"threadId":"parent-1","parentThreadId":"parent-1"}),
        json!({"threadId":"side-1","parentThreadId":"parent-1","delete":true}),
    ] {
        assert_eq!(
            validate_related_threads_payload("closeSideThread", &payload)
                .unwrap_err()
                .code,
            400
        );
    }
}

#[tokio::test]
async fn related_threads_routes_preserve_auth_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("related-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "related-test-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"threadId":"side-1","parentThreadId":"parent-1"})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "related-device".into(),
            name: "关联会话隔离验证".into(),
            token_hash: hash("related-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=related-cookie"),
    );
    let invoke = |name: &str, state, headers, payload| {
        action(State(state), Path(name.to_string()), headers, Json(payload))
    };
    for (index, (name, payload)) in [
        ("createSideThread", json!({"threadId":"parent-1"})),
        (
            "closeSideThread",
            json!({"threadId":"side-1","parentThreadId":"parent-1"}),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("related-{index}");
        headers.insert("idempotency-key", HeaderValue::from_str(&id).unwrap());
        assert_eq!(
            invoke(name, state.clone(), HeaderMap::new(), payload.clone())
                .await
                .unwrap_err()
                .code,
            401
        );
        let mut read_only = state.clone();
        read_only.settings.read_only = true;
        assert_eq!(
            invoke(name, read_only, headers.clone(), payload.clone())
                .await
                .unwrap_err()
                .code,
            403
        );
        let mut no_id = headers.clone();
        no_id.remove("idempotency-key");
        assert_eq!(
            invoke(name, state.clone(), no_id, payload.clone())
                .await
                .unwrap_err()
                .code,
            400
        );
        assert_eq!(native.calls.lock().await.len(), index);
        let first = invoke(name, state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0;
        assert_eq!(first["state"], "completed");
        assert_eq!(
            invoke(name, state.clone(), headers.clone(), payload)
                .await
                .unwrap()
                .0,
            first
        );
        assert_eq!(native.calls.lock().await.len(), index + 1);
    }
    let list_payload = json!({"threadId":"parent-1"});
    assert_eq!(
        read(
            State(state.clone()),
            Path("relatedThreads".into()),
            HeaderMap::new(),
            Json(list_payload.clone())
        )
        .await
        .unwrap_err()
        .code,
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    *native.result.lock().await = json!({"ok":true,"threadId":"parent-1","subagents":[],
        "completedSubagentCount":0,"sideThreads":[]});
    assert_eq!(
        read(
            State(read_only),
            Path("relatedThreads".into()),
            headers.clone(),
            Json(list_payload)
        )
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    assert_eq!(native.calls.lock().await.len(), 3);
    controller.auth.lock().await.devices.clear();
    assert_eq!(
        invoke(
            "createSideThread",
            state,
            headers,
            json!({"threadId":"parent-1"})
        )
        .await
        .unwrap_err()
        .code,
        401
    );
    assert_eq!(native.calls.lock().await.len(), 3);
}

#[test]
fn workspace_identity_requires_one_native_owner_and_never_accepts_a_cwd() {
    assert_eq!(
        workspace_identity(&json!({"threadId":"thread-1","path":"a.txt","section":"staged"}))
            .unwrap(),
        json!({"threadId":"thread-1"})
    );
    assert_eq!(
        workspace_identity(&json!({"projectId":"project-1"})).unwrap(),
        json!({"projectId":"project-1"})
    );
    assert_eq!(
        workspace_identity(&json!({"threadId":"thread-1","ifRevision":"a".repeat(64)}))
            .unwrap(),
        json!({"threadId":"thread-1"})
    );
    for payload in [
        json!({}),
        json!({"threadId":"thread-1","projectId":"project-1"}),
        json!({"threadId":"thread-1","cwd":"C:\\private"}),
        json!({"threadId":"thread-1","root":"C:\\private"}),
        json!({"threadId":"../../private"}),
        json!({"projectId":null}),
        json!({"projectId":""}),
        json!({"threadId":"thread-1","ifRevision":null}),
        json!({"threadId":"thread-1","ifRevision":"a".repeat(63)}),
        json!({"threadId":"thread-1","ifRevision":"A".repeat(64)}),
        json!([]),
    ] {
        assert_eq!(workspace_identity(&payload).unwrap_err().code, 400);
    }
}

fn context_usage_fixture() -> (tempfile::TempDir, PathBuf) {
    let directory = tempfile::Builder::new()
        .prefix("remote-context-")
        .tempdir_in(FsPath::new(env!("CARGO_MANIFEST_DIR")).join("../../temp"))
        .unwrap();
    let path = directory.path().join("thread.jsonl");
    let db = rusqlite::Connection::open(directory.path().join("state_5.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)")
        .unwrap();
    db.execute(
        "INSERT INTO threads VALUES (?1, ?2)",
        ["thread-1", "thread.jsonl"],
    )
    .unwrap();
    std::fs::write(&path, context_usage_event(175_828, 570_000)).unwrap();
    (directory, path)
}

fn context_usage_event(used: u64, capacity: u64) -> String {
    format!(
        "{}\n",
        json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "last_token_usage":{"total_tokens":used},
            "total_token_usage":{"total_tokens":6_803_996},
            "model_context_window":capacity
        }}})
    )
}

#[test]
fn context_usage_reads_last_request_by_exact_id_and_preserves_native_values() {
    let (directory, _) = context_usage_fixture();
    let missing =
        json!({"ok":true,"thread":{"id":"thread-1","status":"idle","tokenUsage":null}});
    let result = context_usage::fill_missing(directory.path(), "thread-1", missing.clone());
    assert_eq!(
        result["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
    assert_eq!(
        result["thread"]["tokenUsage"]["modelContextWindow"],
        570_000
    );
    assert_eq!(result["thread"]["status"], "idle");
    assert!(result["thread"].get("rollout_path").is_none());
    let mut native = missing.clone();
    native["thread"]["tokenUsage"] = json!({"last":{"totalTokens":0},"modelContextWindow":123});
    assert_eq!(
        context_usage::fill_missing(directory.path(), "thread-1", native.clone()),
        native
    );
    assert_eq!(
        context_usage::fill_missing(directory.path(), "other-thread", missing.clone()),
        missing
    );
    let failure = json!({"ok":false,"thread":{"id":"thread-1"}});
    assert_eq!(
        context_usage::fill_missing(directory.path(), "thread-1", failure.clone()),
        failure
    );
}

#[test]
fn context_usage_cache_refreshes_after_append_and_truncate() {
    let (directory, path) = context_usage_fixture();
    let snapshot = || {
        context_usage::fill_missing(
            directory.path(),
            "thread-1",
            json!({"ok":true,"thread":{"id":"thread-1"}}),
        )["thread"]["tokenUsage"]
            .clone()
    };
    assert_eq!(snapshot()["last"]["totalTokens"], 175_828);
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    file.write_all(context_usage_event(42, 1000).as_bytes())
        .unwrap();
    file.write_all(
        b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":null}}\n",
    )
    .unwrap();
    file.write_all(b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":")
        .unwrap();
    file.flush().unwrap();
    assert_eq!(snapshot()["last"]["totalTokens"], 42);
    drop(file);
    std::fs::write(path, context_usage_event(0, 2000)).unwrap();
    assert_eq!(
        snapshot(),
        json!({"last":{"totalTokens":0},"modelContextWindow":2000})
    );
}

#[test]
fn context_usage_skips_fake_events_and_missing_measurements() {
    let (directory, path) = context_usage_fixture();
    let snapshot = || {
        context_usage::fill_missing(
            directory.path(),
            "thread-1",
            json!({"ok":true,"thread":{"id":"thread-1","tokenUsage":null}}),
        )
    };
    std::fs::write(
        &path,
        format!(
            "{}\n{}\n{}\n",
            json!({"type":"response_item","payload":{"type":"token_count","info":{
            "last_token_usage":{"total_tokens":50},"model_context_window":100}}}),
            json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":50},"model_context_window":100}}}),
            context_usage_event(100, 0)
        ),
    )
    .unwrap();
    assert!(snapshot()["thread"]["tokenUsage"].is_null());
    std::fs::remove_file(path).unwrap();
    assert!(snapshot()["thread"]["tokenUsage"].is_null());
    let empty = directory.path().join("missing-home");
    context_usage::fill_missing(
        &empty,
        "thread-1",
        json!({"ok":true,"thread":{"id":"thread-1"}}),
    );
    assert!(!empty.exists());
}

#[test]
fn context_usage_tail_expands_past_large_trailing_records() {
    let (directory, path) = context_usage_fixture();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    writeln!(
        file,
        "{}",
        json!({"type":"response_item","payload":{"text":"x".repeat(300_000)}})
    )
    .unwrap();
    file.flush().unwrap();
    let result = context_usage::fill_missing(
        directory.path(),
        "thread-1",
        json!({"ok":true,"thread":{"id":"thread-1"}}),
    );
    assert_eq!(
        result["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
}

#[tokio::test]
async fn context_usage_route_keeps_authorization_and_works_in_read_only_mode() {
    let (directory, _) = context_usage_fixture();
    configure_access_key(directory.path(), "context-test-key").unwrap();
    SettingsStore::new(directory.path().join("settings.json"))
        .save(&crate::settings::BackendSettings {
            codex_home_path: directory.path().to_string_lossy().into_owned(),
            ..Default::default()
        })
        .unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"thread":{"id":"thread-1","tokenUsage":null}})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), directory.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..Default::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "context-device".into(),
            name: "上下文验证".into(),
            token_hash: hash("context-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: Default::default(),
    };
    let invoke = |headers| {
        read(
            State(state.clone()),
            Path("thread".into()),
            headers,
            Json(json!({"threadId":"thread-1"})),
        )
    };
    assert_eq!(invoke(HeaderMap::new()).await.unwrap_err().code, 401);
    assert!(native.calls.lock().await.is_empty());
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        "elves_device=context-cookie".parse().unwrap(),
    );
    let response = invoke(headers.clone()).await.unwrap();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        value["thread"]["tokenUsage"]["last"]["totalTokens"],
        175_828
    );
    controller.auth.lock().await.devices.clear();
    assert_eq!(invoke(headers).await.unwrap_err().code, 401);
    assert_eq!(native.calls.lock().await.len(), 1);
}

#[test]
fn delete_thread_payload_requires_a_single_real_thread_uuid() {
    for backend in ["claude", "antigravity"] {
        assert!(validate_delete_thread_payload(&json!({
            "threadId":format!("{backend}-01234567-89ab-4cde-8123-456789abcdef"),
            "permanent":true
        })).is_ok());
    }
    assert!(
        validate_delete_thread_payload(
            &json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef"})
        )
        .is_ok()
    );
    for payload in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"threadId":42}),
        json!({"threadId":"client-new-thread-1"}),
        json!({"threadId":"local:01234567-89ab-4cde-8123-456789abcdef"}),
        json!({"threadId":"cloud:01234567-89ab-4cde-8123-456789abcdef"}),
        json!({"threadId":"0123456789ab4cde8123456789abcdef"}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","hostId":"local"}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","force":true}),
        json!({"threadId":"01234567-89ab-4cde-8123-456789abcdef","permanent":true}),
        json!({"threadId":"claude-01234567-89ab-4cde-8123-456789abcdef","permanent":false}),
    ] {
        assert_eq!(
            validate_delete_thread_payload(&payload).unwrap_err().code,
            400
        );
    }
}

struct RecordingActionBridge {
    calls: Mutex<Vec<(String, Value)>>,
    result: Mutex<Value>,
}

#[async_trait::async_trait]
impl TestRemoteBackend for RecordingActionBridge {
    async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
        self.calls.lock().await.push((action.to_string(), payload));
        Ok(self.result.lock().await.clone())
    }
}

#[test]
fn remote_fast_payload_requires_model_identity_and_explicit_boolean() {
    for payload in [
        json!({"model":"gpt-fixture"}),
        json!({"model":"gpt-fixture","threadId":"thread-1"}),
        json!({"model":"x".repeat(256),"threadId":"x".repeat(120)}),
    ] {
        assert!(validate_fast_payload("fast", &payload).is_ok());
    }
    for payload in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"model":null}),
        json!({"model":true}),
        json!({"model":""}),
        json!({"model":" "}),
        json!({"model":"x".repeat(257)}),
        json!({"model":"gpt-fixture","threadId":null}),
        json!({"model":"gpt-fixture","threadId":false}),
        json!({"model":"gpt-fixture","threadId":""}),
        json!({"model":"gpt-fixture","threadId":"../other"}),
        json!({"model":"gpt-fixture","threadId":"local:thread-1"}),
        json!({"model":"gpt-fixture","threadId":"x".repeat(121)}),
    ] {
        assert_eq!(
            validate_fast_payload("fast", &payload).unwrap_err().code,
            400,
            "payload: {payload}"
        );
    }
    for enabled in [false, true] {
        assert!(
            validate_fast_payload(
                "setFast",
                &json!({"model":"gpt-fixture","threadId":"thread-1","enabled":enabled})
            )
            .is_ok()
        );
    }
    for payload in [
        json!({"model":"gpt-fixture","enabled":true}),
        json!({"model":"gpt-fixture","threadId":"thread-1"}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":null}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":"true"}),
        json!({"model":"gpt-fixture","threadId":"thread-1","enabled":1}),
    ] {
        assert_eq!(
            validate_fast_payload("setFast", &payload).unwrap_err().code,
            400
        );
    }
    for action in ["send", "create"] {
        assert!(validate_fast_payload(action, &json!({})).is_ok());
        for enabled in [false, true] {
            assert!(validate_fast_payload(action, &json!({"fastMode":enabled})).is_ok());
        }
        for enabled in [Value::Null, json!("false"), json!(1), json!({})] {
            assert_eq!(
                validate_fast_payload(action, &json!({"fastMode":enabled}))
                    .unwrap_err()
                    .code,
                400
            );
        }
    }
    let goal = json!({"projectId":null,"prompt":"新目标","goalMode":true,"fastMode":true});
    assert!(validate_fast_payload("create", &goal).is_ok());
    assert!(validate_goal_composer_payload("create", &goal).is_ok());
}

#[tokio::test]
async fn remote_fast_routes_preserve_authorization_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("fast-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "fast-test-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({"ok":true,"threadId":"thread-1",
            "model":"gpt-fixture","supported":true,"enabled":true})),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "fast-device".into(),
            name: "Fast 隔离验证".into(),
            token_hash: hash("fast-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=fast-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("fast-1"));
    let payload = json!({"threadId":"thread-1","model":"gpt-fixture","enabled":true});
    let invoke = |state, headers, payload| {
        action(State(state), Path("setFast".into()), headers, Json(payload))
    };
    assert_eq!(
        invoke(state.clone(), HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .code,
        401
    );
    assert_eq!(
        read(
            State(state.clone()),
            Path("fast".into()),
            HeaderMap::new(),
            Json(json!({"model":"gpt-fixture"}))
        )
        .await
        .unwrap_err()
        .code,
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only.clone(), headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .code,
        403
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), no_id, payload.clone())
            .await
            .unwrap_err()
            .code,
        400
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"thread-1","model":"gpt-fixture","enabled":"true"})
        )
        .await
        .unwrap_err()
        .code,
        400
    );
    assert_eq!(
        read(
            State(state.clone()),
            Path("fast".into()),
            headers.clone(),
            Json(json!({"model":"gpt-fixture","threadId":"../other"}))
        )
        .await
        .unwrap_err()
        .code,
        400
    );
    assert!(native.calls.lock().await.is_empty());
    assert_eq!(
        read(
            State(read_only),
            Path("fast".into()),
            headers.clone(),
            Json(json!({"model":"gpt-fixture"}))
        )
        .await
        .unwrap()
        .status(),
        StatusCode::OK
    );
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: true,
        ..RemoteAccessSettings::default()
    });
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .code,
        403,
        "运行时只读策略也必须阻止 Fast 写入"
    );
    assert_eq!(native.calls.lock().await.len(), 1);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    let first = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "completed");
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        first
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"thread-1","model":"gpt-fixture","enabled":false})
        )
        .await
        .unwrap_err()
        .code,
        409
    );
    let calls = native.calls.lock().await.clone();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "fast");
    assert_eq!(calls[1], ("setFast".into(), payload.clone()));
    controller.auth.lock().await.devices.clear();
    assert_eq!(invoke(state, headers, payload).await.unwrap_err().code, 401);
    assert_eq!(native.calls.lock().await.len(), 2);
}

#[test]
fn image_preview_preserves_alpha_and_bounded_cache() {
    use image::GenericImageView;
    let original = image::RgbaImage::from_fn(1200, 800, |x, y| {
        image::Rgba([(x % 256) as u8, (y % 256) as u8, (x * y % 256) as u8, 96])
    });
    let mut encoded = Cursor::new(Vec::new());
    original.write_to(&mut encoded, ImageFormat::Png).unwrap();
    let source = LoadedImage {
        bytes: encoded.into_inner(),
        mime: "image/png",
    };
    let preview = image_preview::thumbnail(&source).unwrap();
    assert!(preview.bytes.len() < source.bytes.len());
    assert_eq!(preview.mime, "image/webp");
    let decoded = image::load_from_memory(&preview.bytes).unwrap();
    assert_eq!(decoded.dimensions(), (256, 171));
    assert_eq!(decoded.to_rgba8().get_pixel(100, 80)[3], 96);
    let mut small = Cursor::new(Vec::new());
    image::RgbaImage::new(50, 50)
        .write_to(&mut small, ImageFormat::Png)
        .unwrap();
    assert!(
        image_preview::thumbnail(&LoadedImage {
            bytes: small.into_inner(),
            mime: "image/png",
        })
        .is_none()
    );
    let mut cache = image_preview::PreviewCache::default();
    cache.insert([1; 32], Some(preview));
    cache.insert([2; 32], None);
    assert!(cache.get(&[1; 32]).unwrap().is_some());
    assert!(cache.get(&[2; 32]).unwrap().is_none());
    for value in 3..=131 {
        cache.insert([value; 32], None);
    }
    assert!(cache.get(&[1; 32]).is_none());
    assert!(cache.get(&[131; 32]).is_some());
}

#[tokio::test]
async fn image_http_cache_revalidates_content_and_authorization() {
    let directory = tempfile::tempdir().unwrap();
    configure_access_key(directory.path(), "image-cache-test-key").unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_path_buf(),
    )
    .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "image-cache-device".into(),
            name: "图片缓存回归".into(),
            token_hash: hash("image-cache-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let source_path = directory.path().join("image.png");
    let write_source = |seed: u32| {
        image::RgbaImage::from_fn(1200, 800, |x, y| {
            image::Rgba([
                ((x + seed) % 256) as u8,
                (y % 256) as u8,
                (x * y % 256) as u8,
                255,
            ])
        })
        .save(&source_path)
        .unwrap();
    };
    write_source(0);
    let image_id = controller
        .images
        .write()
        .unwrap()
        .register(source_path.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port,
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let base = format!("http://127.0.0.1:{port}/api/images/{image_id}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |url: String| {
        client.get(url).header(
            reqwest::header::COOKIE,
            "elves_device=image-cache-cookie",
        )
    };
    let unauthorized = client.get(&base).send().await.unwrap();
    assert_eq!(unauthorized.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert_eq!(
        unauthorized.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    let mut etags = Vec::new();
    for (url, expected_mime) in [
        (base.clone(), "image/png"),
        (format!("{base}/thumbnail"), "image/webp"),
    ] {
        let response = request(url.clone()).send().await.unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_TYPE],
            expected_mime
        );
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "private, no-cache"
        );
        assert_eq!(response.headers()[reqwest::header::VARY], "Cookie");
        let etag = response.headers()[reqwest::header::ETAG].clone();
        let bytes = response.bytes().await.unwrap();
        if expected_mime == "image/png" {
            assert_eq!(bytes.as_ref(), std::fs::read(&source_path).unwrap());
        }
        let unchanged = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etag)
            .send()
            .await
            .unwrap();
        assert_eq!(unchanged.status(), reqwest::StatusCode::NOT_MODIFIED);
        assert_eq!(unchanged.headers()[reqwest::header::VARY], "Cookie");
        assert!(unchanged.bytes().await.unwrap().is_empty());
        etags.push(etag);
    }
    write_source(40);
    for (index, url) in [base.clone(), format!("{base}/thumbnail")]
        .into_iter()
        .enumerate()
    {
        let changed = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etags[index])
            .send()
            .await
            .unwrap();
        assert_eq!(changed.status(), reqwest::StatusCode::OK);
        assert_ne!(changed.headers()[reqwest::header::ETAG], etags[index]);
    }
    // 服务重启会丢失内存媒体 ID；原图存在时，旧 URL 的重试也不能代替按消息重新注册。
    *controller.images.write().unwrap() = ImageRegistry::default();
    assert!(source_path.is_file());
    for url in [base.clone(), format!("{base}/thumbnail")] {
        let expired = request(url).send().await.unwrap();
        assert_eq!(expired.status(), reqwest::StatusCode::NOT_FOUND);
    }
    let mut reread = json!({"scope":"items","data":[{
        "type":"agentMessage","id":"preview-message",
        "text":format!("![预览](<{}>)", source_path.display())
    }]});
    controller.attach_history_images(&mut reread);
    let fresh_path = reread["data"][0]["remoteImages"][0]["url"]
        .as_str()
        .expect("重读原消息应登记新的受鉴权图片地址");
    let base = format!("http://127.0.0.1:{port}{fresh_path}");
    let image_id = fresh_path.rsplit('/').next().unwrap().to_owned();
    let restored = request(base.clone()).send().await.unwrap();
    assert_eq!(restored.status(), reqwest::StatusCode::OK);
    assert_eq!(
        restored.bytes().await.unwrap().as_ref(),
        std::fs::read(&source_path).unwrap()
    );
    std::fs::remove_file(&source_path).unwrap();
    let missing = request(base.clone()).send().await.unwrap();
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(
        missing.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    controller.auth.lock().await.devices.clear();
    for (index, url) in [
        base,
        format!("http://127.0.0.1:{port}/api/images/{image_id}/thumbnail"),
    ]
    .into_iter()
    .enumerate()
    {
        let revoked = request(url)
            .header(reqwest::header::IF_NONE_MATCH, &etags[index])
            .send()
            .await
            .unwrap();
        assert_eq!(revoked.status(), reqwest::StatusCode::UNAUTHORIZED);
        assert_eq!(
            revoked.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert!(!revoked.headers().contains_key(reqwest::header::ETAG));
    }
    assert_eq!(controller.image_preview_slots.available_permits(), 2);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn read_response_compression_preserves_auth_and_private_payloads() {
    let state_dir = tempfile::tempdir().unwrap();
    configure_access_key(state_dir.path(), "compression-test-key").unwrap();
    let expected = json!({
        "ok": true,
        "data": [{
            "id": "isolated-turn",
            "items": [{
                "id": "isolated-message",
                "type": "agentMessage",
                "text": "这是用于弱网传输验证的合成会话内容，不涉及真实会话。".repeat(1000)
            }]
        }]
    });
    let original_bytes = serde_json::to_vec(&expected).unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(expected.clone()),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "compression-device".into(),
            name: "隔离传输验证".into(),
            token_hash: hash("compression-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let router = web_router(
        controller,
        RemoteAccessSettings {
            enabled: true,
            port,
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |encoding: &str| {
        client
            .post(format!("{base_url}/api/read/history"))
            .header(reqwest::header::ORIGIN, &base_url)
            .header(reqwest::header::ACCEPT_ENCODING, encoding)
            .header(reqwest::header::IF_NONE_MATCH, "*")
            .json(&json!({"threadId":"isolated-thread"}))
    };
    let denied = request("gzip").send().await.unwrap();
    assert_eq!(denied.status(), reqwest::StatusCode::UNAUTHORIZED);
    assert!(native.calls.lock().await.is_empty());
    for (encoding, compressed) in [
        ("gzip", true),
        ("identity", false),
        ("gzip;q=0, *;q=1", false),
    ] {
        let response = request(encoding)
            .header(
                reqwest::header::COOKIE,
                "elves_device=compression-cookie",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert_eq!(response.headers()[reqwest::header::VARY], "Accept-Encoding");
        assert!(!response.headers().contains_key(reqwest::header::ETAG));
        assert_eq!(
            response.headers().get(reqwest::header::CONTENT_ENCODING),
            compressed.then_some(&HeaderValue::from_static("gzip"))
        );
        let body = response.bytes().await.unwrap();
        let decoded = if compressed {
            assert!(body.len() < original_bytes.len() / 4);
            println!(
                "合成历史正文：identity={} bytes，gzip={} bytes",
                original_bytes.len(),
                body.len()
            );
            let mut decoded = Vec::new();
            flate2::read::GzDecoder::new(&body[..])
                .read_to_end(&mut decoded)
                .unwrap();
            decoded
        } else {
            body.to_vec()
        };
        // 历史读取统一补定时消息存储状态（d6b5df6a），压缩与否都必须带同一个字段。
        let mut expected_response = expected.clone();
        expected_response["scheduledMessagesError"] = Value::Null;
        assert!(
            serde_json::from_slice::<Value>(&decoded).unwrap() == expected_response,
            "压缩与未压缩响应必须保留完整相同的 JSON 正文"
        );
    }
    *native.result.lock().await = json!({"ok":true,"data":[]});
    let small = request("gzip")
        .header(
            reqwest::header::COOKIE,
            "elves_device=compression-cookie",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(small.status(), reqwest::StatusCode::OK);
    assert!(
        !small
            .headers()
            .contains_key(reqwest::header::CONTENT_ENCODING)
    );
    assert_eq!(
        small.json::<Value>().await.unwrap(),
        json!({"ok":true,"data":[],"scheduledMessagesError":null})
    );
    assert_eq!(native.calls.lock().await.len(), 4);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn delete_thread_action_preserves_auth_read_only_and_idempotency() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("delete-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(state_dir.path(), "delete-test-key").unwrap();
    let thread_id = "01234567-89ab-4cde-8123-456789abcdef";
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(
            json!({"ok":true,"threadId":thread_id,"deleted":true,"status":"local_deleted"}),
        ),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), state_dir.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "test-device".into(),
            name: "隔离删除测试".into(),
            token_hash: hash("test-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let payload = json!({"threadId":thread_id});
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=test-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("delete-1"));
    let invoke = |state, headers, payload| {
        action(
            State(state),
            Path("deleteThread".to_string()),
            headers,
            Json(payload),
        )
    };
    assert_eq!(
        invoke(state.clone(), HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .code,
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only, headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .code,
        403
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"client-new-thread-1"})
        )
        .await
        .unwrap_err()
        .code,
        400
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), no_id, payload.clone())
            .await
            .unwrap_err()
            .code,
        400
    );
    assert!(native.calls.lock().await.is_empty());
    assert_eq!(
        action(
            State(state.clone()),
            Path("deleteLocalThread".to_string()),
            headers.clone(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .code,
        404,
        "本机管理器的删除入口不能通过远程 HTTP 调用"
    );
    assert!(native.calls.lock().await.is_empty());
    let first = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "completed");
    assert_eq!(first["result"]["deleted"], true);
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        first
    );
    assert_eq!(
        invoke(
            state.clone(),
            headers.clone(),
            json!({"threadId":"fedcba98-7654-4321-8abc-0123456789ab"})
        )
        .await
        .unwrap_err()
        .code,
        409
    );
    assert_eq!(
        *native.calls.lock().await,
        vec![("deleteThread".to_string(), payload.clone())]
    );
    *native.result.lock().await =
        json!({"ok":false,"threadId":thread_id,"outcomeUnknown":true});
    headers.insert("idempotency-key", HeaderValue::from_static("delete-2"));
    let unknown = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(unknown["state"], "unknown");
    assert_eq!(
        invoke(state.clone(), headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        unknown
    );
    assert_eq!(native.calls.lock().await.len(), 2);
    *native.result.lock().await = json!({"ok":true,"threadId":thread_id,"deleted":true,"status":"partial","message":"mock 最近列表更新失败"});
    headers.insert("idempotency-key", HeaderValue::from_static("delete-3"));
    let partial = invoke(state.clone(), headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(partial["state"], "completed");
    assert_eq!(partial["result"]["status"], "partial");
    controller.auth.lock().await.devices.clear();
    assert_eq!(invoke(state, headers, payload).await.unwrap_err().code, 401);
    assert_eq!(native.calls.lock().await.len(), 3);
}

#[test]
fn claude_question_answer_images_use_authorized_image_urls() {
    let directory = tempfile::tempdir().unwrap();
    let controller = HarnessController::new(directory.path().to_owned()).unwrap();
    let mut encoded = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut encoded, ImageFormat::Png)
        .unwrap();
    let data_url = format!(
        "data:image/png;base64,{}",
        STANDARD.encode(encoded.get_ref())
    );
    let question = |tool: &str| {
        json!({"scope":"items","data":[{"id":"q1","type":"dynamicToolCall","source":"claude",
            "tool":tool,"status":"completed","questionAnswers":[
                {"question":"第一题？","answer":"按截图处理","images":[{"url":data_url}]},
                {"question":"第二题？","answer":null,"images":[]}]}]})
    };
    let mut history = question("AskUserQuestion");
    controller.attach_history_images(&mut history);
    let item = &history["data"][0];
    let source = item["questionAnswers"][0]["images"][0]["url"]
        .as_str()
        .unwrap();
    assert!(source.starts_with("inline:"), "原图 data URL 不随条目下发");
    assert_eq!(item["remoteImages"][0]["source"], source);
    assert!(
        item["remoteImages"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("/api/images/")
    );
    // 只有 Claude 提问条目登记回答截图；其他工具的同名字段保持原样。
    let mut other = question("Read");
    controller.attach_history_images(&mut other);
    assert!(other["data"][0]["remoteImages"].is_null());
    assert_eq!(
        other["data"][0]["questionAnswers"][0]["images"][0]["url"],
        data_url
    );
}

#[test]
fn queue_input_edit_roundtrips_skills_files_and_rejects_foreign_retention() {
    let first = json!({"kind":"file","name":"first.txt","size":3,"path":"/tmp/first.txt"});
    let second = json!({"kind":"folder","name":"资料","size":4,"path":"/tmp/资料"});
    let added = json!({"kind":"file","name":"new.txt","size":2,"path":"/tmp/new.txt"});
    let original = json!({"prompt":"旧正文","skills":[{"name":"old","path":"/skills/old/SKILL.md"}],
        "files":[first,second],"model":"original-model","reasoningEffort":"high"});
    let edit = json!({"prompt":"新正文","skills":[],"files":[added],
        "retainedFileSources":[queue_input::file_source(&second)],
        "composerDraft":{"text":"新正文","skills":[]}});
    for native in [false, true] {
        let updated = queue_input::edit_content(&original, &edit, native).unwrap();
        assert_eq!(updated["skills"], json!([]));
        assert_eq!(updated["files"], json!([second,added]));
        assert_eq!(queue_input::prompt(&updated), "新正文");
        assert_eq!(updated["model"], "original-model");
        assert_eq!(updated["reasoningEffort"], "high");
        if native {
            let prompt = updated["prompt"].as_str().unwrap();
            assert!(!prompt.contains("first.txt"));
            assert!(prompt.contains("/tmp/资料") && prompt.contains("/tmp/new.txt"));
        }
        let cleared = queue_input::edit_content(&updated, &json!({"prompt":"只剩正文",
            "skills":[],"files":[],"retainedFileSources":[]}), native).unwrap();
        assert_eq!(cleared["files"], json!([]));
        assert_eq!(cleared["prompt"], "只剩正文");
    }
    let mut invalid = edit.clone();
    invalid["retainedFileSources"] = json!(["a".repeat(64)]);
    assert!(queue_input::edit_content(&original, &invalid, false).is_err());
    let legacy = queue_input::edit_content(&original, &json!({"prompt":"旧版仅修改文字"}), false).unwrap();
    assert_eq!(legacy["files"], original["files"]);
    assert_eq!(legacy["skills"], original["skills"]);
}

#[test]
fn queue_input_fingerprint_covers_skill_and_file_changes_and_survives_path_mapping() {
    let original = json!({"threadId":"thread","editId":"edit","prompt":" 编辑 ",
        "skills":[{"name":"review","path":"/skills/review/SKILL.md"}],"files":[],
        "retainedFileSources":[],"retainedImageSources":[],
        "composerDraft":{"text":"编辑","skills":[]}});
    let fingerprint = queue_input::fingerprint("editQueued", &original);
    for (field, value) in [
        ("skills", json!([])), ("retainedFileSources", json!(["b".repeat(64)])),
        ("files", json!([{"kind":"file","name":"new.txt","path":"/new.txt"}])),
        ("composerDraft", json!({"text":"另一草稿","skills":[]})),
    ] {
        let mut other = original.clone(); other[field] = value;
        assert_ne!(queue_input::fingerprint("editQueued", &other), fingerprint);
    }
    let mut prepared = original.clone();
    prepared["_queueEditFingerprint"] = json!(&fingerprint);
    input_files::append_paths(&mut prepared, vec!["/tmp/mapped.txt".into()]);
    assert_eq!(queue_input::operation_fingerprint("editQueued", &prepared), fingerprint);
    let mut valid = original;
    valid["prompt"] = json!("编辑");
    assert!(validate_queued_action_payload("editQueued", &valid).is_ok());
    valid["skills"][0]["path"] = json!("");
    assert!(validate_queued_action_payload("editQueued", &valid).is_err());
}

#[test]
fn remote_input_images_keep_eight_for_both_backends_and_reject_the_ninth() {
    let mut encoded = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut encoded, ImageFormat::Png)
        .unwrap();
    let bytes = encoded.into_inner();
    let image = json!({"name":"test.png","mime":"image/png","size":bytes.len(),
        "dataUrl":format!("data:image/png;base64,{}", STANDARD.encode(&bytes))});
    for backend in ["codex", "claude"] {
        let mut payload = json!({"backend":backend,"images":vec![image.clone();8]});
        assert!(validate_input_images(&payload).is_ok());
        if backend == "claude" {
            let content = claude::input_content(&payload).unwrap();
            assert_eq!(
                content
                    .iter()
                    .filter(|part| part["type"] == "image")
                    .count(),
                8
            );
        }
        payload["images"]
            .as_array_mut()
            .unwrap()
            .push(image.clone());
        let error = validate_input_images(&payload).unwrap_err();
        assert_eq!(error.status_code(), 400);
        assert!(error.message.contains("8 张图片"));
    }
    let mut edit = json!({"threadId":"thread","editId":"edit","prompt":"编辑",
        "retainedImageSources":["one","two","three","four"],"images":vec![image.clone();4]});
    assert!(validate_queued_action_payload("editQueued", &edit).is_ok());
    edit["images"].as_array_mut().unwrap().push(image);
    assert!(
        validate_queued_action_payload("editQueued", &edit)
            .unwrap_err()
            .message
            .contains("8 张图片")
    );
}

#[test]
fn goal_composer_payload_requires_explicit_mode_and_validated_inputs() {
    let payload = json!({
        "threadId":"existing-thread","prompt":"前文 [$example](C:/skills/example/SKILL.md) 后文",
        "goalMode":true,"model":"test-model","reasoningEffort":"xhigh",
        "skills":[{"name":"example","path":"C:/skills/example/SKILL.md"}]
    });
    assert!(validate_goal_composer_payload("setGoal", &payload).is_ok());
    assert!(
        validate_goal_composer_payload(
            "create",
            &json!({"projectId":null,"prompt":"新目标","goalMode":true})
        )
        .is_ok()
    );
    assert!(
        validate_goal_composer_payload(
            "create",
            &json!({"prompt":"普通消息","goalMode":false})
        )
        .is_ok()
    );
    assert_eq!(
        validate_goal_composer_payload("send", &payload)
            .unwrap_err()
            .code,
        400
    );
    for (field, value) in [
        ("goalMode", json!("true")),
        ("goalMode", Value::Null),
        ("goalMode", json!(false)),
        ("threadId", json!("local:other-thread")),
        ("prompt", json!(" ")),
        ("status", json!("active")),
        ("tokenBudget", json!(600_000)),
        ("directoryPath", json!("C:/private")),
        ("model", json!(12)),
        ("reasoningEffort", json!("")),
        (
            "skills",
            json!([{"name":"example","path":"C:/skill.md","content":"unsafe"}]),
        ),
        (
            "images",
            json!([{"name":"sample.png","localPath":"C:/private.png"}]),
        ),
    ] {
        let mut invalid = payload.clone();
        invalid[field] = value;
        assert_eq!(
            validate_goal_composer_payload("setGoal", &invalid)
                .unwrap_err()
                .code,
            400,
            "field: {field}"
        );
    }
    let mut image_bytes = Cursor::new(Vec::new());
    image::RgbaImage::new(1, 1)
        .write_to(&mut image_bytes, ImageFormat::Png)
        .unwrap();
    let bytes = image_bytes.into_inner();
    let image = json!({"name":"sample.png","mime":"image/png","size":bytes.len(),
        "dataUrl":format!("data:image/png;base64,{}",STANDARD.encode(bytes))});
    let mut images_only =
        json!({"threadId":"existing-thread","goalMode":true,"prompt":"","images":[image]});
    assert!(validate_goal_composer_payload("setGoal", &images_only).is_ok());
    images_only["images"][0]["size"] = json!(1);
    assert_eq!(
        validate_goal_composer_payload("setGoal", &images_only)
            .unwrap_err()
            .code,
        400
    );
}

#[tokio::test]
async fn goal_composer_actions_preserve_auth_read_only_and_idempotent_phase_receipts() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("goal-composer-route-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(directory.path(), "isolated-goal-key").unwrap();
    let native = Arc::new(RecordingActionBridge {
        calls: Mutex::new(Vec::new()),
        result: Mutex::new(json!({
            "ok":true,"threadId":"existing-thread",
            "goalSubmission":{"action":"setGoal","phase":"complete","threadId":"existing-thread",
                "firstTurnAccepted":false,"goalSet":"succeeded"}
        })),
    });
    let controller =
        HarnessController::with_test_backend(native.clone(), directory.path().to_path_buf())
            .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    controller.harness_connected.store(true, Ordering::SeqCst);
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "goal-test-device".into(),
            name: "隔离目标测试".into(),
            token_hash: hash("goal-test-cookie"),
            client_id_hash: String::new(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 60_000,
            last_seen_at_ms: now_ms(),
            key_id,
            public_origin: None,
        });
    }
    let state = WebState {
        desktop: false,
        controller: controller.clone(),
        settings: RemoteAccessSettings::default(),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("elves_device=goal-test-cookie"),
    );
    headers.insert("idempotency-key", HeaderValue::from_static("goal-1"));
    let payload = json!({"threadId":"existing-thread","prompt":"完成目标","goalMode":true});
    let invoke = |state, action_name: &str, headers, payload| {
        action(
            State(state),
            Path(action_name.to_string()),
            headers,
            Json(payload),
        )
    };
    assert_eq!(
        invoke(state.clone(), "setGoal", HeaderMap::new(), payload.clone())
            .await
            .unwrap_err()
            .code,
        401
    );
    let mut read_only = state.clone();
    read_only.settings.read_only = true;
    assert_eq!(
        invoke(read_only, "setGoal", headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .code,
        403
    );
    assert_eq!(
        invoke(state.clone(), "send", headers.clone(), payload.clone())
            .await
            .unwrap_err()
            .code,
        400
    );
    let mut no_id = headers.clone();
    no_id.remove("idempotency-key");
    assert_eq!(
        invoke(state.clone(), "setGoal", no_id, payload.clone())
            .await
            .unwrap_err()
            .code,
        400
    );
    assert!(native.calls.lock().await.is_empty());
    let capabilities = session(State(state.clone()), headers.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(capabilities["capabilities"]["goalComposer"], true);
    assert!(capabilities["toolRuntime"]["source"].is_string());
    assert!(capabilities["toolRuntime"]["verification"].is_string());
    assert!(capabilities["toolRuntime"]["paths"].is_object());
    assert_eq!(capabilities["toolRuntime"]["available"]["nodeRepl"], true);
    let completed = invoke(state.clone(), "setGoal", headers.clone(), payload.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(completed["state"], "completed");
    assert_eq!(
        invoke(state.clone(), "setGoal", headers.clone(), payload.clone())
            .await
            .unwrap()
            .0,
        completed
    );
    let mut changed = payload.clone();
    changed["prompt"] = json!("另一个目标");
    assert_eq!(
        invoke(state.clone(), "setGoal", headers.clone(), changed)
            .await
            .unwrap_err()
            .code,
        409
    );
    assert_eq!(native.calls.lock().await.len(), 1);
    let unknown = json!({
        "ok":false,"outcomeUnknown":true,"threadId":"new-thread",
        "goalSubmission":{"action":"create","phase":"goalSet","threadId":"new-thread",
            "firstTurnAccepted":true,"goalSet":"unknown"}
    });
    *native.result.lock().await = unknown.clone();
    headers.insert("idempotency-key", HeaderValue::from_static("goal-2"));
    let creating = json!({"projectId":"project1","prompt":"新目标","goalMode":true});
    let first = invoke(state.clone(), "create", headers.clone(), creating.clone())
        .await
        .unwrap()
        .0;
    assert_eq!(first["state"], "unknown");
    assert_eq!(first["result"], unknown);
    assert_eq!(
        invoke(state.clone(), "create", headers.clone(), creating)
            .await
            .unwrap()
            .0,
        first
    );
    let reread = receipt(
        State(state.clone()),
        Path("goal-2".to_owned()),
        headers.clone(),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(reread, first);
    assert_eq!(native.calls.lock().await.len(), 2);
    let control = json!({"threadId":"existing-thread","objective":"完成目标",
        "expectedCreatedAt":123,"expectedObjective":"完成目标","expectedStatus":"active",
        "operation":"pause"});
    for (field, value) in [
        ("operation", json!("complete")),
        ("operation", Value::Null),
        ("objective", json!("偷偷修改目标")),
        ("expectedStatus", json!("budgetLimited")),
        ("expectedCreatedAt", json!(9_007_199_254_740_992_u64)),
        ("expectedObjective", json!("")),
        ("tokenBudget", json!(900_000)),
    ] {
        let mut invalid = control.clone();
        invalid[field] = value;
        assert_eq!(
            invoke(state.clone(), "updateGoal", headers.clone(), invalid)
                .await
                .unwrap_err()
                .code,
            400,
            "invalid goal control: {field}"
        );
    }
    assert_eq!(native.calls.lock().await.len(), 2);
    for (index, (operation, status)) in [
        ("edit", "active"),
        ("pause", "active"),
        ("resume", "paused"),
        ("resume", "blocked"),
        ("delete", "usageLimited"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut payload = control.clone();
        payload["operation"] = json!(operation);
        payload["expectedStatus"] = json!(status);
        *native.result.lock().await = json!({"ok":true,"threadId":"existing-thread",
            "goal":if operation == "delete" { Value::Null } else { json!({"status":status}) }});
        headers.insert(
            "idempotency-key",
            HeaderValue::from_str(&format!("goal-control-{index}")).unwrap(),
        );
        let completed = invoke(
            state.clone(),
            "updateGoal",
            headers.clone(),
            payload.clone(),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(completed["state"], "completed", "{operation}");
        assert_eq!(
            invoke(
                state.clone(),
                "updateGoal",
                headers.clone(),
                payload.clone()
            )
            .await
            .unwrap()
            .0,
            completed
        );
        let calls = native.calls.lock().await;
        assert_eq!(calls.len(), index + 3);
        assert_eq!(calls.last().unwrap(), &("updateGoal".to_string(), payload));
    }
}

struct OfflineTestBackend;

#[async_trait::async_trait]
impl TestRemoteBackend for OfflineTestBackend {
    async fn call(&self, _action: &str, _payload: Value) -> anyhow::Result<Value> {
        anyhow::bail!("native bridge unavailable during test")
    }
}

const LOGIN_TEST_KEY: &str = "isolated-login-key";

#[test]
fn channel_journal_replays_in_order_and_reports_expired_cursors() {
    let directory = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let epoch = controller.channels.epoch.clone();
    for number in 0..1030 {
        controller.publish_event(json!({"method":"test/event","params":{"number":number}}));
    }
    let replay = channels::replay(
        &controller,
        &format!("/api/channel-events?epoch={epoch}&after=1025")
            .parse()
            .unwrap(),
    );
    assert_eq!(replay["reset"], false);
    let entries = replay["events"].as_array().unwrap();
    assert_eq!(entries.len(), 5);
    assert_eq!(entries[0]["channelSequence"], 1026);
    assert_eq!(entries[4]["channelSequence"], 1030);
    assert_eq!(entries[4]["channelEpoch"], epoch);
    for query in [
        format!("epoch={epoch}&after=0"),
        "epoch=retired&after=1025".into(),
        format!("epoch={epoch}&after=9999999999999999999"),
    ] {
        let replay = channels::replay(
            &controller,
            &format!("/api/channel-events?{query}").parse().unwrap(),
        );
        assert_eq!(replay["reset"], true);
        assert_eq!(replay["cursor"], 1030);
    }
}

#[tokio::test]
async fn channel_ticket_cors_websockets_and_revocation_share_one_device() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (_directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let cookie = login_cookie(&response);
    let controller = state.controller.clone();
    let primary = "https://channel-test.shares.zrok.io";
    let secondary = "https://channel-test.ngrok-free.app";
    controller.configure_secondary_channel(true);
    *controller.public_origin.write().unwrap() = Some(primary.into());
    *controller.channels.secondary.write().unwrap() = Some(secondary.into());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..Default::default()
        },
    );
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let discovery: Value = client
        .get(format!("http://{address}/api/channels"))
        .header("Host", "channel-test.shares.zrok.io")
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(discovery["ok"], true);
    assert_eq!(discovery["origins"], json!([primary, secondary]));
    assert_eq!(discovery["requestRoutingVersion"], 2);
    let token = discovery["token"].as_str().unwrap();
    let media_token = discovery["mediaToken"].as_str().unwrap();
    assert_ne!(token, media_token);
    let second = client
        .get(format!("http://{address}/api/session"))
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(second.status(), reqwest::StatusCode::OK);
    assert_eq!(second.headers()["access-control-allow-origin"], primary);
    assert_eq!(
        second.headers()["x-codex-channel-server"],
        controller.channels.epoch
    );
    assert_eq!(
        second.json::<Value>().await.unwrap()["device"]["id"],
        discovery["deviceId"]
    );
    let preflight = client
        .request(
            reqwest::Method::OPTIONS,
            format!("http://{address}/api/read/history"),
        )
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization,content-type,ngrok-skip-browser-warning",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), reqwest::StatusCode::NO_CONTENT);
    for path in [
        "/api/action/optimizePrompt",
        "/api/action/cancelPromptOptimize",
        "/api/action/answer",
        "/api/action/approve",
        "/api/action/stop",
        "/api/action/createSideThread",
        "/api/action/deleteThread",
        "/api/read/promptOptimization",
        "/api/read/models",
        "/api/workspace/context",
        "/api/workspace/changes",
        "/api/workspace/change",
        "/api/workspace/files",
        "/api/workspace/file",
        "/api/logout",
    ] {
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("http://{address}{path}"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", primary)
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization,content-type,idempotency-key",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(
            preflight.status(),
            reqwest::StatusCode::NO_CONTENT,
            "{path}"
        );
    }
    for (path, origin) in [
        ("/api/connect", primary),
        ("/api/read/history", "https://attacker.example"),
    ] {
        let rejected = client
            .post(format!("http://{address}{path}"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", origin)
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), reqwest::StatusCode::FORBIDDEN);
    }
    let invalid_optimization = client
        .post(format!("http://{address}/api/action/optimizePrompt"))
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .bearer_auth(token)
        .header("Idempotency-Key", "routing-optimization")
        .json(&json!({"unexpected": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        invalid_optimization.status(),
        reqwest::StatusCode::BAD_REQUEST
    );
    let image_path = _directory.path().join("channel.png");
    image::RgbaImage::new(4, 4).save(&image_path).unwrap();
    let image_id = controller.images.write().unwrap().register(image_path);
    let image_url =
        format!("http://{address}/api/images/{image_id}?channel_token={media_token}");
    let image = client
        .get(&image_url)
        .header("Host", "channel-test.ngrok-free.app")
        .header("sec-fetch-site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(image.status(), reqwest::StatusCode::OK);
    assert_eq!(image.headers()["content-type"], "image/png");
    for scheme in ["Bearer", "Media"] {
        let denied_media_api = client
            .get(format!("http://{address}/api/session"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", primary)
            .header("Authorization", format!("{scheme} {media_token}"))
            .send()
            .await
            .unwrap();
        assert!(matches!(denied_media_api.status().as_u16(), 401 | 403));
    }
    let api_token_media_link = client
        .get(format!(
            "http://{address}/api/images/{image_id}?channel_token={token}"
        ))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(
        api_token_media_link.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    let token_on_api = client
        .get(format!(
            "http://{address}/api/session?channel_token={token}"
        ))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(token_on_api.status(), reqwest::StatusCode::UNAUTHORIZED);
    let duplicate_token = client
        .get(format!("{image_url}&channel_token={token}"))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_token.status(), reqwest::StatusCode::UNAUTHORIZED);
    let mut first_request = format!("ws://{address}/api/events/ws")
        .into_client_request()
        .unwrap();
    first_request
        .headers_mut()
        .insert("host", "channel-test.shares.zrok.io".parse().unwrap());
    first_request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut first, _) = tokio_tungstenite::connect_async(first_request)
        .await
        .unwrap();
    let ready: Value =
        serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    let initial_cursor = ready["cursor"].as_u64().unwrap();
    let mut second_request = format!(
        "ws://{address}/api/events/ws?epoch={}&after={}",
        ready["channelEpoch"].as_str().unwrap(),
        ready["cursor"]
    )
    .into_client_request()
    .unwrap();
    second_request
        .headers_mut()
        .insert("host", "channel-test.ngrok-free.app".parse().unwrap());
    second_request
        .headers_mut()
        .insert("origin", primary.parse().unwrap());
    second_request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("elves-channel-v1, codex-channel.{token}")
            .parse()
            .unwrap(),
    );
    let (mut second, _) = tokio_tungstenite::connect_async(second_request)
        .await
        .unwrap();
    second.next().await.unwrap().unwrap();
    for sequence in 1..=3 {
        controller.publish_event(json!({"method":"test/event","value":sequence}));
        let one: Value =
            serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap())
                .unwrap();
        let two: Value =
            serde_json::from_str(second.next().await.unwrap().unwrap().to_text().unwrap())
                .unwrap();
        assert_eq!(one, two);
        assert_eq!(one["channelSequence"], initial_cursor + sequence);
    }
    controller.configure_secondary_channel(false);
    let changed: Value =
        serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(changed["method"], "remote/channelsChanged");
    assert_eq!(changed["params"]["secondaryEnabled"], false);
    let closed_discovery: Value = client
        .get(format!("http://{address}/api/channels"))
        .header("Host", "channel-test.shares.zrok.io")
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(closed_discovery["origins"], json!([primary]));
    assert_eq!(closed_discovery["secondaryEnabled"], false);
    assert!(
        closed_discovery["revision"].as_u64().unwrap()
            > discovery["revision"].as_u64().unwrap()
    );
    controller.auth.lock().await.devices.clear();
    let revoked = client
        .get(format!("http://{address}/api/session"))
        .header("Host", "channel-test.ngrok-free.app")
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(revoked.status(), reqwest::StatusCode::UNAUTHORIZED);
    let revoked_image = client
        .get(&image_url)
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(revoked_image.status(), reqwest::StatusCode::UNAUTHORIZED);
    first.close(None).await.unwrap();
    second.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
#[ignore = "仅在明确授权 ngrok 真实网络验证后手工运行"]
async fn channel_ngrok_live_token_validation() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    assert_eq!(
        std::env::var("ELVES_NGROK_LIVE_TEST").as_deref(),
        Ok("1")
    );
    let config: Value = serde_json::from_slice(
        &std::fs::read(crate::paths::default_app_state_dir().join("remote-access-ngrok.json"))
            .unwrap(),
    )
    .unwrap();
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..Default::default()
        },
    );
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let result = controller
        .live
        .lock()
        .await
        .ngrok
        .save_and_test(
            config["agent"]["authtoken"].as_str().unwrap(),
            &format!("http://{address}"),
        )
        .await;
    let verified = async {
        anyhow::ensure!(result?["status"] == "ok", "ngrok HTTP 验证失败");
        let login = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .map_err(|_| anyhow::anyhow!("隔离设备登录失败"))?;
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, login_cookie(&login).parse()?);
        let discovery = channels::discover(State(state.clone()), headers)
            .await
            .map_err(|_| anyhow::anyhow!("双通道发现失败"))?
            .0;
        let origin = controller.channels.origins().remove(0);
        let mut request = format!("{}/api/events/ws", origin.replacen("https:", "wss:", 1))
            .into_client_request()?;
        request.headers_mut().insert("origin", origin.parse()?);
        request.headers_mut().insert(
            "sec-websocket-protocol",
            format!(
                "elves-channel-v1, codex-channel.{}",
                discovery["token"].as_str().unwrap()
            )
            .parse()?,
        );
        let (mut socket, _) = tokio::time::timeout(
            Duration::from_secs(20),
            tokio_tungstenite::connect_async(request),
        )
        .await??;
        let ready = tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await?
            .context("公网 WebSocket 已关闭")??;
        let ready: Value = serde_json::from_str(ready.to_text()?)?;
        anyhow::ensure!(
            ready["method"] == "remote/streamReady",
            "公网 WebSocket 未返回事件基线"
        );
        controller.publish_event(json!({"method":"test/dualChannel"}));
        let event = tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await?
            .context("公网事件连接已关闭")??;
        let event: Value = serde_json::from_str(event.to_text()?)?;
        anyhow::ensure!(
            event["method"] == "test/dualChannel" && event["channelSequence"] == 1,
            "公网事件未按序送达"
        );
        socket.close(None).await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    controller.live.lock().await.ngrok.stop().await;
    server.abort();
    verified.unwrap();
}

fn login_lock_test_state() -> (tempfile::TempDir, WebState) {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("remote-login-lock-")
        .tempdir_in(temp_root)
        .unwrap();
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    let state = reopened_login_lock_state(directory.path());
    (directory, state)
}

fn reopened_login_lock_state(directory: &std::path::Path) -> WebState {
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.to_path_buf(),
    )
    .unwrap();
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        ..RemoteAccessSettings::default()
    });
    controller.running.store(true, Ordering::SeqCst);
    WebState {
        desktop: false,
        controller,
        settings: RemoteAccessSettings::default(),
    }
}

async fn login_lock_attempt(
    state: &WebState,
    candidate: &str,
    peer: &str,
) -> Result<Response, ApiError> {
    connect(
        State(state.clone()),
        ConnectInfo(peer.parse().unwrap()),
        Extension(RequestTrustContext::default()),
        HeaderMap::new(),
        Json(json!({"key":candidate})),
    )
    .await
}

fn login_failure_count(directory: &std::path::Path) -> u64 {
    let record: Value = serde_json::from_slice(
        &std::fs::read(directory.join("remote-access-key.json")).unwrap(),
    )
    .unwrap();
    record["login_failures"].as_u64().unwrap()
}

fn login_cookie(response: &Response) -> String {
    response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn claude_recap_settings_reject_unauthorized_read_only_and_invalid_writes() {
    let (_directory, mut state) = login_lock_test_state();
    let payload = json!({"instanceId":"claude:fixture","operation":"save","enabled":false});
    assert_eq!(
        permissions::claude_recap_settings(
            State(state.clone()),
            HeaderMap::new(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .code,
        401
    );
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    state.settings.read_only = true;
    assert_eq!(
        permissions::claude_recap_settings(
            State(state.clone()),
            headers.clone(),
            Json(payload.clone()),
        )
        .await
        .unwrap_err()
        .code,
        403
    );
    state.settings.read_only = false;
    for invalid in [
        json!({"instanceId":"claude:fixture","operation":"save","enabled":"false"}),
        json!({"instanceId":"claude:fixture","operation":"delete"}),
        json!({"operation":"save","enabled":false}),
    ] {
        assert_eq!(
            permissions::claude_recap_settings(
                State(state.clone()),
                headers.clone(),
                Json(invalid),
            )
            .await
            .unwrap_err()
            .code,
            400
        );
    }
    state.controller.auth.lock().await.devices.clear();
    assert_eq!(
        permissions::claude_recap_settings(State(state), headers, Json(payload))
            .await
            .unwrap_err()
            .code,
        401
    );
}

#[tokio::test]
async fn claude_recap_detected_defaults_preserve_choices_and_require_write_authorization() {
    let (directory, state) = login_lock_test_state();
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let device = authorized(&state, &headers).await.unwrap();
    let authorization = state
        .controller
        .authorization(device, Some("initializeClaudeRecap"));
    let fixture_root = std::fs::canonicalize(directory.path()).unwrap();
    let environment = |index| {
        let path = fixture_root.join(format!("claude-{index}"));
        let path_text = path.to_string_lossy().replace('\\', "/");
        let path_text = path_text.strip_prefix("//?/").unwrap_or(&path_text);
        let home = if cfg!(windows) {
            format!("/mnt/{}/{}", path_text[..1].to_lowercase(), &path_text[3..])
        } else {
            path_text.to_owned()
        };
        serde_json::from_value::<preferences::Environment>(json!({
            "id":format!("fixture-{index}"), "label":"fixture", "distribution":"fixture",
            "user":format!("fixture-{index}"), "home":home, "claudeExecutable":"/fixture/claude",
            "executables":{"claude":"/fixture/claude"}, "configured":false, "error":null,
            "codexHome":"", "claudeHome":home
        }))
        .unwrap()
    };
    let environments: Vec<_> = (0..4).map(environment).collect();
    let settings = |index| {
        directory
            .path()
            .join(format!("claude-{index}/settings.json"))
    };
    for (index, text) in [
        (0, r#"{"model":"preserved"}"#),
        (1, r#"{"awaySummaryEnabled":true,"model":"preserved"}"#),
        (2, r#"{"awaySummaryEnabled":false}"#),
        (3, "{broken"),
    ] {
        std::fs::create_dir_all(settings(index).parent().unwrap()).unwrap();
        std::fs::write(settings(index), text).unwrap();
    }
    let original_true = std::fs::read(settings(1)).unwrap();
    let results =
        permissions::initialize_claude_recaps(&environments, &authorization, false).await;
    assert_eq!(results.len(), 4);
    assert_eq!(results[0]["initialized"], true, "{results:?}");
    assert_eq!(results[1]["initialized"], false);
    assert_eq!(results[2]["initialized"], false);
    assert_eq!(results[3]["code"], 422);
    let saved: Value = serde_json::from_slice(&std::fs::read(settings(0)).unwrap()).unwrap();
    assert_eq!(
        saved,
        json!({"model":"preserved","awaySummaryEnabled":false})
    );
    assert_eq!(std::fs::read(settings(1)).unwrap(), original_true);
    assert_eq!(std::fs::read_to_string(settings(3)).unwrap(), "{broken");
    // 用户手动开启后再检测，默认初始化不得覆盖，且已有显式配置不能产生无意义重写。
    std::fs::write(settings(0), r#"{"awaySummaryEnabled":true}"#).unwrap();
    let repeated =
        permissions::initialize_claude_recaps(&environments[..3], &authorization, false).await;
    assert!(
        repeated
            .iter()
            .all(|value| value["initialized"] == false && value.get("error").is_none())
    );
    assert_eq!(
        std::fs::read_to_string(settings(0)).unwrap(),
        r#"{"awaySummaryEnabled":true}"#
    );
    let missing = [environment(4)];
    let read_only = permissions::initialize_claude_recaps(&missing, &authorization, true).await;
    assert_eq!(read_only[0]["code"], 403);
    assert!(!settings(4).exists());
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: true,
            ..RemoteAccessSettings::default()
        });
    let denied = permissions::initialize_claude_recaps(&missing, &authorization, false).await;
    assert_eq!(denied[0]["code"], 403);
    assert!(!settings(4).exists());
    state.controller.auth.lock().await.devices.clear();
    let revoked = permissions::initialize_claude_recaps(&missing, &authorization, false).await;
    assert_eq!(revoked[0]["code"], 401);
    assert!(!settings(4).exists());
}

#[tokio::test]
async fn claude_recap_http_detection_toggle_conflict_and_revocation_roundtrip() {
    let (directory, state) = login_lock_test_state();
    let root = std::fs::canonicalize(directory.path()).unwrap();
    let config_root = root.join("isolated-claude");
    std::fs::create_dir_all(&config_root).unwrap();
    let text = config_root.to_string_lossy().replace('\\', "/");
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    let home = if cfg!(windows) {
        format!("/mnt/{}/{}", text[..1].to_lowercase(), &text[3..])
    } else {
        text.to_owned()
    };
    let config_path = config_root.join("settings.json");
    std::fs::write(
        &config_path,
        r#"{"model":"gpt-6.1-sol","env":{"FIXTURE_SECRET":"must-not-be-returned"}}"#,
    )
    .unwrap();
    let environment: preferences::Environment = serde_json::from_value(json!({
        "id":"fixture", "label":"fixture", "distribution":"fixture", "user":"fixture",
        "home":home, "claudeExecutable":"/fixture/claude",
        "executables":{"claude":"/fixture/claude"}, "configured":true, "error":null,
        "codexHome":"", "claudeHome":home
    }))
    .unwrap();
    let instance = instances::id("claude", "fixture", "fixture");
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let settings = RemoteAccessSettings {
        enabled: true,
        read_only: false,
        port: listener.local_addr().unwrap().port(),
        ..RemoteAccessSettings::default()
    };
    state.controller.publish_access_policy(&settings);
    let router = web_router(state.controller.clone(), settings.clone());
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let base = format!("http://127.0.0.1:{}", settings.port);
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |path: &str, payload: Value, cookie: &str| {
        client
            .post(format!("{base}{path}"))
            .header("Origin", &base)
            .header("Cookie", cookie)
            .json(&payload)
    };
    let endpoint = "/api/settings/claude-recap";
    let original = std::fs::read(&config_path).unwrap();
    assert_eq!(
        request("/api/settings/environments", json!({}), "")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(std::fs::read(&config_path).unwrap(), original);
    let connected = request("/api/connect", json!({"key":LOGIN_TEST_KEY}), "")
        .send()
        .await
        .unwrap();
    assert_eq!(connected.status(), StatusCode::OK);
    let cookie = connected.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    // 同时识别同一个未配置实例时只允许一次初始化，不能创建重复写入或覆盖其他字段。
    let first = request("/api/settings/environments", json!({"force":true}), &cookie).send();
    let second = request("/api/settings/environments", json!({"force":true}), &cookie).send();
    let (first, second) = tokio::join!(first, second);
    let first = first.unwrap().json::<Value>().await.unwrap();
    let second = second.unwrap().json::<Value>().await.unwrap();
    assert_ne!(
        first["claudeRecapDefaults"][0]["initialized"],
        second["claudeRecapDefaults"][0]["initialized"]
    );
    let read = request(endpoint, json!({"instanceId":instance}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(read["enabled"], false);
    assert_eq!(read["explicit"], true);
    assert!(!read.to_string().contains("must-not-be-returned"));
    let saved = request(endpoint, json!({"instanceId":instance,"operation":"save","enabled":true,"expectedRevision":read["revision"]}), &cookie)
        .send().await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(saved["enabled"], true);
    let chosen = std::fs::read(&config_path).unwrap();
    let detected = request("/api/settings/environments", json!({"force":true}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(detected["claudeRecapDefaults"][0]["initialized"], false);
    assert_eq!(std::fs::read(&config_path).unwrap(), chosen);
    assert_eq!(request(endpoint, json!({"instanceId":instance,"operation":"save","enabled":false,"expectedRevision":read["revision"]}), &cookie)
        .send().await.unwrap().status(), StatusCode::CONFLICT);
    assert_eq!(std::fs::read(&config_path).unwrap(), chosen);
    assert_eq!(
        request(
            endpoint,
            json!({"instanceId":"claude:wsl:unknown"}),
            &cookie
        )
        .send()
        .await
        .unwrap()
        .status(),
        StatusCode::NOT_FOUND
    );
    std::fs::write(&config_path, "{broken").unwrap();
    let invalid = request("/api/settings/environments", json!({}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(invalid["claudeRecapDefaults"][0]["code"], 422);
    assert_eq!(std::fs::read_to_string(&config_path).unwrap(), "{broken");
    std::fs::write(&config_path, r#"{"model":"gpt-6.1-sol"}"#).unwrap();
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            read_only: true,
            ..settings
        });
    let denied = request("/api/settings/environments", json!({}), &cookie)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(denied["claudeRecapDefaults"][0]["code"], 403);
    assert_eq!(
        std::fs::read_to_string(&config_path).unwrap(),
        r#"{"model":"gpt-6.1-sol"}"#
    );
    state.controller.auth.lock().await.devices.clear();
    assert_eq!(
        request(endpoint, json!({"instanceId":instance}), &cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    server.abort();
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要指定测试实例中事先创建的隔离配置；不访问真实用户配置"]
async fn claude_recap_native_wsl_file_preserves_linux_permissions() {
    let root = std::env::var("ELVES_RECAP_TEST_ROOT")
        .expect("请设置 ELVES_RECAP_TEST_ROOT 指向测试实例的隔离配置目录");
    assert!(root.starts_with("/home/elves-test/workspaces/temp/elves-recap-"));
    assert!(!root.split('/').any(|part| part == ".."));
    let inspect = || {
        let output = crate::process::hidden_command("wsl.exe")
            .args([
                "-d", claude::TEST_WSL_DISTRIBUTION, "-u", "elves-test", "--", "python3", "-c",
                "import json,sys;from pathlib import Path;p=Path(sys.argv[1]);s=p.stat();print(json.dumps({'mode':s.st_mode&0o777,'uid':s.st_uid,'gid':s.st_gid}))",
                &format!("{root}/settings.json"),
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let before = inspect();
    assert_eq!(
        before["mode"], 0o600,
        "原生夹具必须从仅本人可读写的权限开始"
    );
    let (directory, mut state) = login_lock_test_state();
    state.settings.read_only = false;
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
    let environment: preferences::Environment = serde_json::from_value(json!({
        "id":"native-recap-test", "label":"test", "distribution":claude::TEST_WSL_DISTRIBUTION, "user":"elves-test",
        "home":"/home/elves-test", "claudeExecutable":"/home/elves-test/.local/bin/claude",
        "executables":{"claude":"/home/elves-test/.local/bin/claude"}, "configured":true, "error":null,
        "codexHome":"", "claudeHome":root
    })).unwrap();
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let instance = instances::id("claude", claude::TEST_WSL_DISTRIBUTION, "elves-test");
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let detected = preferences::environments(
        State(state.clone()),
        headers.clone(),
        Json(json!({"force":true})),
    )
    .await
    .unwrap();
    let detected: Value = serde_json::from_slice(
        &axum::body::to_bytes(detected.into_body(), 64 * 1024)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(
        detected["claudeRecapDefaults"][0].get("error").is_none(),
        "{detected}"
    );
    assert_eq!(inspect(), before);
    for enabled in [true, false] {
        let read = permissions::claude_recap_settings(
            State(state.clone()),
            headers.clone(),
            Json(json!({"instanceId":instance})),
        )
        .await
        .unwrap();
        let read: Value = serde_json::from_slice(
            &axum::body::to_bytes(read.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        let saved = permissions::claude_recap_settings(State(state.clone()), headers.clone(), Json(json!({
            "instanceId":instance,"operation":"save","enabled":enabled,"expectedRevision":read["revision"]
        }))).await.unwrap();
        let saved: Value = serde_json::from_slice(
            &axum::body::to_bytes(saved.into_body(), 16 * 1024)
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(saved["enabled"], enabled);
        assert_eq!(inspect(), before, "原生 Linux 文件的权限和所有者必须保留");
    }
}

#[tokio::test]
async fn login_client_identity_reuses_cookie_and_never_revives_revoked_device() {
    async fn attempt(state: &WebState, client: Option<&str>, cookie: &str) -> (String, String) {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Windows identical-UA"),
        );
        if !cookie.is_empty() {
            headers.insert(header::COOKIE, HeaderValue::from_str(cookie).unwrap());
        }
        let response = connect(
            State(state.clone()),
            ConnectInfo("192.0.2.1:1000".parse().unwrap()),
            Extension(RequestTrustContext::default()),
            headers,
            Json(json!({"key":LOGIN_TEST_KEY,"clientId":client})),
        )
        .await
        .unwrap();
        let cookie = login_cookie(&response);
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
        let device = state.controller.authorize(&headers).await.unwrap();
        (device.id, cookie)
    }
    let (_directory, state) = login_lock_test_state();
    let client = uuid::Uuid::new_v4().to_string();
    let (id, legacy_cookie) = attempt(&state, None, "").await;
    let (migrated, cookie) = attempt(&state, Some(&client), &legacy_cookie).await;
    assert_eq!(migrated, id);
    assert_eq!(cookie, legacy_cookie, "有效 Cookie 迁移不使其他标签页失效");
    let (reused, cookie) = attempt(&state, Some(&client), "").await;
    assert_eq!(reused, id);
    assert_eq!(state.controller.auth.lock().await.devices.len(), 1);
    let (other, _) = attempt(&state, Some(&uuid::Uuid::new_v4().to_string()), "").await;
    assert_ne!(other, id, "相同 UA 和 IP 的不同客户端不能合并");
    state
        .controller
        .admin("revoke", json!({"deviceId":id}))
        .await
        .unwrap();
    let (renewed, _) = attempt(&state, Some(&client), "").await;
    assert_ne!(renewed, id);
    let mut old = HeaderMap::new();
    old.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
    assert!(state.controller.authorize(&old).await.is_none());
    {
        let mut auth = state.controller.auth.lock().await;
        let template = auth.devices[0].clone();
        while auth.devices.len() < MAX_DEVICES {
            let mut filler = template.clone();
            filler.id = uuid::Uuid::new_v4().to_string();
            filler.token_hash = hash(&filler.id);
            filler.client_id_hash.clear();
            auth.devices.push(filler);
        }
    }
    assert_eq!(
        attempt(&state, Some(&client), "").await.0,
        renewed,
        "满额时仍允许同端复用"
    );
    assert_eq!(
        state.controller.auth.lock().await.devices.len(),
        MAX_DEVICES
    );
    let headers = HeaderMap::new();
    let failure = connect(
        State(state.clone()),
        ConnectInfo("192.0.2.1:1000".parse().unwrap()),
        Extension(RequestTrustContext::default()),
        headers,
        Json(json!({"key":LOGIN_TEST_KEY,"clientId":uuid::Uuid::new_v4().to_string()})),
    )
    .await
    .unwrap_err();
    assert_eq!(failure.status_code(), 409);
    assert_eq!(device_name(&HeaderMap::new(), true), "Android App");
}

#[tokio::test]
async fn login_lock_is_global_at_four_failures_and_skips_non_key_errors() {
    let (directory, state) = login_lock_test_state();
    assert_eq!(
        login_lock_attempt(&state, "short", "192.0.2.1:1000")
            .await
            .unwrap_err()
            .code,
        400
    );
    state.controller.running.store(false, Ordering::SeqCst);
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .code,
        503
    );
    state.controller.running.store(true, Ordering::SeqCst);
    let busy = state
        .controller
        .key_checks
        .clone()
        .acquire_many_owned(4)
        .await
        .unwrap();
    assert_eq!(
        login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
            .await
            .unwrap_err()
            .code,
        429
    );
    drop(busy);
    assert_eq!(login_failure_count(directory.path()), 0);
    for (index, peer) in [
        "192.0.2.1:1000",
        "192.0.2.2:2000",
        "[2001:db8::1]:3000",
        "198.51.100.1:4000",
    ]
    .into_iter()
    .enumerate()
    {
        let error = login_lock_attempt(&state, "wrong-login-key", peer)
            .await
            .unwrap_err();
        assert_eq!(error.status_code(), if index == 3 { 423 } else { 401 });
        assert!(
            error
                .into_response()
                .headers()
                .get(header::SET_COOKIE)
                .is_none()
        );
        assert_eq!(login_failure_count(directory.path()), index as u64 + 1);
        assert_eq!(
            login_status(State(state.clone())).await.unwrap().0["loginLocked"],
            index == 3
        );
    }
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "203.0.113.5:5000")
            .await
            .unwrap_err()
            .code,
        423
    );
    assert_eq!(login_failure_count(directory.path()), 4);
    assert!(state.controller.auth.lock().await.devices.is_empty());
}

#[tokio::test]
async fn login_lock_success_resets_counter_and_preserves_existing_device() {
    let (directory, state) = login_lock_test_state();
    let mut authorization_events = state.controller.events.subscribe();
    for _ in 0..3 {
        assert_eq!(
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
                .await
                .unwrap_err()
                .code,
            401
        );
    }
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let cookie = login_cookie(&response);
    assert_eq!(login_failure_count(directory.path()), 0);
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
    for index in 0..4 {
        let error = login_lock_attempt(&state, "wrong-login-key", "192.0.2.2:2000")
            .await
            .unwrap_err();
        assert_eq!(error.status_code(), if index == 3 { 423 } else { 401 });
        assert!(state.controller.authorize(&headers).await.is_some());
    }
    assert!(authorization_events.try_recv().is_err());
    let status = state.controller.admin_status(&state.settings).await;
    assert_eq!(status["loginLocked"], true);
    assert_eq!(status["devices"].as_array().unwrap().len(), 1);

    configure_access_key(directory.path(), "rotated-login-key").unwrap();
    assert!(state.controller.authorize(&headers).await.is_none());
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .code,
        401
    );
    assert!(
        login_lock_attempt(&state, "rotated-login-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_survives_restart_settings_reads_and_saving_same_key() {
    let (directory, state) = login_lock_test_state();
    for _ in 0..3 {
        let _ = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await;
    }
    let restarted = reopened_login_lock_state(directory.path());
    assert_eq!(login_failure_count(directory.path()), 3);
    assert_eq!(
        login_lock_attempt(&restarted, "wrong-login-key", "192.0.2.2:2000")
            .await
            .unwrap_err()
            .code,
        423
    );
    let key_id = restarted
        .controller
        .auth
        .lock()
        .await
        .access_key
        .as_ref()
        .unwrap()
        .id
        .clone();
    let settings_store = SettingsStore::new(directory.path().join("settings.json"));
    let mut settings = settings_store.load().unwrap();
    settings.remote_access.read_only = true;
    settings_store.save(&settings).unwrap();
    restarted.controller.reconcile(settings.remote_access).await;
    restarted
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: true,
            ..RemoteAccessSettings::default()
        });
    restarted.controller.running.store(true, Ordering::SeqCst);
    let _unsaved_candidate = random_token();
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    for _ in 0..2 {
        let status = access_credentials_status(directory.path()).unwrap();
        assert_eq!(status["loginLocked"], true);
        assert_eq!(
            login_status(State(restarted.clone())).await.unwrap().0["loginLocked"],
            true
        );
    }
    let restarted_again = reopened_login_lock_state(directory.path());
    assert_eq!(
        restarted_again
            .controller
            .auth
            .lock()
            .await
            .access_key
            .as_ref()
            .unwrap()
            .id,
        key_id
    );
    assert_eq!(login_failure_count(directory.path()), 4);
    assert_eq!(
        login_lock_attempt(&restarted_again, LOGIN_TEST_KEY, "203.0.113.1:3000")
            .await
            .unwrap_err()
            .code,
        423
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert_eq!(
        login_status(State(restarted_again.clone()))
            .await
            .unwrap()
            .0["loginLocked"],
        false
    );
    assert_ne!(
        restarted_again
            .controller
            .auth
            .lock()
            .await
            .access_key
            .as_ref()
            .unwrap()
            .id,
        key_id
    );
    assert!(
        login_lock_attempt(&restarted_again, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_write_failure_is_durable_and_does_not_revoke_devices() {
    let (directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    for _ in 0..3 {
        let _ = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await;
    }
    let blocked_temp = crate::settings::block_atomic_writes_for_tests(
        &directory.path().join("remote-access-key.json"),
    );
    let error = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
        .await
        .unwrap_err();
    assert_eq!(error.status_code(), 503);
    assert!(
        error
            .into_response()
            .headers()
            .get(header::SET_COOKIE)
            .is_none()
    );
    assert_eq!(login_failure_count(directory.path()), 3);
    assert!(state.controller.authorize(&headers).await.is_some());
    let restarted = reopened_login_lock_state(directory.path());
    assert_eq!(
        login_lock_attempt(&restarted, LOGIN_TEST_KEY, "192.0.2.2:2000")
            .await
            .unwrap_err()
            .code,
        423
    );
    assert!(restarted.controller.authorize(&headers).await.is_some());
    assert!(configure_access_key(directory.path(), "new-isolated-key").is_err());
    assert_eq!(
        access_credentials_status(directory.path()).unwrap()["loginLocked"],
        true
    );
    drop(blocked_temp);
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    assert_eq!(
        access_credentials_status(directory.path()).unwrap()["loginLocked"],
        true
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert_eq!(
        login_status(State(restarted.clone())).await.unwrap().0["loginLocked"],
        false
    );
}

#[tokio::test]
async fn login_lock_corrupt_counter_refuses_new_authorization_until_key_rotation() {
    let (directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let path = directory.path().join("remote-access-key.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    stored["login_failures"] = json!(5);
    crate::settings::atomic_write(&path, &serde_json::to_vec(&stored).unwrap()).unwrap();
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .code,
        423
    );
    assert_eq!(
        login_status(State(state.clone())).await.unwrap().0["loginLocked"],
        true
    );
    let restarted = reopened_login_lock_state(directory.path());
    assert!(restarted.controller.authorize(&headers).await.is_some());
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    assert_eq!(
        login_status(State(restarted)).await.unwrap().0["loginLocked"],
        true
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert!(
        login_lock_attempt(&state, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_concurrent_failures_block_late_success_and_stale_rotation_results() {
    let (directory, state) = login_lock_test_state();
    let snapshot = state
        .controller
        .auth
        .lock()
        .await
        .access_key
        .clone()
        .unwrap();
    let verified = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let late_success = {
        let state = state.clone();
        let key = snapshot.clone();
        let verified = verified.clone();
        let release = release.clone();
        tokio::spawn(async move {
            let checked_key = key.clone();
            let valid = tokio::task::spawn_blocking(move || checked_key.verify(LOGIN_TEST_KEY))
                .await
                .unwrap();
            verified.notify_one();
            release.notified().await;
            complete_login(
                state,
                key,
                valid,
                HeaderMap::new(),
                RequestTrustContext::default(),
                LoginClient::default(),
            )
            .await
        })
    };
    verified.notified().await;
    let mut failures = tokio::task::JoinSet::new();
    for _ in 0..4 {
        let state = state.clone();
        failures.spawn(async move {
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
                .await
                .unwrap_err()
                .code
        });
    }
    let mut codes = Vec::new();
    while let Some(result) = failures.join_next().await {
        codes.push(result.unwrap());
    }
    codes.sort_unstable();
    assert_eq!(codes, vec![401, 401, 401, 423]);
    release.notify_one();
    assert_eq!(late_success.await.unwrap().unwrap_err().code, 423);
    assert!(state.controller.auth.lock().await.devices.is_empty());
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    for valid in [false, true] {
        assert_eq!(
            complete_login(
                state.clone(),
                snapshot.clone(),
                valid,
                HeaderMap::new(),
                RequestTrustContext::default(),
                LoginClient::default()
            )
            .await
            .unwrap_err()
            .code,
            401
        );
        assert_eq!(login_failure_count(directory.path()), 0);
    }
    assert!(
        login_lock_attempt(&state, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_cancelled_request_still_records_completed_key_verification() {
    let (directory, state) = login_lock_test_state();
    let request = {
        let state = state.clone();
        tokio::spawn(async move {
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.controller.key_checks.available_permits() == 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    request.abort();
    let _ = request.await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while login_failure_count(directory.path()) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(login_failure_count(directory.path()), 1);
}

#[tokio::test]
async fn login_lock_public_routes_report_lock_without_secrets_or_new_cookie() {
    let (_directory, mut state) = login_lock_test_state();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    state.settings.port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{}", state.settings.port);
    let router = web_router(state.controller.clone(), state.settings);
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("{base_url}/api/login-status"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"ok":true,"loginLocked":false})
    );
    let authorized_response = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":LOGIN_TEST_KEY}))
        .send()
        .await
        .unwrap();
    assert_eq!(authorized_response.status(), reqwest::StatusCode::OK);
    let existing_cookie = authorized_response.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    for index in 0..5 {
        let response = client
            .post(format!("{base_url}/api/connect"))
            .header(reqwest::header::ORIGIN, &base_url)
            .json(&json!({"key":if index == 4 { LOGIN_TEST_KEY } else { "wrong-login-key" }}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            if index >= 3 { 423 } else { 401 }
        );
        assert!(
            response
                .headers()
                .get(reqwest::header::SET_COOKIE)
                .is_none()
        );
    }
    let status: Value = client
        .get(format!("{base_url}/api/login-status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"ok":true,"loginLocked":true}));
    assert_eq!(
        client
            .get(format!("{base_url}/api/session"))
            .header(reqwest::header::COOKIE, existing_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::OK
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn ngrok_switch_preserves_web_listener_and_authorization() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..Default::default()
    };
    controller.reconcile(settings.clone()).await;
    let generation = controller.primary.generation.load(Ordering::SeqCst);
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .post(format!("{base}/api/connect"))
        .header(reqwest::header::ORIGIN, &base)
        .json(&json!({"key": LOGIN_TEST_KEY}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let cookie = response.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let mut channel_events = controller.events.subscribe();
    let mut revision = 0;
    for enabled in [true, false] {
        settings.ngrok_enabled = enabled;
        controller.reconcile(settings.clone()).await;
        let event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = channel_events.recv().await.unwrap();
                // 同一事件总线还包含会话通知；验证通道事件，不能假定它恰好排在第一条。
                if event["method"] == "remote/channelsChanged" { break event; }
            }
        }).await.unwrap();
        assert_eq!(event["method"], "remote/channelsChanged");
        assert_eq!(event["params"]["secondaryEnabled"], enabled);
        assert_eq!(event["channelEpoch"], controller.channels.epoch);
        assert!(event["params"]["revision"].as_u64().unwrap() > revision);
        revision = event["params"]["revision"].as_u64().unwrap();
        assert_eq!(
            controller.primary.generation.load(Ordering::SeqCst),
            generation
        );
        assert_eq!(
            controller.live.lock().await.settings.as_ref(),
            Some(&settings)
        );
        let response = client
            .get(format!("{base}/api/session"))
            .header(reqwest::header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
    }
    controller.reconcile(RemoteAccessSettings::default()).await;
    drop(directory);
}

#[tokio::test]
async fn missing_credentials_allow_listener_but_reject_session_access() {
    let state_dir = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    };
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };

    controller.reconcile(settings.clone()).await;
    let status = controller.admin_status(&settings).await;
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let root_status = client
        .get(format!("{base_url}/"))
        .send()
        .await
        .unwrap()
        .status();
    let connect_response = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":"a".repeat(32)}))
        .send()
        .await
        .unwrap();
    let connect_status = connect_response.status();
    let connect_body: Value = connect_response.json().await.unwrap();
    let session_status = client
        .get(format!("{base_url}/api/session"))
        .send()
        .await
        .unwrap()
        .status();
    controller.reconcile(RemoteAccessSettings::default()).await;

    assert_eq!(status["running"], true);
    assert_eq!(status["accessKeyConfigured"], false);
    assert!(status["error"].is_null());
    assert_eq!(root_status, reqwest::StatusCode::OK);
    assert_eq!(connect_status, reqwest::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(connect_body["message"], "本机尚未设置访问密钥");
    assert_eq!(session_status, reqwest::StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn short_keys_saved_after_startup_take_effect_without_restart() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    let state_dir = tempfile::Builder::new()
        .prefix("remote-key-test-")
        .tempdir_in(temp_root)
        .unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };
    controller.reconcile(settings).await;
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let first_key = "firstkey";
    let second_key = "next-key9";

    assert!(configure_access_key(state_dir.path(), "short!!").is_err());
    assert!(!state_dir.path().join("remote-access-key.json").exists());
    let short_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":"short!!"}))
        .send()
        .await
        .unwrap();
    assert_eq!(short_login.status(), reqwest::StatusCode::BAD_REQUEST);

    configure_access_key(state_dir.path(), first_key).unwrap();
    let credentials = access_credentials_status(state_dir.path()).unwrap();
    assert_eq!(credentials["accessKeyConfigured"], true);
    assert_eq!(credentials["key"], first_key);
    assert!(credentials.get("hash").is_none());
    let stored_key: Value = serde_json::from_slice(
        &std::fs::read(state_dir.path().join("remote-access-key.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(stored_key["value"], first_key);
    assert!(
        stored_key["hash"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    let first_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":first_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(first_login.status(), reqwest::StatusCode::OK);
    let first_cookie = first_login.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let first_session = client
        .get(format!("{base_url}/api/session"))
        .header(reqwest::header::COOKIE, &first_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(first_session.status(), reqwest::StatusCode::OK);

    configure_access_key(state_dir.path(), second_key).unwrap();
    let old_session = client
        .get(format!("{base_url}/api/session"))
        .header(reqwest::header::COOKIE, &first_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(old_session.status(), reqwest::StatusCode::UNAUTHORIZED);
    let old_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":first_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(old_login.status(), reqwest::StatusCode::UNAUTHORIZED);
    let new_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":second_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(new_login.status(), reqwest::StatusCode::OK);
    controller.reconcile(RemoteAccessSettings::default()).await;
}

#[test]
fn app_resource_version_is_stable_and_changes_with_resource_content() {
    let first_assets = HashMap::from([
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"first"),
        ),
    ]);
    let reordered_assets = HashMap::from([
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"first"),
        ),
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
    ]);
    let changed_assets = HashMap::from([
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"changed"),
        ),
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
    ]);

    let first = build_app_resources_manifest(&first_assets, false);
    let reordered = build_app_resources_manifest(&reordered_assets, false);
    let changed = build_app_resources_manifest(&changed_assets, false);

    assert_eq!(first.version, reordered.version);
    assert_ne!(first.version, changed.version);
    assert_eq!(first.files[0].path, "/a.js");
    assert_eq!(first.files[1].path, "/b.js");
    assert_eq!(first.schema_version, 1);
    assert_eq!(first.min_shell_version, 1);
    assert_eq!(first.version.len(), 64);
    assert!(
        first
            .version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
}

#[tokio::test]
async fn app_resource_manifest_matches_public_routes_and_preserves_api_boundary() {
    let state_dir = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };
    controller.reconcile(settings).await;

    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let manifest_response = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(manifest_response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        manifest_response
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-cache")
    );
    let manifest_etag = manifest_response
        .headers()
        .get(reqwest::header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let manifest: Value = manifest_response.json().await.unwrap();
    let manifest_version = manifest["version"].as_str().unwrap();
    assert_eq!(manifest["schemaVersion"], 1);
    assert_eq!(manifest["minShellVersion"], 1);
    assert_eq!(manifest_version.len(), 64);
    assert!(
        manifest_version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );

    let files = manifest["files"].as_array().unwrap();
    let paths: Vec<_> = files
        .iter()
        .map(|file| file["path"].as_str().unwrap())
        .collect();
    let mut sorted_paths = paths.clone();
    sorted_paths.sort_unstable();
    assert_eq!(paths, sorted_paths);
    assert!(!paths.contains(&"/app-resources.json"));
    assert!(!paths.contains(&"/cache-recovery.html"));
    assert!(!paths.contains(&"/cache-recovery.js"));
    assert!(!paths.contains(&"/side-thread"));
    assert!(!paths.contains(&PREVIEW_WINDOW_PATH));
    assert!(paths.iter().all(|path| !path.starts_with("/api/")));
    assert!(paths.contains(&"/session-files.js"));
    let desktop_manifest = build_app_resources_manifest(web_assets(), true);
    assert!(!web_assets()
        .keys()
        .any(|path| path.starts_with("/management")));
    assert!(
        desktop_manifest
            .files
            .iter()
            .all(|file| !file.path.starts_with("/management"))
    );
    assert!(
        desktop_manifest
            .files
            .iter()
            .any(|file| file.path == PREVIEW_WINDOW_PATH)
    );
    let legacy_preview = client
        .get(format!("{base_url}{PREVIEW_WINDOW_PATH}"))
        .header(reqwest::header::IF_NONE_MATCH, "*")
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_preview.status(), StatusCode::FORBIDDEN);
    assert_eq!(legacy_preview.headers()[header::CACHE_CONTROL], "no-store");

    let response = client
        .get(format!("{base_url}/"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(response.headers()["x-frame-options"], "DENY");
    assert!(
        response.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'")
    );
    let removed_side_thread = client
        .get(format!("{base_url}/side-thread"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(removed_side_thread.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(removed_side_thread.headers()["x-frame-options"], "DENY");

    for (path, content_type) in [
        ("/cache-recovery.html", "text/html; charset=utf-8"),
        (
            "/cache-recovery.js",
            "application/javascript; charset=utf-8",
        ),
    ] {
        let response = client
            .get(format!("{base_url}{path}"))
            .header(reqwest::header::IF_NONE_MATCH, "*")
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_TYPE],
            content_type
        );
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert!(!response.headers().contains_key(reqwest::header::ETAG));
        assert!(!response.bytes().await.unwrap().is_empty());
    }

    for file in files {
        let path = file["path"].as_str().unwrap();
        let response = client
            .get(format!("{base_url}{path}"))
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK, "{path}");
        assert_eq!(
            response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            file["contentType"].as_str(),
            "{path}"
        );
        let bytes = response.bytes().await.unwrap();
        assert_eq!(bytes.len() as u64, file["size"].as_u64().unwrap(), "{path}");
        assert_eq!(
            format!("{:x}", Sha256::digest(&bytes)),
            file["sha256"].as_str().unwrap(),
            "{path}"
        );
    }

    let repeated_manifest: Value = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(repeated_manifest["version"], manifest["version"]);
    let revalidated_manifest = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .header(reqwest::header::IF_NONE_MATCH, manifest_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(
        revalidated_manifest.status(),
        reqwest::StatusCode::NOT_MODIFIED
    );

    let compressed_asset = client
        .get(format!("{base_url}/app.js"))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(compressed_asset.status(), reqwest::StatusCode::OK);
    assert_eq!(
        compressed_asset
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok()),
        Some("gzip")
    );
    let compressed_etag = compressed_asset
        .headers()
        .get(reqwest::header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let cached_compressed_asset = client
        .get(format!("{base_url}/app.js"))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .header(reqwest::header::IF_NONE_MATCH, compressed_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(
        cached_compressed_asset.status(),
        reqwest::StatusCode::NOT_MODIFIED
    );

    let unauthenticated_api = client
        .get(format!("{base_url}/api/session"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        unauthenticated_api.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauthenticated_api
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );

    let bad_host = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::HOST, "untrusted.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status(), reqwest::StatusCode::FORBIDDEN);
    for path in ["/api/workspace/files", "/api/workspace/file"] {
        let response = client
            .post(format!("{base_url}{path}"))
            .header(reqwest::header::ORIGIN, &base_url)
            .json(&json!({"threadId":"thread-1","path":"README.md"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    }
    let bad_origin = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ORIGIN, "https://untrusted.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

    controller.reconcile(RemoteAccessSettings::default()).await;
}

#[tokio::test]
async fn sse_events_disables_proxy_buffering_and_codex_notify_drains_without_polling_delay() {
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.running.store(true, Ordering::SeqCst);
    controller.harness_connected.store(true, Ordering::SeqCst);
    controller.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "sse-device".into(),
            name: "sse-device".into(),
            token_hash: hash("sse-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }

    // 1) 验证 CodexHarness 投影推入即刻触发 event_notify 且 drain_events 零 RPC 直接排空
    let init = controller.harness.drain_events(0, "").await;
    let epoch = init["epoch"].as_str().unwrap().to_owned();
    let cursor = init["cursor"].as_u64().unwrap();
    let notify = controller.harness.event_notify();
    let waiter = notify.notified();
    tokio::pin!(waiter);
    waiter.as_mut().enable();
    controller
        .harness
        .push_test_event(json!({"method":"item/agentMessage/delta","params":{"delta":"fast"}}))
        .await;
    tokio::time::timeout(Duration::from_millis(50), waiter)
        .await
        .expect("Codex 投影推入事件应微秒级唤醒直推循环");
    let batch = controller.harness.drain_events(cursor, &epoch).await;
    assert_eq!(batch["events"].as_array().unwrap().len(), 1);
    assert_eq!(batch["events"][0]["params"]["delta"], "fast");

    // 2) 验证 /api/events SSE 响应头携带 x-accel-buffering: no
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("http://{address}/api/events"))
        .header("Cookie", format!("{COOKIE_NAME}=sse-cookie-token"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("x-accel-buffering")
            .and_then(|value| value.to_str().ok()),
        Some("no")
    );
    server.abort();
}

#[tokio::test]
async fn ws_read_mux_and_server_timing_work_end_to_end() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.running.store(true, Ordering::SeqCst);
    controller.harness_connected.store(true, Ordering::SeqCst);
    controller.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "ws-rpc-device".into(),
            name: "ws-rpc-device".into(),
            token_hash: hash("ws-rpc-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let cookie = format!("{COOKIE_NAME}=ws-rpc-cookie-token");

    // 1) HTTP 只读接口返回标准 Server-Timing 头（如 /api/read/scheduledMessages）。
    let origin = format!("http://{address}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let http_res = client
        .post(format!("{origin}/api/read/scheduledMessages"))
        .header("Origin", &origin)
        .header("Cookie", &cookie)
        .json(&json!({"threadId": "thread-timing-check"}))
        .send()
        .await
        .unwrap();
    assert_eq!(http_res.status(), reqwest::StatusCode::OK);
    let timing = http_res
        .headers()
        .get("server-timing")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        timing.contains("exec;dur=") && timing.contains("post;dur="),
        "HTTP /api/read/* 须携带 Server-Timing 分段耗时头：{timing}"
    );

    // 2) /api/events/ws 复用通道处理只读 rpc 帧、未知动作返回 404、非桌面端 scheduledTasks 保持 403 边界。
    let mut ws_req = format!("ws://{address}/api/events/ws")
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert("origin", origin.parse().unwrap());
    ws_req.headers_mut().insert("cookie", cookie.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let ready: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    assert_eq!(ready["pingSupported"], true);

    // 轻量应用层 ping/pong 探测：立刻回带同 id 的 remote/pong；500ms 内连续重复 ping 被静默节流且不中断后续 RPC。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "ping", "id": "probe-1" }).to_string().into(),
    ))
    .await
    .unwrap();
    let pong_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(pong_reply["method"], "remote/pong");
    assert_eq!(pong_reply["id"], "probe-1");
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "ping", "id": "probe-throttled" }).to_string().into(),
    ))
    .await
    .unwrap();

    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({
            "type": "rpc",
            "id": "r-ok-1",
            "action": "scheduledMessages",
            "payload": { "threadId": "thread-timing-check" }
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let ok_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ok_reply["method"], "remote/rpcResult");
    assert_eq!(ok_reply["id"], "r-ok-1");
    assert_eq!(ok_reply["status"], 200);
    assert!(ok_reply["serverTiming"].as_str().unwrap_or("").contains("exec;dur="));

    // 桌面专属动作在远程 WS 上仍必须保持 403 边界。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpc", "id": "r-forbid-1", "action": "scheduledTasks", "payload": {} })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let forbid_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(forbid_reply["method"], "remote/rpcResult");
    assert_eq!(forbid_reply["id"], "r-forbid-1");
    assert_eq!(forbid_reply["status"], 403);

    // 不支持的动作返回 404，且 rpcCancel 不得中断连接。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpcCancel", "id": "r-nonexistent" }).to_string().into(),
    ))
    .await
    .unwrap();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpc", "id": "r-404", "action": "doesNotExist", "payload": {} })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let not_found_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(not_found_reply["id"], "r-404");
    assert_eq!(not_found_reply["status"], 404);

    server.abort();
}

#[test]
fn request_host_supports_http2_authority_and_rejects_mismatched_host_header() {
    let mut h1_headers = HeaderMap::new();
    h1_headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    let rel_uri: Uri = "/api/session".parse().unwrap();
    assert_eq!(request_host(&h1_headers, &rel_uri), "127.0.0.1:45223");

    // 纯 HTTP/2 请求无 Host 头，仅有 URI :authority
    let h2_headers = HeaderMap::new();
    let h2_uri: Uri = "https://remote.example.com:8443/api/session".parse().unwrap();
    assert_eq!(request_host(&h2_headers, &h2_uri), "remote.example.com:8443");

    // 同时存在且大小写无关一致时放行
    let mut both_ok = HeaderMap::new();
    both_ok.insert(header::HOST, HeaderValue::from_static("REMOTE.EXAMPLE.COM:8443"));
    assert_eq!(request_host(&both_ok, &h2_uri), "REMOTE.EXAMPLE.COM:8443");

    // Host 与 URI :authority 冲突时必须返回空串以触发 403 防走私
    let mut mismatch = HeaderMap::new();
    mismatch.insert(header::HOST, HeaderValue::from_static("evil.example.com"));
    assert_eq!(request_host(&mismatch, &h2_uri), "");

    // 重复 Host 头（无论第二个是否相同）均须按 RFC 9112 §3.2 / RFC 9113 §8.3.1 拒绝，防 Host 走私
    let mut dup_conflict = HeaderMap::new();
    dup_conflict.append(header::HOST, HeaderValue::from_static("remote.example.com:8443"));
    dup_conflict.append(header::HOST, HeaderValue::from_static("evil.example.com"));
    assert_eq!(request_host(&dup_conflict, &h2_uri), "");

    let mut dup_same = HeaderMap::new();
    dup_same.append(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    dup_same.append(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    assert_eq!(request_host(&dup_same, &rel_uri), "");
    let dup_same_ok_headers = {
        let mut h = HeaderMap::new();
        h.append(header::COOKIE, HeaderValue::from_static("zrok_interstitial=1"));
        h.append(
            header::COOKIE,
            HeaderValue::from_str(&format!("{COOKIE_NAME}=tok-h2-split")).unwrap(),
        );
        h
    };
    assert_eq!(
        cookie_value(&dup_same_ok_headers, COOKIE_NAME),
        Some("tok-h2-split"),
        "HTTP/2 拆分多条 cookie 头时必须能提取排在后面的会话 Cookie"
    );
}

#[test]
fn ws_binary_gzip_framing_thresholds_header_and_wire_cap() {
    use std::io::Read;

    // 1) < 4 KiB 保持明文 Text
    let small = json!({"method": "remote/rpcResult", "id": "s1", "status": 200, "body": {"ok": true}});
    let small_frame = encode_ws_rpc_frame(&small, "s1", true).unwrap();
    assert!(matches!(small_frame, WsOutboundFrame::Text(_)));

    // 2) >= 4 KiB 可压缩 JSON 且 allow_binary_gzip=true 生成 6 字节头二进制 gzip 帧
    let repeat = "elves-harness-json-payload-".repeat(400);
    let medium = json!({
        "method": "remote/rpcResult",
        "id": "m1",
        "status": 200,
        "body": { "ok": true, "text": repeat }
    });
    let plain_medium = serde_json::to_string(&medium).unwrap();
    assert!(plain_medium.len() >= WS_GZIP_THRESHOLD_BYTES);
    let binary_frame = encode_ws_rpc_frame(&medium, "m1", true).unwrap();
    match binary_frame {
        WsOutboundFrame::Binary(bytes) => {
            assert!(bytes.len() > WS_BINARY_GZIP_HEADER_LEN);
            assert!(bytes.len() < plain_medium.len());
            assert_eq!(bytes[0], WS_BINARY_GZIP_MAGIC);
            assert_eq!(bytes[1], WS_BINARY_GZIP_KIND_JSON);
            let declared_len = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) as usize;
            assert_eq!(declared_len, plain_medium.len());
            let mut decoded = String::new();
            flate2::read::GzDecoder::new(&bytes[WS_BINARY_GZIP_HEADER_LEN..])
                .read_to_string(&mut decoded)
                .unwrap();
            assert_eq!(decoded, plain_medium);
        }
        WsOutboundFrame::Text(_) => panic!("4 KiB 以上可压缩 JSON 应编码为二进制 gzip 帧"),
    }

    // 3) 禁用二进制 gzip（或客户端未协商 bin=1）时超过 256 KiB 回 413 引导改走 HTTP
    let over_plain = "a".repeat(MAX_WS_RPC_RESPONSE_BYTES + 1024);
    let large_reply = json!({
        "method": "remote/rpcResult",
        "id": "l1",
        "status": 200,
        "body": { "ok": true, "text": over_plain }
    });
    let disabled_frame = encode_ws_rpc_frame(&large_reply, "l1", false).unwrap();
    match disabled_frame {
        WsOutboundFrame::Text(text) => {
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["status"], 413);
            assert_eq!(parsed["body"]["wsPayloadTooLarge"], true);
        }
        WsOutboundFrame::Binary(_) => panic!("未开启 gzip 时不得发送二进制帧"),
    }
    // 开启 gzip 后高重复 257 KiB JSON 可压缩至数 KiB 成功通过二进制帧发送
    assert!(matches!(
        encode_ws_rpc_frame(&large_reply, "l1", true).unwrap(),
        WsOutboundFrame::Binary(_)
    ));

    // 4) 超过 8 MiB 明文硬上限无论是否压缩一律回 413
    let huge = "x".repeat(MAX_WS_UNCOMPRESSED_BYTES + 128);
    let huge_reply = json!({
        "method": "remote/rpcResult",
        "id": "h1",
        "status": 200,
        "body": { "ok": true, "text": huge }
    });
    match encode_ws_rpc_frame(&huge_reply, "h1", true).unwrap() {
        WsOutboundFrame::Text(text) => {
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["status"], 413);
            assert_eq!(parsed["body"]["wsPayloadTooLarge"], true);
        }
        WsOutboundFrame::Binary(_) => panic!("超过 8 MiB 硬上限不得通过 WS 发送"),
    }
}

#[tokio::test]
async fn http2_prior_knowledge_and_expanded_ws_rpc_enforce_boundaries() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.running.store(true, Ordering::SeqCst);
    controller.harness_connected.store(true, Ordering::SeqCst);
    controller.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "ws-h2-device".into(),
            name: "ws-h2-device".into(),
            token_hash: hash("ws-h2-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let handle = axum_server::Handle::new();
    let mut srv = axum_server::from_tcp(listener).unwrap().handle(handle.clone());
    configure_http_server(&mut srv);
    let server = tokio::spawn(async move {
        let _ = srv
            .serve(router.into_make_service_with_connect_info::<SocketAddr>())
            .await;
    });

    let origin = format!("http://{address}");
    let cookie = format!("{COOKIE_NAME}=ws-h2-cookie-token");

    // 1) 真实 HTTP/2（仅带 :authority 伪头无 Host 头，且按 RFC 9113 §8.2.3 拆分多条 cookie 头）必须返回 200
    use http_body_util::BodyExt;
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http2::handshake(
        hyper_util::rt::TokioExecutor::new(),
        hyper_util::rt::TokioIo::new(stream),
    )
    .await
    .unwrap();
    let h2_conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });
    let h2_req = axum::http::Request::builder()
        .method(axum::http::Method::GET)
        .uri(format!("{origin}/api/settings/shared"))
        .header(header::COOKIE, "zrok_interstitial=1")
        .header(header::COOKIE, &cookie)
        .body(http_body_util::Empty::<axum::body::Bytes>::new())
        .unwrap();
    let h2_res = sender.send_request(h2_req).await.unwrap();
    assert_eq!(h2_res.version(), axum::http::Version::HTTP_2);
    assert_eq!(h2_res.status(), StatusCode::OK);
    let h2_bytes = h2_res.into_body().collect().await.unwrap().to_bytes();
    let h2_body: Value = serde_json::from_slice(&h2_bytes).unwrap();
    assert_eq!(h2_body["ok"], true);
    drop(sender);
    h2_conn_task.abort();

    // 2) WS 协商 ?bin=1 扩展读取 /api/settings/*、拦截写载荷与桌面专属接口
    let mut ws_req = format!("ws://{address}/api/events/ws?bin=1")
        .into_client_request()
        .unwrap();
    ws_req.headers_mut().insert("origin", origin.parse().unwrap());
    ws_req.headers_mut().insert("cookie", cookie.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let first_msg = ws.next().await.unwrap().unwrap();
    assert!(matches!(
        first_msg,
        tokio_tungstenite::tungstenite::Message::Text(_)
            | tokio_tungstenite::tungstenite::Message::Binary(_)
    ));

    async fn recv_rpc_json(
        ws: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Value {
        use std::io::Read;
        let msg = ws.next().await.unwrap().unwrap();
        match msg {
            tokio_tungstenite::tungstenite::Message::Text(text) => {
                serde_json::from_str(&text).unwrap()
            }
            tokio_tungstenite::tungstenite::Message::Binary(bytes) => {
                assert_eq!(bytes[0], WS_BINARY_GZIP_MAGIC);
                assert_eq!(bytes[1], WS_BINARY_GZIP_KIND_JSON);
                let mut decoded = String::new();
                flate2::read::GzDecoder::new(&bytes[WS_BINARY_GZIP_HEADER_LEN..])
                    .read_to_string(&mut decoded)
                    .unwrap();
                serde_json::from_str(&decoded).unwrap()
            }
            other => panic!("unexpected ws frame: {other:?}"),
        }
    }

    // 2a) GET 类只读设置经 WS 返回 200
    for (id, action) in [
        ("set-shared", "settings/shared"),
        ("set-naming", "settings/conversation-naming"),
        ("set-opt", "settings/prompt-optimization"),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": {} })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 200);
        assert_eq!(reply["body"]["ok"], true);
    }

    // 2b) 混合读写设置端点携带写参数经 WS 必须返回 400 拒绝
    for (id, action, payload) in [
        (
            "w-perm",
            "settings/permissions",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
        ),
        (
            "w-inst",
            "settings/instructions",
            json!({"instanceId": "codex:local", "content": "forbid"}),
        ),
        (
            "w-recap",
            "settings/claude-recap",
            json!({"instanceId": "claude:x", "operation": "save", "enabled": true}),
        ),
        (
            "w-inst-set",
            "settings/instance",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
        ),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": payload })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 400, "{action} 写操作经 WS 必须被拒绝");
    }

    // 2c) 桌面专属接口在远程 WS 上必须返回 403
    for (id, action, payload) in [
        (
            "d-api",
            "settings/instance-api",
            json!({"instanceId": "codex:local", "operation": "read"}),
        ),
        (
            "d-openin",
            "workspace/open-in-targets",
            json!({"threadId": "t-1"}),
        ),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": payload })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 403, "{action} 在远程 WS 上必须保持 403");
    }

    handle.shutdown();
    server.abort();
}

#[test]
fn publish_backend_event_attaches_queue_and_history_images_for_claude_and_antigravity() {
    let directory = tempfile::tempdir().unwrap();
    let img_path = directory.path().join("queued-shot.png");
    std::fs::write(
        &img_path,
        [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49,
            0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
            0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44,
            0x41, 0x54, 0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0, 0x1F, 0x00, 0x05, 0x00,
            0x01, 0xFF, 0x89, 0x99, 0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
            0x44, 0xAE, 0x42, 0x60, 0x82,
        ],
    )
    .unwrap();
    let img_str = img_path.to_string_lossy().into_owned();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let mut rx = controller.events.subscribe();

    // 1) Claude 与 Antigravity 的 thread/queue/changed 必须自动登记 queuedMessages 与 queuedEdits 图片。
    for (source, thread_id) in [
        ("claude", "claude-00000000-0000-4000-8000-000000000001"),
        ("antigravity", "antigravity-queue-img-1"),
    ] {
        controller.publish_backend_event(
            source,
            json!({
                "method": "thread/queue/changed",
                "params": {
                    "threadId": thread_id,
                    "queueEpoch": "ep-1",
                    "queueRevision": 1,
                    "queuedMessages": [{
                        "id": "m-1",
                        "text": "带图排队消息",
                        "context": {
                            "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }],
                            "fileAttachments": [{ "kind": "file", "name": "notes.md", "source": "a".repeat(64) }]
                        }
                    }],
                    "queuedEdits": [{
                        "editId": "e-1",
                        "state": "editing",
                        "message": {
                            "id": "m-2",
                            "context": {
                                "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }]
                            }
                        }
                    }]
                }
            }),
        );
        let emitted = rx.try_recv().unwrap();
        let q_img = &emitted["params"]["queuedMessages"][0]["remoteImages"][0];
        assert_eq!(q_img["source"], img_str, "{source} queuedMessages 缺少 remoteImages");
        let url = q_img["url"].as_str().unwrap();
        let id = url.strip_prefix("/api/images/").unwrap();
        assert!(controller.registered_image(id).is_some(), "{source} 图片须已登记到 ImageRegistry");
        assert_eq!(
            emitted["params"]["queuedEdits"][0]["message"]["remoteImages"][0]["source"],
            img_str,
            "{source} queuedEdits.message 缺少 remoteImages"
        );
    }

    // 2) claude/history/updated 嵌套在 /params/thread/queued* 与 /params/turns[*]/items[*] 的图片也要登记。
    controller.publish_backend_event(
        "claude",
        json!({
            "method": "claude/history/updated",
            "params": {
                "threadId": "claude-00000000-0000-4000-8000-000000000002",
                "thread": {
                    "id": "claude-00000000-0000-4000-8000-000000000002",
                    "queuedMessages": [{
                        "id": "m-h1",
                        "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
                    }],
                    "queuedEdits": [{
                        "editId": "e-h1",
                        "message": {
                            "id": "m-h2",
                            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
                        }
                    }]
                },
                "turns": [{
                    "id": "turn-1",
                    "items": [{
                        "id": "u-1",
                        "type": "userMessage",
                        "content": [{ "type": "localImage", "path": img_str }]
                    }]
                }]
            }
        }),
    );
    let history_event = rx.try_recv().unwrap();
    assert_eq!(
        history_event["params"]["thread"]["queuedMessages"][0]["remoteImages"][0]["source"],
        img_str
    );
    assert_eq!(
        history_event["params"]["thread"]["queuedEdits"][0]["message"]["remoteImages"][0]["source"],
        img_str
    );
    assert_eq!(
        history_event["params"]["turns"][0]["items"][0]["remoteImages"][0]["source"],
        img_str
    );

    // 3) Antigravity 入队回执顶层 /queuedMessage 也要登记 remoteImages。
    let mut agy_response = json!({
        "ok": true,
        "queued": true,
        "queuedMessage": {
            "id": "m-agy-1",
            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
        },
        "queuedMessages": [{
            "id": "m-agy-1",
            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
        }]
    });
    controller.attach_response_images(&mut agy_response);
    assert_eq!(agy_response["queuedMessage"]["remoteImages"][0]["source"], img_str);
    assert_eq!(agy_response["queuedMessages"][0]["remoteImages"][0]["source"], img_str);
}

#[test]
fn validate_send_mode_payload_enforces_enum_and_action_boundaries() {
    // 1) 未传或 null 放行（兼容旧客户端与定时消息内部 send）
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "prompt": "hi"})).is_ok());
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": null})).is_ok());

    // 2) 合法枚举在普通 send 中放行
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "queue"})).is_ok());
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "steer"})).is_ok());
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "queue", "queueOnly": true})).is_ok());
    assert!(validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "queue", "goalMode": true})).is_ok());

    // 3) 非普通 send 动作、非法枚举及 steer 与 queueOnly / goalMode 互斥一律 400 拒绝
    assert_eq!(
        validate_send_mode_payload("create", &json!({"prompt": "hi", "sendMode": "steer"})).unwrap_err().code,
        400
    );
    assert_eq!(
        validate_send_mode_payload("editQueued", &json!({"threadId": "t1", "sendMode": "steer"})).unwrap_err().code,
        400
    );
    for bad in [json!(""), json!("direct"), json!("auto"), json!(true), json!(1)] {
        assert_eq!(
            validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": bad})).unwrap_err().code,
            400
        );
    }
    assert_eq!(
        validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "steer", "queueOnly": true})).unwrap_err().code,
        400
    );
    assert_eq!(
        validate_send_mode_payload("send", &json!({"threadId": "t1", "sendMode": "steer", "goalMode": true})).unwrap_err().code,
        400
    );
}
