use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::tempdir;

use crate::blob_codec::{MAX_HYDRATED_BLOB_BYTES, decompress_utf8_with_limit};
use crate::schema::with_savepoint;
use crate::{
    CODEC_GZIP, DEFAULT_DEFER_OUTPUT_BYTES, SCHEMA_VERSION, SessionMeta, SessionStore,
    UpsertTurnOptions, compress_utf8, deferred_stub_blob_id, import_legacy_session_json,
    init_schema, verify_schema,
};

fn make_meta(session_id: &str, mtime: Option<i64>) -> SessionMeta {
    let mut meta = SessionMeta::new(
        session_id,
        "codex",
        "codex:local",
        format!("native-{session_id}"),
        format!("会话 {session_id}"),
        1_700_000_000_000,
        1_700_000_001_000,
    );
    meta.legacy_source_mtime_ms = mtime;
    meta
}

fn make_turn(turn_id: &str, user_text: &str, command_output: &str) -> Value {
    json!({
        "id": turn_id,
        "status": "completed",
        "createdAtMs": 1_700_000_000_500_i64,
        "items": [
            {
                "id": format!("{turn_id}-u"),
                "type": "userMessage",
                "content": [
                    { "type": "text", "text": user_text }
                ]
            },
            {
                "id": format!("{turn_id}-cmd"),
                "type": "commandExecution",
                "status": "completed",
                "aggregatedOutput": command_output
            }
        ]
    })
}

#[test]
fn schema_init_is_idempotent_and_enables_wal_on_disk() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("nested").join("sessions.db");
    let store = SessionStore::open(&db_path).expect("打开磁盘会话库失败");

    verify_schema(store.connection()).expect("首次校验 4 表应通过");

    let journal_mode: String = store
        .connection()
        .query_row("PRAGMA journal_mode;", [], |row| row.get(0))
        .expect("读取 journal_mode 失败");
    assert_eq!(journal_mode.to_ascii_lowercase(), "wal");

    let fk_enabled: i64 = store
        .connection()
        .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
        .expect("读取 foreign_keys 失败");
    assert_eq!(fk_enabled, 1);

    let busy_timeout: i64 = store
        .connection()
        .query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
        .expect("读取 busy_timeout 失败");
    assert_eq!(busy_timeout, 5000);

    // 重复初始化（包括在外部显式事务内嵌套初始化）必须幂等成功。
    init_schema(store.connection()).expect("重复 init_schema 应幂等成功");
    store
        .connection()
        .execute_batch("BEGIN IMMEDIATE;")
        .expect("开启外部事务失败");
    init_schema(store.connection()).expect("外部事务内嵌套 init_schema 应幂等成功");
    store
        .connection()
        .execute_batch("COMMIT;")
        .expect("提交外部事务失败");
    verify_schema(store.connection()).expect("再次校验 4 表应通过");

    // 独立既有连接直接挂载 init_schema 也应无缝通过。
    let raw_conn = Connection::open_in_memory().expect("打开内存连接失败");
    init_schema(&raw_conn).expect("既有连接初始化 schema 失败");
    verify_schema(&raw_conn).expect("既有连接校验 schema 应通过");
}

#[test]
fn defer_output_compresses_hydrates_and_cleans_orphans_on_overwrite() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-defer";
    store
        .upsert_session_meta(&make_meta(sid, None))
        .expect("写入元数据失败");

    // 构造多字节中文超阈值输出（> 4096 字节），覆盖顶层字段与 fileChange.changes[*].diff，
    // 同时验证 userMessage.content 即使超阈值也不会被拆离。
    let big_user_prompt = "用户消息正文".repeat(900);
    assert!(big_user_prompt.len() > DEFAULT_DEFER_OUTPUT_BYTES);
    let big_stdout = format!("第一行中文日志\n{}", "日志片段A-".repeat(700));
    let big_diff = format!("@@ -1,2 +1,2 @@\n{}", "+新增代码行\n".repeat(500));

    let turn_v1 = json!({
        "id": "t-1",
        "status": "completed",
        "items": [
            {
                "id": "u-1",
                "type": "userMessage",
                "content": big_user_prompt
            },
            {
                "id": "cmd-1",
                "type": "commandExecution",
                "status": "completed",
                "stdout": big_stdout,
                "stderr": "短 stderr 不拆离"
            },
            {
                "id": "fc-1",
                "type": "fileChange",
                "status": "completed",
                "changes": [
                    { "path": "src/main.rs", "diff": big_diff }
                ]
            }
        ]
    });

    let receipt_v1 = store
        .upsert_turn(sid, 0, &turn_v1, 1000)
        .expect("首次写入带大输出轮次失败");
    assert!(receipt_v1.has_deferred_output);
    assert_eq!(receipt_v1.deferred_blob_ids.len(), 2);
    assert_eq!(receipt_v1.removed_orphan_blobs, 0);

    // 查回轻量轮次，确认大输出已被替换为规范存根，短输出与 userMessage.content 完整保留。
    let win = store
        .query_turns_around(sid, 0, 0, 0)
        .expect("查询窗口失败");
    assert_eq!(win.turns.len(), 1);
    let stored_items = win.turns[0].payload["items"]
        .as_array()
        .expect("items 应为数组");
    assert_eq!(
        stored_items[0]["content"].as_str(),
        Some(big_user_prompt.as_str()),
        "userMessage.content 不应被拆离"
    );
    assert_eq!(
        stored_items[1]["stderr"].as_str(),
        Some("短 stderr 不拆离"),
        "低于阈值字段不应被拆离"
    );

    let stdout_stub = &stored_items[1]["stdout"];
    assert_eq!(stdout_stub["deferred"], json!(true));
    assert_eq!(stdout_stub["byteLen"], json!(big_stdout.len()));
    assert!(
        stdout_stub["preview"]
            .as_str()
            .is_some_and(|p| p.starts_with("第一行中文日志") && p.ends_with('…'))
    );
    let stdout_blob_id = deferred_stub_blob_id(stdout_stub)
        .expect("应包含 blobId")
        .to_owned();
    let diff_blob_id = deferred_stub_blob_id(&stored_items[2]["changes"][0]["diff"])
        .expect("diff 应包含 blobId")
        .to_owned();

    // 按需解压精准还原原始 UTF-8 内容。
    assert_eq!(
        store
            .hydrate_output(sid, &stdout_blob_id)
            .expect("解压 stdout 失败")
            .as_deref(),
        Some(big_stdout.as_str())
    );
    assert_eq!(
        store
            .hydrate_output(sid, &diff_blob_id)
            .expect("解压 diff 失败")
            .as_deref(),
        Some(big_diff.as_str())
    );

    // 场景 A：仅更新轮次状态并原样传回已有存根对象 -> 不应误删仍在引用的 Blob。
    let mut status_only_update = win.turns[0].payload.clone();
    status_only_update["status"] = json!("interrupted");
    let receipt_status = store
        .upsert_turn(sid, 0, &status_only_update, 1100)
        .expect("状态更新失败");
    assert!(receipt_status.has_deferred_output);
    assert_eq!(receipt_status.deferred_blob_ids.len(), 0);
    assert_eq!(receipt_status.removed_orphan_blobs, 0);
    assert_eq!(
        store
            .hydrate_output(sid, &stdout_blob_id)
            .expect("保留存根后应仍可解压")
            .as_deref(),
        Some(big_stdout.as_str())
    );

    // 场景 B：覆写同一 turn_seq 替换为全新大输出 -> 旧孤儿 Blob 必须被清理，新 Blob 可还原。
    let big_stdout_v2 = "新版输出内容B-".repeat(700);
    let turn_v2 = make_turn("t-1", "改写后的用户提问", &big_stdout_v2);
    let receipt_v2 = store
        .upsert_turn(sid, 0, &turn_v2, 1200)
        .expect("覆写轮次失败");
    assert!(receipt_v2.has_deferred_output);
    assert_eq!(receipt_v2.deferred_blob_ids.len(), 1);
    assert_eq!(receipt_v2.removed_orphan_blobs, 2);
    assert_eq!(
        store
            .hydrate_output(sid, &stdout_blob_id)
            .expect("查询旧 stdout blob 失败"),
        None,
        "旧 stdout 孤儿 Blob 必须被清理"
    );
    assert_eq!(
        store
            .hydrate_output(sid, &diff_blob_id)
            .expect("查询旧 diff blob 失败"),
        None,
        "旧 diff 孤儿 Blob 必须被清理"
    );
    let new_blob_id = &receipt_v2.deferred_blob_ids[0];
    assert_eq!(
        store
            .hydrate_output(sid, new_blob_id)
            .expect("解压新版输出失败")
            .as_deref(),
        Some(big_stdout_v2.as_str())
    );

    // 场景 C：不同轮次拥有完全相同的大输出文本 -> 独立 blob_id，覆盖一轮绝不误伤另一轮。
    let turn_other = make_turn("t-2", "另一轮相同输出", &big_stdout_v2);
    let receipt_other = store
        .upsert_turn(sid, 1, &turn_other, 1300)
        .expect("写入第二轮失败");
    let other_blob_id = &receipt_other.deferred_blob_ids[0];
    assert_ne!(new_blob_id, other_blob_id);

    // 场景 D：将 turn 0 覆写为短输出 -> 仅清理 turn 0 的 Blob，turn 1 完整保留。
    let turn_short = make_turn("t-1", "改写后的用户提问", "ok");
    let receipt_short = store
        .upsert_turn(sid, 0, &turn_short, 1400)
        .expect("覆写短输出失败");
    assert!(!receipt_short.has_deferred_output);
    assert_eq!(receipt_short.removed_orphan_blobs, 1);
    assert_eq!(
        store.hydrate_output(sid, new_blob_id).expect("查询失败"),
        None
    );
    assert_eq!(
        store
            .hydrate_output(sid, other_blob_id)
            .expect("查询 turn 1 blob 失败")
            .as_deref(),
        Some(big_stdout_v2.as_str())
    );

    // 校验 session_meta.turn_count 已自动同步为 2。
    let meta = store
        .get_session_meta(sid)
        .expect("查询元数据失败")
        .expect("元数据应存在");
    assert_eq!(meta.turn_count, 2);
    assert_eq!(meta.updated_at_ms, 1_700_000_001_000);
}

#[test]
fn user_index_and_bidirectional_turn_windows_cover_all_boundaries() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-window";

    // 空会话窗口边界。
    let empty = store
        .query_turns_around(sid, 0, 2, 2)
        .expect("空会话查询失败");
    assert_eq!(empty.anchor_turn_seq, None);
    assert!(empty.turns.is_empty());
    assert!(!empty.has_older);
    assert!(!empty.has_newer);
    assert_eq!(empty.total_turns, 0);
    assert_eq!(
        store
            .query_turns_around_id(sid, "missing", 1, 1)
            .expect("空会话按 id 查询失败"),
        None
    );

    // 写入稀疏序号的 6 轮（0, 10, 20, 30, 40, 50），覆盖首/中/尾/越界/稀疏边界。
    let big_output = "X".repeat(5000);
    for idx in 0..6_i64 {
        let seq = idx * 10;
        let payload = make_turn(
            &format!("turn-{seq}"),
            &format!("第 {idx} 轮   多行\n提问"),
            if idx == 3 { &big_output } else { "short" },
        );
        store
            .upsert_turn(sid, seq, &payload, 2000 + seq)
            .expect("写入轮次失败");
    }

    // 轻用户目录严格按 turn_seq 升序，正确折叠空白并反映 has_deferred_output。
    let index = store.list_user_index(sid).expect("读取轻目录失败");
    assert_eq!(index.len(), 6);
    assert_eq!(index[0].turn_seq, 0);
    assert_eq!(index[0].turn_id, "turn-0");
    assert_eq!(index[0].role, "user");
    assert_eq!(index[0].user_preview, "第 0 轮 多行 提问");
    assert_eq!(index[0].item_count, 2);
    assert!(!index[0].has_deferred_output);
    assert!(index[3].has_deferred_output);

    // 首轮边界。
    let first = store
        .query_turns_around(sid, 0, 2, 2)
        .expect("首轮窗口失败");
    assert_eq!(first.anchor_turn_seq, Some(0));
    assert_eq!(
        first.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
        vec![0, 10, 20]
    );
    assert!(!first.has_older);
    assert!(first.has_newer);
    assert_eq!(first.total_turns, 6);

    // 中间轮边界（精确 before=1, after=2）。
    let mid = store
        .query_turns_around(sid, 20, 1, 2)
        .expect("中间窗口失败");
    assert_eq!(mid.anchor_turn_seq, Some(20));
    assert_eq!(
        mid.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
        vec![10, 20, 30, 40]
    );
    assert!(mid.has_older);
    assert!(mid.has_newer);

    // 仅锚点单条（before=0, after=0）仍精确探测两侧游标。
    let single = store
        .query_turns_around(sid, 30, 0, 0)
        .expect("单条窗口失败");
    assert_eq!(
        single.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
        vec![30]
    );
    assert!(single.has_older);
    assert!(single.has_newer);
    assert!(single.turns[0].has_deferred_output);

    // 尾轮边界。
    let last = store
        .query_turns_around(sid, 50, 2, 2)
        .expect("尾轮窗口失败");
    assert_eq!(last.anchor_turn_seq, Some(50));
    assert_eq!(
        last.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
        vec![30, 40, 50]
    );
    assert!(last.has_older);
    assert!(!last.has_newer);

    // 越界与稀疏中间值定位。
    let too_large = store
        .query_turns_around(sid, i64::MAX, 1, 1)
        .expect("超大越界查询失败");
    assert_eq!(too_large.anchor_turn_seq, Some(50));
    assert_eq!(
        too_large
            .turns
            .iter()
            .map(|t| t.turn_seq)
            .collect::<Vec<_>>(),
        vec![40, 50]
    );
    assert!(too_large.has_older);
    assert!(!too_large.has_newer);

    let too_small = store
        .query_turns_around(sid, -99, 1, 1)
        .expect("负越界查询失败");
    assert_eq!(too_small.anchor_turn_seq, Some(0));
    assert_eq!(
        too_small
            .turns
            .iter()
            .map(|t| t.turn_seq)
            .collect::<Vec<_>>(),
        vec![0, 10]
    );
    assert!(!too_small.has_older);
    assert!(too_small.has_newer);

    let sparse_gap = store
        .query_turns_around(sid, 25, 1, 1)
        .expect("稀疏中间查询失败");
    assert_eq!(sparse_gap.anchor_turn_seq, Some(20));
    assert_eq!(
        sparse_gap
            .turns
            .iter()
            .map(|t| t.turn_seq)
            .collect::<Vec<_>>(),
        vec![10, 20, 30]
    );

    // 按 turn_id 定位存在与不存在。
    let by_id = store
        .query_turns_around_id(sid, "turn-30", 1, 1)
        .expect("按 turn_id 查询失败")
        .expect("turn-30 应命中");
    assert_eq!(by_id.anchor_turn_seq, Some(30));
    assert_eq!(
        by_id.turns.iter().map(|t| t.turn_seq).collect::<Vec<_>>(),
        vec![20, 30, 40]
    );
    assert_eq!(
        store
            .query_turns_around_id(sid, "turn-not-found", 1, 1)
            .expect("查询不存在 turn_id 失败"),
        None
    );
}

#[test]
fn delete_session_cascades_all_four_tables_without_touching_other_sessions() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let big = "Z".repeat(5000);

    for sid in ["sess-a", "sess-b"] {
        store
            .upsert_session_meta(&make_meta(sid, None))
            .expect("写入 meta 失败");
        store
            .upsert_turn(sid, 0, &make_turn("t-0", "你好", &big), 3000)
            .expect("写入 turn 失败");
    }

    let report = store.delete_session("sess-a").expect("级联删除失败");
    assert!(report.deleted_any());
    assert_eq!(report.deleted_meta, 1);
    assert_eq!(report.deleted_turn_index, 1);
    assert_eq!(report.deleted_turns, 1);
    assert_eq!(report.deleted_item_outputs, 1);

    // 验证 sess-a 在全部 4 张表均清零。
    assert_eq!(
        store.get_session_meta("sess-a").expect("查询 meta 失败"),
        None
    );
    assert!(
        store
            .list_user_index("sess-a")
            .expect("查询索引失败")
            .is_empty()
    );
    assert_eq!(
        store
            .query_turns_around("sess-a", 0, 5, 5)
            .expect("查询窗口失败")
            .total_turns,
        0
    );
    let remaining_blobs_a: i64 = store
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM session_item_outputs WHERE session_id = 'sess-a'",
            [],
            |row| row.get(0),
        )
        .expect("统计 sess-a blob 失败");
    assert_eq!(remaining_blobs_a, 0);

    // 验证 sess-b 完好无损。
    assert!(
        store
            .get_session_meta("sess-b")
            .expect("查询 sess-b meta 失败")
            .is_some()
    );
    assert_eq!(
        store
            .list_user_index("sess-b")
            .expect("查询 sess-b 索引失败")
            .len(),
        1
    );
}

#[test]
fn legacy_import_migrates_all_tables_and_is_idempotent_by_mtime() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "claude-legacy-1";
    let huge_output = "legacy-command-output-".repeat(300);
    assert!(huge_output.len() > DEFAULT_DEFER_OUTPUT_BYTES);

    let legacy_json = json!({
        "model": "claude-sonnet-4-5",
        "turns": [
            {
                "id": "legacy-t0",
                "status": "completed",
                "items": [
                    { "id": "u0", "type": "userMessage", "content": "帮我检查日志" },
                    { "id": "c0", "type": "commandExecution", "output": huge_output }
                ]
            },
            {
                "id": "legacy-t1",
                "status": "completed",
                "items": [
                    { "id": "u1", "type": "userMessage", "content": "继续总结" }
                ]
            },
            {
                "_metricsRetired": true,
                "_metricsRequests": {
                    "retired-req-2": {
                        "inputTokens": 300,
                        "outputTokens": 100,
                        "totalTokens": 400
                    }
                }
            }
        ]
    });

    let meta_v1 = make_meta(sid, Some(1_700_000_010_000));
    let first_report = import_legacy_session_json(store.connection(), &meta_v1, &legacy_json)
        .expect("首次旧 JSON 导入失败");
    assert!(!first_report.skipped);
    assert_eq!(first_report.imported_turns, 2);
    assert_eq!(first_report.deferred_blobs, 1);

    // 校验 4 表数据均已正确落盘，`_metricsRetired` 哨兵不入活跃轮次，大输出压入 session_item_outputs 并可还原。
    let stored_meta = store
        .get_session_meta(sid)
        .expect("查询 meta 失败")
        .expect("meta 应存在");
    assert_eq!(stored_meta.turn_count, 2);
    assert_eq!(stored_meta.schema_version, SCHEMA_VERSION);
    assert_eq!(stored_meta.legacy_source_mtime_ms, Some(1_700_000_010_000));

    let win = store
        .query_turns_around(sid, 0, 0, 2)
        .expect("查询导入轮次失败");
    assert_eq!(win.turns.len(), 2);
    let blob_id = deferred_stub_blob_id(&win.turns[0].payload["items"][1]["output"])
        .expect("导入的大输出应已拆离为存根");
    assert_eq!(
        store
            .hydrate_output(sid, blob_id)
            .expect("还原导入大输出失败")
            .as_deref(),
        Some(huge_output.as_str())
    );

    // 相同 legacy_source_mtime_ms 重复导入 -> 快速跳过，幂等零写。
    let second_report = import_legacy_session_json(store.connection(), &meta_v1, &legacy_json)
        .expect("重复导入失败");
    assert!(second_report.skipped);
    assert_eq!(second_report.imported_turns, 0);

    // mtime 更新且旧文件缩短为 1 轮 -> 重新导入并清理尾部多余旧轮与旧大输出。
    let meta_v2 = make_meta(sid, Some(1_700_000_020_000));
    let shrunk_legacy = json!([
        {
            "id": "legacy-t0-new",
            "status": "completed",
            "items": [
                { "id": "u0", "type": "userMessage", "content": "缩容后的单轮" }
            ]
        }
    ]);
    let third_report = import_legacy_session_json(store.connection(), &meta_v2, &shrunk_legacy)
        .expect("mtime 变化重导失败");
    assert!(!third_report.skipped);
    assert_eq!(third_report.imported_turns, 1);
    assert_eq!(store.list_user_index(sid).expect("索引失败").len(), 1);
    assert_eq!(
        store.hydrate_output(sid, blob_id).expect("查旧 blob 失败"),
        None,
        "重导后旧轮大输出应已清理"
    );

    // 批量多轮导入（60 轮）在跳过中间 COUNT(*) 后循环末一次性精准回写 turn_count。
    let batch_sid = "batch-import-60-turns";
    let batch_turns: Vec<Value> = (0..60_i64)
        .map(|seq| {
            json!({
                "id": format!("bt-{seq}"),
                "status": "completed",
                "items": [{ "id": format!("bu-{seq}"), "type": "userMessage", "content": format!("第 {seq} 轮") }]
            })
        })
        .collect();
    let batch_report = import_legacy_session_json(
        store.connection(),
        &make_meta(batch_sid, Some(1_700_000_050_000)),
        &json!({ "turns": batch_turns }),
    )
    .expect("批量导入 60 轮失败");
    assert_eq!(batch_report.imported_turns, 60);
    let batch_meta = store
        .get_session_meta(batch_sid)
        .expect("读取批量元数据失败")
        .expect("批量元数据应存在");
    assert_eq!(batch_meta.turn_count, 60);

    // 自定义阈值选项接口烟测。
    let opts = UpsertTurnOptions::new(4000).with_defer_threshold(16);
    let custom_receipt = store
        .upsert_turn_with_options(
            sid,
            0,
            &make_turn("t-custom", "短", "0123456789abcdefX"),
            &opts,
        )
        .expect("自定义阈值写入失败");
    assert!(custom_receipt.has_deferred_output);
}

#[test]
fn hydrate_output_and_decompress_reject_gzip_bomb_and_mismatched_raw_bytes() {
    // 1. 直接验证 decompress_utf8_with_limit：高压缩比 gzip 炸弹在超过上限时立即拒绝。
    let bomb_raw = "A".repeat(4096);
    let bomb_compressed = compress_utf8(&bomb_raw).expect("压缩测试炸弹失败");
    assert!(
        bomb_compressed.len() < 128,
        "高重复文本 gzip 压缩体积应远小于原体积"
    );
    let bomb_err = decompress_utf8_with_limit(CODEC_GZIP, &bomb_compressed, 128)
        .expect_err("超过安全上限的 gzip 炸弹必须被拒绝");
    assert!(
        bomb_err.to_string().contains("超过安全上限"),
        "错误信息应明确指出超出安全上限，实际：{bomb_err}"
    );
    // 精确等于上限时合法通过。
    let exact_ok = decompress_utf8_with_limit(CODEC_GZIP, &bomb_compressed, bomb_raw.len())
        .expect("刚好等于上限的合法数据应允许解压");
    assert_eq!(exact_ok, bomb_raw);

    // 多字节 UTF-8 文本在上限处恰好截断半个字符时，也应优先报“超过安全上限”而非误报非法 UTF-8。
    let utf8_raw = "中文炸弹测试".repeat(30);
    let utf8_compressed = compress_utf8(&utf8_raw).expect("压缩中文测试数据失败");
    let utf8_err = decompress_utf8_with_limit(CODEC_GZIP, &utf8_compressed, 10)
        .expect_err("超限多字节 UTF-8 数据必须被拒绝");
    assert!(utf8_err.to_string().contains("超过安全上限"));

    // 2. 验证 hydrate_output 对损坏 raw_bytes 元数据的全部防御边界。
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-corrupt-blob";
    let big_output = "B".repeat(5000);
    let receipt = store
        .upsert_turn(sid, 0, &make_turn("t-0", "输出检查", &big_output), 1000)
        .expect("写入带大输出轮次失败");
    let blob_id = receipt.deferred_blob_ids[0].clone();

    // 2a. 篡改 raw_bytes 小于实际解压长度（模拟小 raw_bytes 伪装大压缩炸弹）。
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET raw_bytes = ?1 WHERE session_id = ?2 AND blob_id = ?3",
            params![64_i64, sid, blob_id],
        )
        .expect("篡改 raw_bytes=64 失败");
    assert!(
        store.hydrate_output(sid, &blob_id).is_err(),
        "实际解压字节数超出记录 raw_bytes 时必须拒绝"
    );

    // 2b. 篡改 raw_bytes 大于实际解压长度（数据截断/元数据不一致）。
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET raw_bytes = ?1 WHERE session_id = ?2 AND blob_id = ?3",
            params![9999_i64, sid, blob_id],
        )
        .expect("篡改 raw_bytes=9999 失败");
    assert!(
        store.hydrate_output(sid, &blob_id).is_err(),
        "实际解压字节数小于记录 raw_bytes 时必须拒绝"
    );

    // 2c. 篡改 raw_bytes 超过 MAX_HYDRATED_BLOB_BYTES。
    let over_limit = i64::try_from(MAX_HYDRATED_BLOB_BYTES).expect("转换上限失败") + 1;
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET raw_bytes = ?1 WHERE session_id = ?2 AND blob_id = ?3",
            params![over_limit, sid, blob_id],
        )
        .expect("篡改 raw_bytes 超上限失败");
    assert!(
        store.hydrate_output(sid, &blob_id).is_err(),
        "raw_bytes 超出 MAX_HYDRATED_BLOB_BYTES 时必须拒绝"
    );

    // 2d. 篡改 raw_bytes 为负值。
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET raw_bytes = -1 WHERE session_id = ?1 AND blob_id = ?2",
            params![sid, blob_id],
        )
        .expect("篡改 raw_bytes=-1 失败");
    assert!(
        store.hydrate_output(sid, &blob_id).is_err(),
        "负值 raw_bytes 必须拒绝"
    );

    // 恢复正确 raw_bytes 后应正常补水还原。
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET raw_bytes = ?1 WHERE session_id = ?2 AND blob_id = ?3",
            params![
                i64::try_from(big_output.len()).expect("长度转换失败"),
                sid,
                blob_id
            ],
        )
        .expect("恢复 raw_bytes 失败");
    assert_eq!(
        store
            .hydrate_output(sid, &blob_id)
            .expect("恢复后补水失败")
            .as_deref(),
        Some(big_output.as_str())
    );
}

#[test]
fn with_savepoint_recovers_connection_after_body_error_and_release_failure() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let conn = store.connection();
    assert!(conn.is_autocommit(), "初始连接应处于 autocommit 状态");

    // 1. 回调体失败：事务自动回滚并释放保存点，连接保持干净可用。
    let body_err: anyhow::Result<()> = with_savepoint(conn, "sp_body_fail", |tx| {
        tx.execute(
            "INSERT INTO session_meta (
                session_id, backend, instance_id, native_id, title,
                created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms, schema_version
            ) VALUES ('sp-rollback-sess', 'codex', 'i', 'n', 't', 1, 1, 0, NULL, 1)",
            [],
        )?;
        anyhow::bail!("模拟保存点内部错误");
    });
    assert!(body_err.is_err());
    assert!(
        conn.is_autocommit(),
        "回调体报错回滚后连接必须恢复 autocommit，不得残留未关闭保存点"
    );
    assert_eq!(
        store
            .get_session_meta("sp-rollback-sess")
            .expect("查询回滚结果失败"),
        None
    );

    // 2. 利用 DEFERRABLE INITIALLY DEFERRED 外键违例精准触发 `RELEASE SAVEPOINT` 失败：
    //    回调体返回 Ok(())，仅在 `RELEASE SAVEPOINT` 提交时触发外键错误。
    conn.execute_batch(
        "CREATE TABLE sp_fk_parent (id INTEGER PRIMARY KEY);
         CREATE TABLE sp_fk_child (
             parent_id INTEGER NOT NULL REFERENCES sp_fk_parent(id) DEFERRABLE INITIALLY DEFERRED
         );",
    )
    .expect("创建延迟外键测试表失败");

    let release_err = with_savepoint(conn, "sp_release_fail", |tx| {
        tx.execute("INSERT INTO sp_fk_child (parent_id) VALUES (999)", [])?;
        Ok(())
    });
    assert!(
        release_err.is_err(),
        "延迟外键违例应在 RELEASE SAVEPOINT 阶段触发错误"
    );
    assert!(
        conn.is_autocommit(),
        "RELEASE SAVEPOINT 失败后必须经 ROLLBACK TO + RELEASE 彻底清理悬挂保存点"
    );
    let leaked_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM sp_fk_child", [], |row| row.get(0))
        .expect("统计脏行失败");
    assert_eq!(leaked_rows, 0, "RELEASE 失败触发的回滚必须清除脏行");

    // 3. 验证同一连接在经历上述两次异常后，后续保存点事务与常规读写完全不受污染。
    with_savepoint(conn, "sp_followup_ok", |tx| {
        tx.execute("INSERT INTO sp_fk_parent (id) VALUES (1)", [])?;
        tx.execute("INSERT INTO sp_fk_child (parent_id) VALUES (1)", [])?;
        Ok(())
    })
    .expect("恢复后的后续保存点事务必须正常提交");
    assert!(conn.is_autocommit());
    let committed_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM sp_fk_child", [], |row| row.get(0))
        .expect("统计提交行失败");
    assert_eq!(committed_rows, 1);

    let receipt = store
        .upsert_turn(
            "sess-after-sp",
            0,
            &make_turn("t-ok", "恢复后写入", "ok"),
            5000,
        )
        .expect("恢复后的 upsert_turn 必须正常执行");
    assert_eq!(receipt.turn_id, "t-ok");
}

#[test]
fn query_turns_around_uses_wal_readonly_snapshot_and_handles_nested_tx() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("wal-snapshot.db");
    let writer = SessionStore::open(&db_path).expect("打开写库失败");
    let sid = "sess-wal-snap";

    writer
        .upsert_session_meta(&make_meta(sid, None))
        .expect("写入 meta 失败");
    for seq in 0..4_i64 {
        writer
            .upsert_turn(
                sid,
                seq,
                &make_turn(&format!("t-{seq}"), &format!("提问 {seq}"), "ok"),
                1_700_000_000_000 + seq * 1000,
            )
            .expect("写入轮次失败");
    }

    let reader = Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .expect("打开独立只读连接失败");
    reader
        .execute_batch("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;")
        .expect("配置只读连接失败");

    // 1. 独立只读连接上直接执行 query_turns_around / query_turns_around_id，退出后必须自动释放事务恢复 autocommit。
    let win = crate::query_turns_around(&reader, sid, 1, 1, 1).expect("只读窗口查询失败");
    assert!(reader.is_autocommit(), "只读快照查询结束后必须释放事务");
    assert_eq!(win.total_turns, 4);
    assert_eq!(win.anchor_turn_seq, Some(1));
    assert!(!win.has_older);
    assert!(win.has_newer);

    let win_by_id = crate::query_turns_around_id(&reader, sid, "t-2", 1, 1)
        .expect("按 id 只读查询失败")
        .expect("t-2 应命中");
    assert!(
        reader.is_autocommit(),
        "按 id 只读快照查询结束后必须释放事务"
    );
    assert_eq!(win_by_id.total_turns, 4);
    assert_eq!(win_by_id.anchor_turn_seq, Some(2));
    assert!(win_by_id.has_older);
    assert!(!win_by_id.has_newer);

    // 2. 在外层显式只读快照事务中嵌套调用：即使写连接并发删除了整会话，同一 WAL 快照仍能读取一致窗口，不报错不撕裂。
    reader
        .execute_batch("BEGIN DEFERRED;")
        .expect("开启外层只读事务失败");
    let snap_before =
        crate::query_turns_around(&reader, sid, 2, 1, 1).expect("外层事务内首查应复用快照");
    assert_eq!(snap_before.total_turns, 4);
    // 写连接并发彻底删除该会话。
    writer.delete_session(sid).expect("并发删除会话失败");
    let snap_after_delete = crate::query_turns_around_id(&reader, sid, "t-2", 1, 1)
        .expect("同一 WAL 只读快照下并发删除后仍应读到一致旧快照")
        .expect("旧快照中 t-2 仍可见");
    assert_eq!(snap_after_delete.total_turns, 4);
    assert_eq!(snap_after_delete.turns.len(), 3);
    reader
        .execute_batch("ROLLBACK;")
        .expect("释放外层只读事务失败");
    assert!(reader.is_autocommit());

    // 3. 释放旧快照后再次查询已删空会话：必须干净返回空窗口 / None，绝不返回 Err。
    let empty_win = crate::query_turns_around(&reader, sid, 2, 1, 1)
        .expect("已删空会话查询必须干净返回空窗口而非报错");
    assert_eq!(empty_win.total_turns, 0);
    assert_eq!(empty_win.anchor_turn_seq, None);
    assert!(empty_win.turns.is_empty());
    assert!(!empty_win.has_older);
    assert!(!empty_win.has_newer);
    assert_eq!(
        crate::query_turns_around_id(&reader, sid, "t-2", 1, 1)
            .expect("已删空会话按 id 查询应返回 Ok(None)"),
        None
    );
}

#[test]
fn update_existing_session_meta_preserves_counts_and_skips_missing() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-meta-update";

    // 未导入会话调用 update_existing_session_meta 必须返回 Ok(false) 且绝不插入空壳。
    let missing_meta = make_meta(sid, None);
    assert!(
        !store
            .update_existing_session_meta(&missing_meta)
            .expect("更新不存在会话失败"),
        "未入库会话不得插入空壳 session_meta"
    );
    assert_eq!(store.get_session_meta(sid).expect("查询 meta 失败"), None);

    // 导入 2 轮会话后，仅更新 title / native_id / updated_at_ms，必须保留 turn_count=2 与 legacy_source_mtime_ms。
    let mut initial_meta = make_meta(sid, Some(1_700_000_005_000));
    initial_meta.title = "原始标题".into();
    initial_meta.updated_at_ms = 1_700_000_010_000;
    let payload = json!({
        "turns": [
            make_turn("t0", "问题一", "ok"),
            make_turn("t1", "问题二", "ok")
        ]
    });
    store
        .import_legacy_session_json(&initial_meta, &payload)
        .expect("导入失败");

    let mut renamed = SessionMeta::new(
        sid,
        "codex",
        "codex:wsl",
        "native-rebound-id",
        "重命名后的新标题",
        1_700_000_000_000,
        1_700_000_020_000,
    );
    // 故意留 turn_count=0 和 legacy_source_mtime_ms=None，验证绝不覆写库中既有值。
    assert!(
        store
            .update_existing_session_meta(&renamed)
            .expect("更新已有会话元数据失败")
    );
    let stored = store
        .get_session_meta(sid)
        .expect("查询更新后 meta 失败")
        .expect("meta 应存在");
    assert_eq!(stored.title, "重命名后的新标题");
    assert_eq!(stored.native_id, "native-rebound-id");
    assert_eq!(stored.instance_id, "codex:wsl");
    assert_eq!(stored.updated_at_ms, 1_700_000_020_000);
    assert_eq!(stored.turn_count, 2, "必须保留既有 turn_count");
    assert_eq!(
        stored.legacy_source_mtime_ms,
        Some(1_700_000_005_000),
        "必须保留既有 legacy_source_mtime_ms"
    );

    // 较旧的 updated_at_ms 不应倒退时间戳。
    renamed.updated_at_ms = 1_700_000_015_000;
    renamed.title = "再次改名".into();
    assert!(
        store
            .update_existing_session_meta(&renamed)
            .expect("再次更新失败")
    );
    let stored_again = store
        .get_session_meta(sid)
        .expect("查询 meta 失败")
        .expect("meta 应存在");
    assert_eq!(stored_again.title, "再次改名");
    assert_eq!(stored_again.updated_at_ms, 1_700_000_020_000);
}

#[test]
fn incremental_sync_writes_only_dirty_last_turn_and_dedups_existing_blobs() {
    use crate::{
        IncrementalTurnPatch, build_user_index_from_turns, find_deferred_output_in_turns,
        query_turns_around_from_turns,
    };

    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("r01-incremental.db");
    let store = SessionStore::open(&db_path).expect("打开会话库失败");
    let sid = "claude-00000000-0000-4000-8000-000000000101";

    let mut turns: Vec<Value> = (0..20usize)
        .map(|i| {
            let big = format!("turn-{i}-stdout-").repeat(400);
            json!({
                "id": format!("t-{i}"),
                "status": "completed",
                "createdAtMs": 1_700_000_000_000_i64 + (i as i64) * 1000,
                "items": [
                    {
                        "id": format!("u-{i}"),
                        "type": "userMessage",
                        "content": [{ "type": "text", "text": format!("用户第 {i} 轮提问") }]
                    },
                    {
                        "id": format!("cmd-{i}-0"),
                        "type": "commandExecution",
                        "status": "completed",
                        "aggregatedOutput": big
                    }
                ]
            })
        })
        .collect();

    // 1) 首次建库写入 20 轮，每轮 1 个大输出 -> written_turns=20, compression_calls=20, written_blobs=20
    let meta_v1 = make_meta(sid, None).with_content_generation(1);
    let initial_dirty: Vec<(i64, &Value)> = turns
        .iter()
        .enumerate()
        .map(|(idx, t)| (idx as i64, t))
        .collect();
    let patch_v1 = IncrementalTurnPatch {
        total_active_turns: turns.len(),
        dirty_turns: initial_dirty,
    };
    let rep_v1 = store
        .sync_turns_incremental(&meta_v1, &patch_v1)
        .expect("首次建库失败");
    assert_eq!(rep_v1.written_turns, 20);
    assert_eq!(rep_v1.compression_calls, 20);
    assert_eq!(rep_v1.written_blobs, 20);
    assert_eq!(rep_v1.skipped_existing_blobs, 0);
    assert_eq!(rep_v1.content_generation, 1);

    // 2) 只修改最后一轮（第 19 轮）文本，未新增大输出（既有大输出保持不变）：
    //    写库轮次数必须为 1，压缩调用次数必须为 0，复用跳过既有大输出 1 次。
    turns[19]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "a-19", "type": "agentMessage", "text": "修订后的简短回复" }));
    let mut meta_v2 = make_meta(sid, None).with_content_generation(2);
    meta_v2.updated_at_ms = 1_700_000_030_000;
    let patch_v2 = IncrementalTurnPatch {
        total_active_turns: turns.len(),
        dirty_turns: vec![(19, &turns[19])],
    };
    let rep_v2 = store
        .sync_turns_incremental(&meta_v2, &patch_v2)
        .expect("增量同步未新增大输出失败");
    assert_eq!(rep_v2.written_turns, 1, "只改最后一轮时写库轮次数必须为 1");
    assert_eq!(
        rep_v2.compression_calls, 0,
        "未新增大输出时既有 blob_id 不得重新压缩"
    );
    assert_eq!(
        rep_v2.written_blobs, 0,
        "未新增大输出时既有 blob_id 不得重新写入"
    );
    assert_eq!(rep_v2.skipped_existing_blobs, 1);
    assert_eq!(rep_v2.content_generation, 2);

    // 3) 只修改最后一轮并新增 2 个大输出（原有 1 个大输出仍保持不变）：
    //    写库轮次数必须为 1，压缩调用次数必须严格等于该轮新增的大输出数 2。
    let extra_1 = "last-turn-extra-output-A-".repeat(300);
    let extra_2 = "last-turn-extra-output-B-".repeat(320);
    turns[19]["items"].as_array_mut().unwrap().push(json!({
        "id": "cmd-19-extra-1",
        "type": "commandExecution",
        "status": "completed",
        "aggregatedOutput": extra_1
    }));
    turns[19]["items"].as_array_mut().unwrap().push(json!({
        "id": "cmd-19-extra-2",
        "type": "commandExecution",
        "status": "completed",
        "aggregatedOutput": extra_2
    }));
    let mut meta_v3 = make_meta(sid, None).with_content_generation(3);
    meta_v3.updated_at_ms = 1_700_000_040_000;
    let patch_v3 = IncrementalTurnPatch {
        total_active_turns: turns.len(),
        dirty_turns: vec![(19, &turns[19])],
    };
    let rep_v3 = store
        .sync_turns_incremental(&meta_v3, &patch_v3)
        .expect("增量同步新增 2 个大输出失败");
    assert_eq!(rep_v3.written_turns, 1, "只改最后一轮时写库轮次数必须为 1");
    assert_eq!(
        rep_v3.compression_calls, 2,
        "压缩调用次数必须严格等于该轮新增的大输出数 2"
    );
    assert_eq!(rep_v3.written_blobs, 2);
    assert_eq!(rep_v3.skipped_existing_blobs, 1);
    assert_eq!(rep_v3.content_generation, 3);
    assert_eq!(
        store
            .get_session_meta(sid)
            .expect("读取元数据失败")
            .expect("元数据应存在")
            .content_generation,
        3
    );
    assert_eq!(store.get_max_content_generation().unwrap(), 3);

    // 4) 核验纯内存直读与 SQLite 查询口径逐字段一致（含大输出 blobId 与原文定位）
    let db_index = store.list_user_index(sid).unwrap();
    let mem_index = build_user_index_from_turns(
        sid,
        &turns,
        meta_v3.updated_at_ms,
        DEFAULT_DEFER_OUTPUT_BYTES,
    );
    assert_eq!(mem_index, db_index);

    let db_win = store.query_turns_around(sid, 19, 2, 0).unwrap();
    let mem_win = query_turns_around_from_turns(
        sid,
        &turns,
        Some(19),
        None,
        2,
        0,
        meta_v3.updated_at_ms,
        DEFAULT_DEFER_OUTPUT_BYTES,
    )
    .unwrap();
    assert_eq!(mem_win.anchor_turn_seq, db_win.anchor_turn_seq);
    assert_eq!(mem_win.has_older, db_win.has_older);
    assert_eq!(mem_win.has_newer, db_win.has_newer);
    assert_eq!(mem_win.total_turns, db_win.total_turns);
    assert_eq!(mem_win.turns.len(), db_win.turns.len());
    for (mem_t, db_t) in mem_win.turns.iter().zip(db_win.turns.iter()) {
        assert_eq!(mem_t.turn_seq, db_t.turn_seq);
        assert_eq!(mem_t.turn_id, db_t.turn_id);
        assert_eq!(mem_t.payload, db_t.payload);
        assert_eq!(mem_t.has_deferred_output, db_t.has_deferred_output);
    }

    let last_items = db_win.turns.last().unwrap().payload["items"]
        .as_array()
        .unwrap();
    let extra_1_blob_id = deferred_stub_blob_id(&last_items[3]["aggregatedOutput"])
        .expect("新增大输出 1 应已拆离为存根");
    let extra_2_blob_id = deferred_stub_blob_id(&last_items[4]["aggregatedOutput"])
        .expect("新增大输出 2 应已拆离为存根");
    assert_eq!(
        store
            .hydrate_output(sid, extra_1_blob_id)
            .unwrap()
            .as_deref(),
        Some(extra_1.as_str())
    );
    assert_eq!(
        find_deferred_output_in_turns(&turns, extra_2_blob_id, DEFAULT_DEFER_OUTPUT_BYTES)
            .as_deref(),
        Some(extra_2.as_str())
    );

    // 5) 模拟回退截断至 15 轮：必须清理尾部 5 轮并同步更新 session_meta.turn_count。
    turns.truncate(15);
    let mut meta_v4 = make_meta(sid, None).with_content_generation(4);
    meta_v4.updated_at_ms = 1_700_000_050_000;
    let patch_v4 = IncrementalTurnPatch {
        total_active_turns: turns.len(),
        dirty_turns: Vec::new(),
    };
    let rep_v4 = store
        .sync_turns_incremental(&meta_v4, &patch_v4)
        .expect("回退截断同步失败");
    assert_eq!(rep_v4.written_turns, 0);
    assert_eq!(rep_v4.pruned_turns, 5);
    assert_eq!(store.list_user_index(sid).unwrap().len(), 15);
    assert_eq!(store.get_session_meta(sid).unwrap().unwrap().turn_count, 15);
}

#[test]
fn init_schema_idempotently_migrates_legacy_session_meta_missing_content_generation() {
    let conn = Connection::open_in_memory().expect("创建内存连接失败");
    // 模拟未含 content_generation 列的既有老库 session_meta，验证升级零损迁移。
    conn.execute_batch(
        "CREATE TABLE session_meta (
            session_id TEXT PRIMARY KEY,
            backend TEXT NOT NULL,
            instance_id TEXT NOT NULL,
            native_id TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            turn_count INTEGER NOT NULL,
            legacy_source_mtime_ms INTEGER,
            schema_version INTEGER NOT NULL
        );
        INSERT INTO session_meta VALUES (
            'legacy-s1', 'claude', 'claude:local', 'n1', '老库会话', 1000, 2000, 3, NULL, 1
        );",
    )
    .expect("构造旧表失败");

    init_schema(&conn).expect("幂等迁移补齐列失败");
    verify_schema(&conn).expect("迁移后校验应通过");

    let meta = crate::get_session_meta(&conn, "legacy-s1")
        .expect("读取老会话失败")
        .expect("老会话应完整保留");
    assert_eq!(meta.title, "老库会话");
    assert_eq!(meta.turn_count, 3);
    assert_eq!(meta.content_generation, 0);
}

#[test]
fn init_schema_drops_retired_session_token_ledger_table_and_preserves_four_tables() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("legacy-with-ledger.db");
    let big_output = "preserved-output-".repeat(400);

    // 1) 先用新库写入完整 4 表数据（含大输出 Blob），再手工建出已退役的 session_token_ledger 孤表模拟老版本库。
    let blob_id = {
        let store = SessionStore::open(&db_path).expect("初始化测试库失败");
        let sid = "sess-preserve-4-tables";
        store
            .upsert_session_meta(&make_meta(sid, Some(1_700_000_005_000)))
            .expect("写入元数据失败");
        let receipt = store
            .upsert_turn(sid, 0, &make_turn("t-0", "老库保留提问", &big_output), 1000)
            .expect("写入轮次失败");
        store
            .connection()
            .execute_batch(
                "CREATE TABLE session_token_ledger (
                    session_id TEXT NOT NULL,
                    entry_id TEXT NOT NULL,
                    total_tokens INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (session_id, entry_id)
                );
                INSERT INTO session_token_ledger VALUES ('sess-preserve-4-tables', 'old-req-1', 1234);",
            )
            .expect("构造旧版 session_token_ledger 失败");
        receipt.deferred_blob_ids[0].clone()
    };

    // 2) 重新打开会话库触发 init_schema：应幂等清理 session_token_ledger 并完整保留 4 张核心表数据。
    let reopened = SessionStore::open(&db_path).expect("重开迁移库失败");
    verify_schema(reopened.connection()).expect("迁移后 4 表校验应通过");
    let ledger_exists: i64 = reopened
        .connection()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'session_token_ledger'",
            [],
            |row| row.get(0),
        )
        .expect("查询 sqlite_master 失败");
    assert_eq!(
        ledger_exists, 0,
        "init_schema 必须幂等清理已退役的 session_token_ledger 表"
    );

    let sid = "sess-preserve-4-tables";
    let meta = reopened
        .get_session_meta(sid)
        .expect("查询元数据失败")
        .expect("原有 session_meta 必须完好保留");
    assert_eq!(meta.turn_count, 1);
    assert_eq!(meta.legacy_source_mtime_ms, Some(1_700_000_005_000));
    let idx = reopened.list_user_index(sid).expect("查询轻目录失败");
    assert_eq!(idx.len(), 1);
    assert_eq!(idx[0].user_preview, "老库保留提问");
    assert_eq!(
        reopened
            .hydrate_output(sid, &blob_id)
            .expect("补水大输出失败")
            .as_deref(),
        Some(big_output.as_str()),
        "原有大输出 Blob 必须完好保留"
    );
}

#[test]
fn query_history_page_returns_snapshot_turns_turn_ids_and_latest_plan() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-r02-history-page";
    store
        .upsert_session_meta(&make_meta(sid, None))
        .expect("写入元数据失败");

    let big = "P".repeat(5000);
    for seq in 0..5_i64 {
        let mut turn = make_turn(
            &format!("ht-{seq}"),
            &format!("第 {seq} 轮"),
            if seq % 2 == 0 { &big } else { "short" },
        );
        if seq == 1 {
            turn["plan"] = json!([{ "id": "p1", "subject": "步骤一", "status": "completed" }]);
        } else if seq == 3 {
            // 显式空清单同样必须作为最新快照命中，绝不回退到 seq=1。
            turn["plan"] = json!([]);
        }
        store
            .upsert_turn(sid, seq, &turn, 1_700_000_000_000 + seq * 1000)
            .expect("写入轮次失败");
    }

    let first_page =
        crate::query_history_page(store.connection(), sid, None, 2, true).expect("首屏查询失败");
    assert!(!first_page.cursor_out_of_range);
    assert_eq!(
        first_page.turn_ids,
        vec!["ht-0", "ht-1", "ht-2", "ht-3", "ht-4"]
    );
    assert_eq!(first_page.start_index, 3);
    assert_eq!(first_page.end_index, 5);
    assert_eq!(
        first_page
            .turns_desc
            .iter()
            .map(|t| t.turn_id.as_str())
            .collect::<Vec<_>>(),
        vec!["ht-4", "ht-3"]
    );
    assert!(first_page.turns_desc[0].has_deferred_output);
    assert_eq!(first_page.latest_plan, Some(json!([])));

    let second_page = crate::query_history_page(store.connection(), sid, Some(3), 10, false)
        .expect("更早分页失败");
    assert!(!second_page.cursor_out_of_range);
    assert_eq!(second_page.start_index, 0);
    assert_eq!(second_page.end_index, 3);
    assert_eq!(
        second_page
            .turns_desc
            .iter()
            .map(|t| t.turn_id.as_str())
            .collect::<Vec<_>>(),
        vec!["ht-2", "ht-1", "ht-0"]
    );
    assert_eq!(second_page.latest_plan, None);

    let oob = crate::query_history_page(store.connection(), sid, Some(99), 2, false)
        .expect("越界游标查询失败");
    assert!(oob.cursor_out_of_range);
    assert!(oob.turns_desc.is_empty());
}

#[test]
fn r02_phase_b_wal_crash_recovery_preserves_hydrated_turns_after_aborted_write() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("r02-crash-recovery.db");
    let sid = "sess-r02-crash";
    let big_0 = "A".repeat(8192);
    let big_1 = "B".repeat(8192);
    let big_diff = format!("@@ -1 +1 @@\n{}", "+added\n".repeat(900));
    let mut t0 = make_turn("c-0", "已提交第一轮", &big_0);
    t0["items"].as_array_mut().unwrap().push(json!({
        "id": "fc-0",
        "type": "fileChange",
        "status": "completed",
        "changes": [{ "path": "src/main.rs", "diff": big_diff }]
    }));
    let t1 = make_turn("c-1", "已提交第二轮", &big_1);

    {
        let store = SessionStore::open(&db_path).expect("打开写库失败");
        assert_eq!(
            store
                .load_session_turns_hydrated(sid)
                .expect("查询缺失会话失败"),
            None,
            "未导入的会话应返回 None 以允许调用方惰性导入旧 JSON"
        );
        // 禁用自动 checkpoint，模拟进程在写入 WAL 后尚未 checkpoint 即崩溃的真实场景。
        store
            .connection()
            .execute_batch("PRAGMA wal_autocheckpoint = 0;")
            .expect("关闭自动 checkpoint 失败");
        store
            .upsert_session_meta(&make_meta(sid, None))
            .expect("写元数据失败");
        store
            .upsert_turn(sid, 0, &t0, 1_700_000_000_000)
            .expect("提交轮 0 失败");
        store
            .upsert_turn(sid, 1, &t1, 1_700_000_001_000)
            .expect("提交轮 1 失败");

        // 模拟第 3 轮写入中途发生崩溃/事务中止：显式开启写事务、写入半截行与损坏元数据后不提交直接关闭连接。
        store
            .connection()
            .execute_batch(
                "BEGIN IMMEDIATE;
                 INSERT INTO session_turns (session_id, turn_seq, turn_id, payload_json, updated_at_ms)
                 VALUES ('sess-r02-crash', 2, 'c-2-partial', '{\"id\":\"c-2-partial\"}', 1700000009000);
                 UPDATE session_meta SET title = '半截脏标题', turn_count = 99 WHERE session_id = 'sess-r02-crash';",
            )
            .expect("构造中途未提交事务失败");
        // 不执行 COMMIT，直接 drop 连接模拟进程崩溃退出（WAL 中仅保留前两轮已提交帧）。
    }

    // 模拟重启：全新打开 SessionStore，验证 SQLite WAL 自动回滚未提交写入并完整恢复前两轮与全部大输出 Blob。
    let reopened = SessionStore::open(&db_path).expect("崩溃后重开会话库失败");
    let meta = reopened
        .get_session_meta(sid)
        .expect("读取元数据失败")
        .expect("已提交会话元数据不能丢失");
    assert_eq!(meta.title, format!("会话 {sid}"));
    assert_eq!(meta.turn_count, 2);

    let restored = reopened
        .load_session_turns_hydrated(sid)
        .expect("崩溃恢复补水读取失败")
        .expect("已提交轮次必须完整存在");
    assert_eq!(restored, vec![t0, t1]);
}

#[test]
fn r05_phase_b_splits_internal_meta_column_and_migrates_legacy_db_schema() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("r05-split-meta.db");
    let sid = "sess-r05-split";

    // 1. 构造缺 `internal_meta_json` 列的老版本数据库，验证 SessionStore::open 幂等迁移。
    {
        let raw_conn = Connection::open(&db_path).expect("打开老库失败");
        raw_conn
            .execute_batch(
                "CREATE TABLE session_meta (
                     session_id TEXT PRIMARY KEY,
                     backend TEXT NOT NULL,
                     instance_id TEXT NOT NULL,
                     native_id TEXT NOT NULL,
                     title TEXT NOT NULL,
                     created_at_ms INTEGER NOT NULL,
                     updated_at_ms INTEGER NOT NULL,
                     turn_count INTEGER NOT NULL DEFAULT 0,
                     legacy_source_mtime_ms INTEGER,
                     schema_version INTEGER NOT NULL DEFAULT 1
                 );
                 CREATE TABLE session_turns (
                     session_id TEXT NOT NULL,
                     turn_seq INTEGER NOT NULL,
                     turn_id TEXT NOT NULL,
                     payload_json TEXT NOT NULL,
                     updated_at_ms INTEGER NOT NULL,
                     PRIMARY KEY (session_id, turn_seq)
                 );
                 CREATE TABLE item_blobs (
                     blob_id TEXT PRIMARY KEY,
                     session_id TEXT NOT NULL,
                     turn_id TEXT NOT NULL,
                     item_id TEXT NOT NULL,
                     field_name TEXT NOT NULL,
                     content BLOB NOT NULL,
                     byte_len INTEGER NOT NULL,
                     created_at_ms INTEGER NOT NULL
                 );
                 INSERT INTO session_meta (
                     session_id, backend, instance_id, native_id, title,
                     created_at_ms, updated_at_ms, turn_count, legacy_source_mtime_ms, schema_version
                 ) VALUES ('sess-legacy-row', 'claude', 'inst-1', 'nat-0', '旧行', 1000, 1000, 1, NULL, 1);
                 INSERT INTO session_turns (session_id, turn_seq, turn_id, payload_json, updated_at_ms)
                 VALUES ('sess-legacy-row', 0, 't-legacy', '{\"id\":\"t-legacy\",\"_nativeUserId\":\"nu-0\",\"items\":[]}', 1000);",
            )
            .expect("构造旧版 schema 失败");
    }

    let store = SessionStore::open(&db_path).expect("幂等迁移老库并打开失败");

    // 兼容读老行（internal_meta_json 默认 '{}'，原 payload_json 中的旧键仍平滑读出）
    let legacy_hydrated = store
        .load_session_turns_hydrated("sess-legacy-row")
        .expect("读取迁移老行失败")
        .expect("老行应存在");
    assert_eq!(legacy_hydrated.len(), 1);
    assert_eq!(legacy_hydrated[0]["_nativeUserId"], "nu-0");

    // 2. 写入含三层内部 `_` 键与工具不透明载荷的新轮次，验证物理分列存储。
    let rich_turn = json!({
        "id": "turn-rich-0",
        "status": "completed",
        "_meta": { "protocol": "acp" },
        "_nativeUserId": "native-u-99",
        "_nativeDone": true,
        "_acpUsage": { "inputTokens": 120, "source": "transcript" },
        "items": [
            {
                "id": "u-0",
                "type": "userMessage",
                "_namingPrompt": "纯提问",
                "content": [
                    { "type": "text", "text": "查一下状态" },
                    { "type": "image", "url": "/api/img/9", "_nativePath": "/home/u/a.png" }
                ]
            },
            {
                "id": "tool-0",
                "type": "dynamicToolCall",
                "_acpKind": "execute",
                "result": { "_id": "keep-tool-opaque-key", "ok": true }
            }
        ]
    });
    store
        .upsert_session_meta(&make_meta(sid, None))
        .expect("写入元数据失败");
    store
        .upsert_turn(sid, 0, &rich_turn, 1_700_000_000_000)
        .expect("分列写入轮次失败");

    // 直查底层 SQL：payload_json 必须零私有 `_` 键且保留 `_meta` 与工具载荷 `_id`，internal_meta_json 持有私有状态。
    let (raw_payload_str, raw_meta_str): (String, String) = store
        .connection()
        .query_row(
            "SELECT payload_json, internal_meta_json FROM session_turns WHERE session_id = ?1 AND turn_seq = 0",
            [sid],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("直查 session_turns 列失败");
    let raw_payload: Value =
        serde_json::from_str(&raw_payload_str).expect("解析 payload_json 失败");
    let raw_meta: Value =
        serde_json::from_str(&raw_meta_str).expect("解析 internal_meta_json 失败");
    elves_protocol_types::assert_no_leaked_internal_keys(
        &raw_payload,
        elves_protocol_types::SanitizeProfile::Strict,
    );
    assert_eq!(raw_payload["_meta"]["protocol"], "acp");
    assert_eq!(
        raw_payload["items"][1]["result"]["_id"],
        "keep-tool-opaque-key"
    );
    assert_eq!(raw_meta["turn"]["_nativeUserId"], "native-u-99");
    assert_eq!(raw_meta["items"]["0"]["_namingPrompt"], "纯提问");
    assert_eq!(raw_meta["content"]["0:1"]["_nativePath"], "/home/u/a.png");

    // 3. 验证公开窗口查询 payload 干净，而 into_internal_turn() 与 load_session_turns_hydrated() 100% 无损还原。
    let window = store
        .query_turns_around(sid, 0, 0, 0)
        .expect("窗口查询失败");
    assert_eq!(window.turns.len(), 1);
    elves_protocol_types::assert_no_leaked_internal_keys(
        &window.turns[0].payload,
        elves_protocol_types::SanitizeProfile::Strict,
    );
    let internal_from_window = window
        .turns
        .into_iter()
        .next()
        .unwrap()
        .into_internal_turn();
    assert_eq!(internal_from_window, rich_turn);

    let hydrated = store
        .load_session_turns_hydrated(sid)
        .expect("补水读取失败")
        .expect("应存在新会话");
    assert_eq!(hydrated, vec![rich_turn]);
}

#[test]
fn list_backend_session_recovery_snapshots_returns_latest_turn_per_backend_session() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let claude_a = SessionMeta::new(
        "claude-11111111-1111-4111-8111-111111111111",
        "claude",
        "claude:local",
        "native-cl-a",
        "Claude 恢复会话 A",
        1_700_000_000_000,
        1_700_000_050_000,
    );
    let claude_empty = SessionMeta::new(
        "claude-22222222-2222-4222-8222-222222222222",
        "claude",
        "claude:local",
        "native-cl-empty",
        "空轮次会话",
        1_700_000_001_000,
        1_700_000_002_000,
    );
    let agy_a = SessionMeta::new(
        "antigravity-snap-1",
        "antigravity",
        "antigravity:local",
        "native-agy-a",
        "AGY 恢复会话 A",
        1_700_000_003_000,
        1_700_000_060_000,
    );

    store.upsert_session_meta(&claude_a).unwrap();
    store
        .upsert_turn(
            &claude_a.session_id,
            0,
            &json!({ "id": "t-0", "status": "completed", "items": [] }),
            1_700_000_010_000,
        )
        .unwrap();
    store
        .upsert_turn(
            &claude_a.session_id,
            1,
            &json!({
                "id": "t-1",
                "status": "failed",
                "error": { "message": "upstream 500" },
                "items": []
            }),
            1_700_000_050_000,
        )
        .unwrap();
    store.upsert_session_meta(&claude_empty).unwrap();

    store.upsert_session_meta(&agy_a).unwrap();
    store
        .upsert_turn(
            &agy_a.session_id,
            0,
            &json!({ "id": "agy-t-0", "status": "inProgress", "items": [] }),
            1_700_000_060_000,
        )
        .unwrap();

    let claude_snaps =
        crate::list_backend_session_recovery_snapshots(store.connection(), "claude").unwrap();
    assert_eq!(claude_snaps.len(), 2);
    assert_eq!(claude_snaps[0].meta.session_id, claude_a.session_id);
    assert_eq!(claude_snaps[0].meta.updated_at_ms, 1_700_000_050_000);
    assert_eq!(claude_snaps[0].last_turn_id.as_deref(), Some("t-1"));
    assert_eq!(claude_snaps[0].last_turn_status.as_deref(), Some("failed"));
    let latest_turn = claude_snaps[0]
        .last_turn
        .as_ref()
        .expect("应返回最新轮次快照")
        .as_internal_turn();
    assert_eq!(latest_turn["id"], json!("t-1"));
    assert_eq!(latest_turn["status"], json!("failed"));

    assert_eq!(claude_snaps[1].meta.session_id, claude_empty.session_id);
    assert!(claude_snaps[1].last_turn.is_none());
    assert!(claude_snaps[1].last_turn_status.is_none());

    let agy_snaps =
        crate::list_backend_session_recovery_snapshots(store.connection(), "antigravity").unwrap();
    assert_eq!(agy_snaps.len(), 1);
    assert_eq!(agy_snaps[0].meta.session_id, agy_a.session_id);
    assert_eq!(agy_snaps[0].last_turn_id.as_deref(), Some("agy-t-0"));
    assert_eq!(agy_snaps[0].last_turn_status.as_deref(), Some("inProgress"));
}

#[test]
fn list_backend_session_recovery_index_reads_zero_session_turns_and_single_turn_load_is_lossless() {
    let dir = tempfile::tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("recovery-index.db");
    let store = SessionStore::open(&db_path).expect("打开会话存储失败");

    // 写入 50 个已完结 completed 会话（含超阈值大输出与私有内部元数据）+ 2 个 inProgress + 2 个 failed + 1 个空轮次会话。
    let big_output = "R".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 2048);
    for i in 0..50usize {
        let sid = format!("claude-00000000-0000-4000-8000-{i:012}");
        let meta = SessionMeta::new(
            &sid,
            "claude",
            "claude:local",
            format!("native-done-{i}"),
            format!("已完结会话 {i}"),
            1_700_000_000_000 + i as i64,
            1_700_000_100_000 + i as i64,
        );
        store.upsert_session_meta(&meta).unwrap();
        let turn = json!({
            "id": format!("turn-done-{i}"),
            "status": "completed",
            "_metricsVersion": 4,
            "_metricsRequests": { format!("req-{i}"): { "inputTokens": 100, "outputTokens": 20 } },
            "items": [
                { "id": format!("cmd-{i}"), "type": "commandExecution", "aggregatedOutput": big_output }
            ]
        });
        store
            .upsert_turn(&sid, 0, &turn, 1_700_000_100_000 + i as i64)
            .unwrap();
    }
    for (idx, status) in ["inProgress", "inProgress", "failed", "failed"]
        .into_iter()
        .enumerate()
    {
        let sid = format!("claude-11111111-1111-4111-8111-{idx:012}");
        let meta = SessionMeta::new(
            &sid,
            "claude",
            "claude:local",
            format!("native-special-{idx}"),
            format!("异常态会话 {idx}"),
            1_700_000_200_000 + idx as i64,
            1_700_000_300_000 + idx as i64,
        );
        store.upsert_session_meta(&meta).unwrap();
        let turn = json!({
            "id": format!("turn-special-{idx}"),
            "status": status,
            "_metricsVersion": 2,
            "error": if status == "failed" { json!({"message": "boom"}) } else { Value::Null },
            "items": []
        });
        store
            .upsert_turn(&sid, 0, &turn, 1_700_000_300_000 + idx as i64)
            .unwrap();
    }
    let empty_sid = "claude-22222222-2222-4222-8222-000000000000";
    store
        .upsert_session_meta(&SessionMeta::new(
            empty_sid,
            "claude",
            "claude:local",
            "native-empty",
            "空会话",
            1_700_000_400_000,
            1_700_000_400_000,
        ))
        .unwrap();

    // 1. 主连接验证完整 55 行轻索引。
    let rows = store
        .list_backend_session_recovery_index("claude")
        .expect("轻索引查询失败");
    assert_eq!(rows.len(), 55);
    assert_eq!(
        rows.iter()
            .filter(|r| r.last_turn_status.as_deref() == Some("completed"))
            .count(),
        50
    );
    assert_eq!(
        rows.iter()
            .filter(|r| r.last_turn_status.as_deref() == Some("inProgress"))
            .count(),
        2
    );
    assert_eq!(
        rows.iter()
            .filter(|r| r.last_turn_status.as_deref() == Some("failed"))
            .count(),
        2
    );
    let empty_row = rows
        .iter()
        .find(|r| r.meta.session_id == empty_sid)
        .expect("应包含空轮次会话");
    assert_eq!(empty_row.last_turn_seq, None);
    assert_eq!(empty_row.last_turn_id, None);
    assert_eq!(empty_row.last_turn_status, None);
    assert!(!empty_row.last_turn_has_deferred_output);

    // 2. 物理零读铁证：在独立副本上彻底 DROP TABLE session_turns 后，轻索引查询仍必须 100% 返回全部 55 行。
    let copy_path = dir.path().join("recovery-index-no-turns-table.db");
    store
        .connection()
        .execute(
            "VACUUM INTO ?1",
            rusqlite::params![copy_path.to_string_lossy().as_ref()],
        )
        .expect("VACUUM INTO 导出独立副本失败");
    {
        let dst = rusqlite::Connection::open(&copy_path).unwrap();
        dst.execute_batch(
            "PRAGMA foreign_keys = OFF;
             DROP TABLE session_item_outputs;
             DROP TABLE session_turns;",
        )
        .unwrap();
        let rows_without_turns_table =
            crate::list_backend_session_recovery_index(&dst, "claude").expect(
                "DROP TABLE session_turns 后轻索引查询必须仍能 100% 正常返回，物理证明不读/不 JOIN session_turns",
            );
        assert_eq!(rows_without_turns_table, rows);
    }

    // 3. 单点按需读取保真校验（含 internal_meta 与 has_deferred_output），不存在时返回 Ok(None)。
    let sample_sid = "claude-00000000-0000-4000-8000-000000000007";
    let loaded = store
        .load_session_turn_for_recovery(sample_sid, 0)
        .expect("单点按需读取失败")
        .expect("目标轮次应存在");
    assert_eq!(loaded.turn_id, "turn-done-7");
    assert_eq!(loaded.turn_seq, 0);
    assert!(
        loaded.has_deferred_output,
        "超阈值输出应保留 has_deferred_output=true"
    );
    assert_eq!(loaded.internal_meta["turn"]["_metricsVersion"], json!(4));
    let merged = loaded.into_internal_turn();
    assert_eq!(merged["_metricsVersion"], json!(4));
    assert_eq!(
        merged["_metricsRequests"]["req-7"]["inputTokens"],
        json!(100)
    );

    assert!(
        store
            .load_session_turn_for_recovery(sample_sid, 99)
            .unwrap()
            .is_none(),
        "不存在的 turn_seq 应返回 Ok(None)"
    );
    assert!(
        store
            .load_session_turn_for_recovery("claude-missing", 0)
            .unwrap()
            .is_none(),
        "不存在的 session_id 应返回 Ok(None)"
    );
}

#[test]
fn load_session_turns_unhydrated_skips_session_item_outputs_and_preserves_internal_meta() {
    let dir = tempfile::tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("unhydrated.db");
    let store = SessionStore::open(&db_path).expect("打开会话存储失败");
    let sid = "claude-00000000-0000-4000-8000-000000009999";
    let meta = SessionMeta::new(
        sid,
        "claude",
        "claude:local",
        "native-unhydrated",
        "零解压测试会话",
        1_700_000_000_000,
        1_700_000_002_000,
    );
    store.upsert_session_meta(&meta).unwrap();

    let big_output = "U".repeat(DEFAULT_DEFER_OUTPUT_BYTES + 4096);
    for seq in 0..3i64 {
        let mut turn = json!({
            "id": format!("t-uh-{seq}"),
            "status": "completed",
            "turnStartedAtMs": 1_700_000_000_000i64 + seq * 1000,
            "items": [
                {
                    "id": format!("cmd-{seq}"),
                    "type": "commandExecution",
                    "status": "completed",
                    "aggregatedOutput": format!("blob-{seq}-{big_output}"),
                }
            ],
            "_metricsVersion": 4,
            "_metricsRequests": {
                format!("req-{seq}"): {
                    "inputTokens": 100,
                    "outputTokens": 20,
                    "billingParts": []
                }
            }
        });
        let _ = &mut turn;
        let receipt = store
            .upsert_turn(sid, seq, &turn, 1_700_000_000_000 + seq * 1000)
            .unwrap();
        assert_eq!(receipt.deferred_blob_ids.len(), 1);
    }

    // 1. 正常状态下：unhydrated 保留 deferOutput 存根与全部 internal_meta，hydrated 完整还原原文。
    let unhydrated_ok = store
        .load_session_turns_unhydrated(sid)
        .unwrap()
        .expect("会话应存在");
    assert_eq!(unhydrated_ok.len(), 3);
    assert!(
        crate::deferred_stub_blob_id(&unhydrated_ok[0]["items"][0]["aggregatedOutput"]).is_some(),
        "unhydrated 必须保持 deferOutput 存根，不解压原文"
    );
    assert_eq!(unhydrated_ok[0]["_metricsVersion"], json!(4));
    assert_eq!(
        unhydrated_ok[2]["_metricsRequests"]["req-2"]["inputTokens"],
        json!(100)
    );
    let hydrated_ok = store
        .load_session_turns_hydrated(sid)
        .unwrap()
        .expect("会话应存在");
    assert_eq!(
        hydrated_ok[0]["items"][0]["aggregatedOutput"].as_str(),
        Some(format!("blob-0-{big_output}").as_str())
    );

    // 2. 破坏压缩 Blob 为无效字节 X'FF'：hydrated 必须失败，unhydrated 仍 100% 成功。
    store
        .connection()
        .execute(
            "UPDATE session_item_outputs SET compressed_blob = X'FF'",
            [],
        )
        .unwrap();
    assert!(
        store.load_session_turns_hydrated(sid).is_err(),
        "损坏 Blob 后 load_session_turns_hydrated 必须失败"
    );
    let after_corrupt = store
        .load_session_turns_unhydrated(sid)
        .expect("损坏 Blob 后 load_session_turns_unhydrated 不得失败")
        .expect("会话应存在");
    assert_eq!(after_corrupt, unhydrated_ok);

    // 3. 物理锁死验证：VACUUM INTO 副本并 DROP TABLE session_item_outputs 后，unhydrated 仍正常返回。
    let copy_path = dir.path().join("unhydrated-dropped-blobs.db");
    store
        .connection()
        .execute(
            "VACUUM INTO ?1",
            rusqlite::params![copy_path.to_string_lossy().as_ref()],
        )
        .unwrap();
    {
        let dst = rusqlite::Connection::open(&copy_path).unwrap();
        dst.execute_batch(
            "PRAGMA foreign_keys = OFF;
             DROP TABLE session_item_outputs;",
        )
        .unwrap();
        let loaded_without_blob_table = crate::load_session_turns_unhydrated(&dst, sid)
            .expect("DROP TABLE session_item_outputs 后 load_session_turns_unhydrated 必须仍成功")
            .expect("会话应存在");
        assert_eq!(loaded_without_blob_table, unhydrated_ok);
    }

    assert!(
        store
            .load_session_turns_unhydrated("claude-missing")
            .unwrap()
            .is_none()
    );
}
