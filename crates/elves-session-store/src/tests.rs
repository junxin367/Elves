use rusqlite::{Connection, params};
use serde_json::{Value, json};
use tempfile::tempdir;

use crate::blob_codec::{MAX_HYDRATED_BLOB_BYTES, decompress_utf8_with_limit};
use crate::schema::with_savepoint;
use crate::{
    CODEC_GZIP, CoverageStatus, DEFAULT_DEFER_OUTPUT_BYTES, SCHEMA_VERSION, SessionMeta,
    SessionStore, TokenLedgerEntry, TokenUsageBreakdown, UpsertTurnOptions, compress_utf8,
    deferred_stub_blob_id, import_legacy_session_json, init_schema, verify_schema,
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

fn make_ledger_entry(
    session_id: &str,
    entry_id: &str,
    turn_seq: Option<i64>,
    input: u64,
    output: u64,
    coverage: CoverageStatus,
) -> TokenLedgerEntry {
    TokenLedgerEntry {
        session_id: session_id.to_owned(),
        entry_id: entry_id.to_owned(),
        turn_seq,
        source: "codex".to_owned(),
        model: "gpt-5.4".to_owned(),
        input_tokens: input,
        cached_input_tokens: input / 4,
        cache_creation_tokens: 0,
        output_tokens: output,
        reasoning_tokens: output / 2,
        total_tokens: input + output,
        recorded_at_ms: 1_700_000_002_000,
        active_branch: true,
        coverage_status: coverage,
    }
}

#[test]
fn schema_init_is_idempotent_and_enables_wal_on_disk() {
    let dir = tempdir().expect("创建临时目录失败");
    let db_path = dir.path().join("nested").join("sessions.db");
    let store = SessionStore::open(&db_path).expect("打开磁盘会话库失败");

    verify_schema(store.connection()).expect("首次校验 5 表应通过");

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
    verify_schema(store.connection()).expect("再次校验 5 表应通过");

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
fn token_ledger_handles_idempotency_late_revision_rewind_and_missing_usage_gaps() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "sess-tokens";

    // 空账本：CoverageStatus::Unknown，无 latest_turn。
    let empty_proj = store.project_token_usage(sid).expect("空投影失败");
    assert_eq!(empty_proj.coverage, CoverageStatus::Unknown);
    assert_eq!(empty_proj.latest_turn, None);
    assert_eq!(empty_proj.total, TokenUsageBreakdown::default());

    // 第 0 轮两次调用 + 同一 entry_id 重复写入（幂等不双算）。
    let e0_a = make_ledger_entry(sid, "req-0-a", Some(0), 1000, 200, CoverageStatus::Complete);
    let e0_b = make_ledger_entry(sid, "req-0-b", Some(0), 500, 100, CoverageStatus::Complete);
    store.upsert_token_entry(&e0_a).expect("写入 e0_a 失败");
    store
        .upsert_token_entry(&e0_a)
        .expect("重复写入 e0_a 应幂等");
    store.upsert_token_entry(&e0_b).expect("写入 e0_b 失败");

    // 第 1 轮先到部分快照（如 Gemini/AGY 先给输入/partial），随后同 entry_id 晚到完整修订。
    let e1_early = make_ledger_entry(sid, "req-1", Some(1), 2000, 0, CoverageStatus::Partial);
    store
        .upsert_token_entry(&e1_early)
        .expect("写入早到快照失败");
    let proj_early = store.project_token_usage(sid).expect("早到投影失败");
    assert_eq!(
        proj_early.coverage,
        CoverageStatus::Partial,
        "包含 Partial 记录时绝不能标为 Complete"
    );

    let e1_revised = make_ledger_entry(sid, "req-1", Some(1), 2000, 400, CoverageStatus::Complete);
    store
        .upsert_token_entry(&e1_revised)
        .expect("晚到修订覆盖失败");
    let proj_after_revise = store.project_token_usage(sid).expect("修订后投影失败");
    assert_eq!(proj_after_revise.coverage, CoverageStatus::Complete);
    assert_eq!(proj_after_revise.total.input_tokens, 3500);
    assert_eq!(proj_after_revise.total.output_tokens, 700);
    assert_eq!(proj_after_revise.total.total_tokens, 4200);
    assert_eq!(
        proj_after_revise
            .latest_turn
            .expect("应有本轮")
            .total_tokens,
        2400
    );

    // 追加第 2 轮，然后发生多轮回退（从第 1 轮起标记为非活跃分支）。
    let e2 = make_ledger_entry(sid, "req-2", Some(2), 3000, 600, CoverageStatus::Complete);
    store.upsert_token_entry(&e2).expect("写入第 2 轮失败");
    let marked = store
        .mark_branch_inactive(sid, 1)
        .expect("标记回退分支失败");
    assert_eq!(marked, 2);

    // 用户红线：多轮回退后 total 仍完整保留历史真实总消费（轮 0 + 已回退轮 1 + 已回退轮 2），
    // latest_turn 则准确指向当前生效分支的最新一轮（轮 0）。
    let proj_after_rewind = store.project_token_usage(sid).expect("回退后投影失败");
    assert_eq!(proj_after_rewind.coverage, CoverageStatus::Complete);
    assert_eq!(
        proj_after_rewind.total.total_tokens,
        (1200 + 600) + 2400 + 3600
    );
    assert_eq!(
        proj_after_rewind
            .latest_turn
            .expect("应指向生效分支第 0 轮")
            .total_tokens,
        1800
    );

    // 回退后在分支上追加新第 1 轮，同时出现一条失败缺失 usage 的缺口记录 -> 阻断伪 Complete！
    let e1_new = make_ledger_entry(
        sid,
        "req-1-retry",
        Some(1),
        1200,
        300,
        CoverageStatus::Complete,
    );
    store
        .upsert_token_entry(&e1_new)
        .expect("写入新分支第 1 轮失败");
    store
        .record_missing_usage_gap(
            sid,
            "gap-turn-2-failed",
            Some(2),
            "antigravity",
            "gemini-4-neon",
            1_700_000_009_000,
            true,
        )
        .expect("写入缺失 usage 缺口失败");

    let proj_with_gap = store.project_token_usage(sid).expect("含缺口投影失败");
    assert_eq!(
        proj_with_gap.coverage,
        CoverageStatus::Partial,
        "存在缺失 usage 缺口时绝不可产出伪 Complete"
    );
    assert_eq!(proj_with_gap.total.total_tokens, 1800 + 2400 + 3600 + 1500);
    assert_eq!(
        proj_with_gap.latest_turn, None,
        "最新活跃轮次仅有缺失 usage 缺口时不应虚报 0 或拿旧轮顶替"
    );

    // 若晚到修订补齐该缺口 -> 聚合投影恢复 Complete 且 latest_turn 生效。
    let gap_filled = make_ledger_entry(
        sid,
        "gap-turn-2-failed",
        Some(2),
        800,
        200,
        CoverageStatus::Complete,
    );
    store.upsert_token_entry(&gap_filled).expect("补齐缺口失败");
    let proj_recovered = store.project_token_usage(sid).expect("修复缺口后投影失败");
    assert_eq!(proj_recovered.coverage, CoverageStatus::Complete);
    assert_eq!(
        proj_recovered
            .latest_turn
            .expect("补齐后应出现本轮")
            .total_tokens,
        1000
    );
}

#[test]
fn delete_session_cascades_all_five_tables_without_touching_other_sessions() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let big = "Z".repeat(5000);

    for sid in ["sess-a", "sess-b"] {
        store
            .upsert_session_meta(&make_meta(sid, None))
            .expect("写入 meta 失败");
        store
            .upsert_turn(sid, 0, &make_turn("t-0", "你好", &big), 3000)
            .expect("写入 turn 失败");
        store
            .upsert_token_entry(&make_ledger_entry(
                sid,
                "req-0",
                Some(0),
                100,
                50,
                CoverageStatus::Complete,
            ))
            .expect("写入账本失败");
    }

    let report = store.delete_session("sess-a").expect("级联删除失败");
    assert!(report.deleted_any());
    assert_eq!(report.deleted_meta, 1);
    assert_eq!(report.deleted_turn_index, 1);
    assert_eq!(report.deleted_turns, 1);
    assert_eq!(report.deleted_item_outputs, 1);
    assert_eq!(report.deleted_token_ledger, 1);

    // 验证 sess-a 在全部 5 张表均清零。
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
    assert!(
        store
            .list_token_entries("sess-a")
            .expect("查询账本失败")
            .is_empty()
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
    assert_eq!(
        store
            .project_token_usage("sess-b")
            .expect("查询 sess-b token 失败")
            .total
            .total_tokens,
        150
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
        "spentRequests": {
            "retired-req-1": {
                "inputTokens": 400,
                "outputTokens": 100,
                "cachedInputTokens": 50,
                "totalTokens": 500
            }
        },
        "turns": [
            {
                "id": "legacy-t0",
                "status": "completed",
                "items": [
                    { "id": "u0", "type": "userMessage", "content": "帮我检查日志" },
                    { "id": "c0", "type": "commandExecution", "output": huge_output }
                ],
                "_metricsRequests": {
                    "active-req-0": {
                        "inputTokens": 1000,
                        "outputTokens": 250,
                        "cacheCreationInputTokens": 80,
                        "totalTokens": 1250
                    }
                }
            },
            {
                "id": "legacy-t1",
                "status": "completed",
                "items": [
                    { "id": "u1", "type": "userMessage", "content": "继续总结" }
                ],
                "usage": {
                    "inputTokens": 600,
                    "outputTokens": 200,
                    "totalTokens": 800
                }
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
    assert_eq!(first_report.imported_token_entries, 4);

    // 校验 5 表数据均已正确落盘，大输出自动压入 session_item_outputs 并可还原。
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

    // 校验账本同时保留活跃轮次与退役请求（500 + 1250 + 800 + 400 = 2950），latest_turn = 800。
    let token_proj = store.project_token_usage(sid).expect("查询导入账本失败");
    assert_eq!(token_proj.coverage, CoverageStatus::Complete);
    assert_eq!(token_proj.total.total_tokens, 2950);
    assert_eq!(token_proj.total.cache_creation_tokens, 80);
    assert_eq!(
        token_proj.latest_turn.expect("应有最新轮次").total_tokens,
        800
    );

    // 相同 legacy_source_mtime_ms 重复导入 -> 快速跳过，幂等零写。
    let second_report = import_legacy_session_json(store.connection(), &meta_v1, &legacy_json)
        .expect("重复导入失败");
    assert!(second_report.skipped);
    assert_eq!(second_report.imported_turns, 0);

    // mtime 更新且旧文件缩短为 1 轮 + 残缺 usage -> 重新导入并清理尾部多余旧轮与残缺标记为 Partial。
    let meta_v2 = make_meta(sid, Some(1_700_000_020_000));
    let shrunk_legacy = json!([
        {
            "id": "legacy-t0-new",
            "status": "completed",
            "items": [
                { "id": "u0", "type": "userMessage", "content": "缩容后的单轮" }
            ],
            "usage": {
                "inputTokens": 500,
                "totalIncomplete": true
            }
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
    let partial_proj = store
        .project_token_usage(sid)
        .expect("查询残缺 usage 投影失败");
    assert_eq!(
        partial_proj.coverage,
        CoverageStatus::Partial,
        "含 totalIncomplete=true 的旧 usage 导入后绝不得标为 Complete"
    );
    // 重导缩容后，被裁掉的第 1 轮（800）与旧第 0 轮（1250）必须已失活，
    // latest_turn 必须精准指向当前存活第 0 轮（500 tokens），绝不误指向已裁第 1 轮（800）或叠加旧轮（1750）。
    let shrunk_latest = partial_proj
        .latest_turn
        .expect("缩容后存活第 0 轮应存在 latest_turn");
    assert_eq!(shrunk_latest.input_tokens, 500);
    assert_eq!(shrunk_latest.total_tokens, 500);
    // 历史总消费完整保留（原 2950 + 新第 0 轮 500 = 3450），不丢历史、不双算。
    assert_eq!(partial_proj.total.total_tokens, 3450);

    let ledger_after_shrink = store.list_token_entries(sid).expect("读取缩容后账本失败");
    assert!(
        ledger_after_shrink
            .iter()
            .all(|e| e.entry_id != "legacy-turn-1-usage"),
        "缩容失活后的第 1 轮粗粒度账本必须归档改名，不得继续占用共享主键 legacy-turn-1-usage"
    );
    let pruned_turn1 = ledger_after_shrink
        .iter()
        .find(|e| e.entry_id == "legacy-retired-turn-1-legacy-t1-usage")
        .expect("被裁第 1 轮账本必须归档保留以守住历史真实总消费");
    assert!(!pruned_turn1.active_branch, "被裁第 1 轮必须已置非活跃");
    assert_eq!(pruned_turn1.total_tokens, 800);
    let replaced_turn0 = ledger_after_shrink
        .iter()
        .find(|e| e.entry_id == "legacy-req-active-req-0")
        .expect("被替换的旧第 0 轮细粒度账本必须保留在历史总消费中");
    assert!(!replaced_turn0.active_branch, "旧第 0 轮必须已置非活跃");
    let active_entries: Vec<&TokenLedgerEntry> = ledger_after_shrink
        .iter()
        .filter(|e| e.active_branch)
        .collect();
    assert_eq!(active_entries.len(), 1);
    assert_eq!(active_entries[0].entry_id, "legacy-turn-0-usage");
    assert_eq!(active_entries[0].total_tokens, 500);

    // 再次变动 mtime 重导同一份缩容 JSON（同 turn_id）：严格幂等，总消费不双算。
    let meta_v3 = make_meta(sid, Some(1_700_000_030_000));
    import_legacy_session_json(store.connection(), &meta_v3, &shrunk_legacy)
        .expect("同内容新 mtime 重导失败");
    let idempotent_proj = store.project_token_usage(sid).expect("幂等投影失败");
    assert_eq!(idempotent_proj.total.total_tokens, 3450);
    assert_eq!(
        idempotent_proj
            .latest_turn
            .expect("幂等重导后应仍有 latest_turn")
            .total_tokens,
        500
    );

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
fn legacy_import_avoids_double_counting_same_turn_fine_and_coarse_usage() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");

    // 场景 A：同一轮同时携带 `_metricsRequests` 与粗粒度 `usage` -> 仅采纳细粒度明细，绝不 2x 双算。
    let sid_a = "legacy-no-double-fine-usage";
    let json_a = json!({
        "model": "claude-sonnet-4-5",
        "turns": [
            {
                "id": "turn-a0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "同轮双口径" }],
                "_metricsRequests": {
                    "req-1": { "inputTokens": 450, "outputTokens": 150, "totalTokens": 600 },
                    "req-2": { "inputTokens": 300, "outputTokens": 100, "totalTokens": 400 }
                },
                "usage": {
                    "inputTokens": 750,
                    "outputTokens": 250,
                    "totalTokens": 1000
                }
            }
        ]
    });
    import_legacy_session_json(store.connection(), &make_meta(sid_a, Some(1000)), &json_a)
        .expect("导入场景 A 失败");
    let proj_a = store.project_token_usage(sid_a).expect("投影场景 A 失败");
    assert_eq!(proj_a.total.total_tokens, 1000, "同轮绝不可 2x 双算为 2000");
    assert_eq!(proj_a.latest_turn.expect("应有本轮").total_tokens, 1000);
    assert!(
        store
            .list_token_entries(sid_a)
            .expect("读取账本失败")
            .iter()
            .all(|e| e.entry_id != "legacy-turn-0-usage"),
        "命中细粒度明细时不写入粗粒度 legacy-turn-0-usage"
    );

    // 场景 B：同一轮同时携带单轮 `spentRequests` 与 `tokenUsage` -> 仅采纳细粒度，绝不 2x 双算。
    let sid_b = "legacy-no-double-spent-token-usage";
    let json_b = json!({
        "turns": [
            {
                "id": "turn-b0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "单轮 spentRequests" }],
                "spentRequests": [
                    { "id": "sr-1", "inputTokens": 500, "outputTokens": 200, "totalTokens": 700 }
                ],
                "tokenUsage": {
                    "inputTokens": 500,
                    "outputTokens": 200,
                    "totalTokens": 700
                }
            }
        ]
    });
    import_legacy_session_json(store.connection(), &make_meta(sid_b, Some(1000)), &json_b)
        .expect("导入场景 B 失败");
    let proj_b = store.project_token_usage(sid_b).expect("投影场景 B 失败");
    assert_eq!(proj_b.total.total_tokens, 700);
    assert_eq!(proj_b.latest_turn.expect("应有本轮").total_tokens, 700);

    // 场景 C：同一轮重导口径切换（粗粒度 -> 细粒度 -> 退回粗粒度）全程绝不 2x 双算。
    let sid_c = "legacy-turn-granularity-switch";
    let coarse_v1 = json!({
        "turns": [
            {
                "id": "turn-c0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "同轮升级" }],
                "usage": { "inputTokens": 800, "outputTokens": 200, "totalTokens": 1000 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid_c, Some(1000)),
        &coarse_v1,
    )
    .expect("首次粗粒度导入失败");
    assert_eq!(
        store
            .project_token_usage(sid_c)
            .expect("粗粒度投影失败")
            .total
            .total_tokens,
        1000
    );

    let fine_v2 = json!({
        "turns": [
            {
                "id": "turn-c0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "同轮升级" }],
                "_metricsRequests": {
                    "c-req-1": { "inputTokens": 500, "outputTokens": 100, "totalTokens": 600 },
                    "c-req-2": { "inputTokens": 300, "outputTokens": 100, "totalTokens": 400 }
                }
            }
        ]
    });
    import_legacy_session_json(store.connection(), &make_meta(sid_c, Some(2000)), &fine_v2)
        .expect("同轮升级为细粒度失败");
    let proj_c_v2 = store.project_token_usage(sid_c).expect("升级后投影失败");
    assert_eq!(
        proj_c_v2.total.total_tokens, 1000,
        "同轮粗粒度升级为细粒度时必须清理旧粗粒度行，绝不 2x 双算"
    );
    assert_eq!(proj_c_v2.latest_turn.expect("应有本轮").total_tokens, 1000);
    assert!(
        store
            .list_token_entries(sid_c)
            .expect("读取升级后账本失败")
            .iter()
            .all(|e| e.entry_id != "legacy-turn-0-usage")
    );

    // 反向重导：同 turn_id 退回仅有粗粒度 `usage` 时，保留既有细粒度明细，不叠写 `legacy-turn-0-usage`。
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid_c, Some(3000)),
        &coarse_v1,
    )
    .expect("同轮退回粗粒度重导失败");
    let proj_c_v3 = store.project_token_usage(sid_c).expect("反向重导投影失败");
    assert_eq!(
        proj_c_v3.total.total_tokens, 1000,
        "同轮反向退回粗粒度绝不可叠加双算"
    );
    assert_eq!(proj_c_v3.latest_turn.expect("应有本轮").total_tokens, 1000);
}

#[test]
fn legacy_import_clears_top_level_session_usage_when_upgraded_to_turn_level() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "legacy-top-level-upgrade";

    // v1：仅包含顶层会话级 usage（各轮次均无 usage）-> 写入 legacy-session-usage 兜底行。
    let top_only_v1 = json!({
        "model": "gpt-5.4",
        "usage": {
            "inputTokens": 800,
            "outputTokens": 200,
            "totalTokens": 1000
        },
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第一轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(1000)),
        &top_only_v1,
    )
    .expect("v1 仅顶层 usage 导入失败");
    let proj_v1 = store.project_token_usage(sid).expect("v1 投影失败");
    assert_eq!(proj_v1.total.total_tokens, 1000);
    assert_eq!(proj_v1.latest_turn, None);
    assert!(
        store
            .list_token_entries(sid)
            .expect("读取 v1 账本失败")
            .iter()
            .any(|e| e.entry_id == "legacy-session-usage")
    );

    // v2：mtime 更新并升级为轮次级 usage（即使顶层仍残留旧 usage 字段），
    // 必须清理 legacy-session-usage，杜绝跨版本重导整会话 2x 双算。
    let turn_level_v2 = json!({
        "model": "gpt-5.4",
        "usage": {
            "inputTokens": 800,
            "outputTokens": 200,
            "totalTokens": 1000
        },
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第一轮" }],
                "usage": { "inputTokens": 500, "outputTokens": 100, "totalTokens": 600 }
            },
            {
                "id": "t1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": "第二轮" }],
                "usage": { "inputTokens": 300, "outputTokens": 100, "totalTokens": 400 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(2000)),
        &turn_level_v2,
    )
    .expect("v2 轮次级 usage 重导失败");

    let entries_v2 = store.list_token_entries(sid).expect("读取 v2 账本失败");
    assert!(
        entries_v2
            .iter()
            .all(|e| e.entry_id != "legacy-session-usage"),
        "升级到轮次级 usage 后必须清除 legacy-session-usage 兜底行"
    );
    let proj_v2 = store.project_token_usage(sid).expect("v2 投影失败");
    assert_eq!(proj_v2.coverage, CoverageStatus::Complete);
    assert_eq!(
        proj_v2.total.total_tokens, 1000,
        "升级后整会话总消费应精准等于 600 + 400 = 1000，绝不 2x 双算为 2000"
    );
    assert_eq!(proj_v2.latest_turn.expect("应有第 1 轮").total_tokens, 400);
}

#[test]
fn legacy_import_preserves_pruned_coarse_turn_usage_when_new_turn_reuses_seq() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "legacy-coarse-prune-then-advance";

    // 步骤 1：2 轮粗粒度（120 + 250 = 370）。
    let v1 = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }],
                "usage": { "inputTokens": 100, "outputTokens": 20, "totalTokens": 120 }
            },
            {
                "id": "t1-old",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": "旧第 1 轮" }],
                "usage": { "inputTokens": 200, "outputTokens": 50, "totalTokens": 250 }
            }
        ]
    });
    import_legacy_session_json(store.connection(), &make_meta(sid, Some(1000)), &v1)
        .expect("v1 导入失败");
    let proj_v1 = store.project_token_usage(sid).expect("v1 投影失败");
    assert_eq!(proj_v1.total.total_tokens, 370);
    assert_eq!(
        proj_v1.latest_turn.expect("v1 latest_turn").total_tokens,
        250
    );

    // 步骤 2：缩容至 1 轮（仅留第 0 轮 120），被裁旧第 1 轮（250）必须归档改名并释放共享主键 legacy-turn-1-usage。
    let v2_shrunk = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }],
                "usage": { "inputTokens": 100, "outputTokens": 20, "totalTokens": 120 }
            }
        ]
    });
    import_legacy_session_json(store.connection(), &make_meta(sid, Some(2000)), &v2_shrunk)
        .expect("v2 缩容导入失败");
    let proj_v2 = store.project_token_usage(sid).expect("v2 投影失败");
    assert_eq!(proj_v2.total.total_tokens, 370);
    assert_eq!(
        proj_v2.latest_turn.expect("v2 latest_turn").total_tokens,
        120
    );
    assert!(
        store
            .list_token_entries(sid)
            .expect("读取 v2 账本失败")
            .iter()
            .all(|e| e.entry_id != "legacy-turn-1-usage"),
        "缩容失活后的旧第 1 轮不得继续占用共享主键 legacy-turn-1-usage"
    );

    // 步骤 3：新推进第 1 轮（340），历史总消费必须为 120 + 250 + 340 = 710（非 460），latest_turn = 340。
    let v3_advanced = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }],
                "usage": { "inputTokens": 100, "outputTokens": 20, "totalTokens": 120 }
            },
            {
                "id": "t1-new",
                "status": "completed",
                "items": [{ "id": "u1-new", "type": "userMessage", "content": "新第 1 轮" }],
                "usage": { "inputTokens": 280, "outputTokens": 60, "totalTokens": 340 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(3000)),
        &v3_advanced,
    )
    .expect("v3 推进新第 1 轮导入失败");
    let proj_v3 = store.project_token_usage(sid).expect("v3 投影失败");
    assert_eq!(
        proj_v3.total.total_tokens, 710,
        "缩容后再推进同序号粗粒度轮次绝不得覆写丢账（应为 710 而非 460）"
    );
    assert_eq!(
        proj_v3.latest_turn.expect("v3 latest_turn").total_tokens,
        340
    );

    // 兜底验证：即使库中残留旧版遗留的 active_branch == 0 且无对应 session_turns 的 legacy-turn-2-usage，
    // 新推进第 2 轮时也会使用 retired 兜底标签无条件归档（不覆盖丢账、不主键冲突）。
    let mut legacy_orphan = make_ledger_entry(
        sid,
        "legacy-turn-2-usage",
        Some(2),
        70,
        20,
        CoverageStatus::Complete,
    );
    legacy_orphan.active_branch = false;
    store
        .upsert_token_entry(&legacy_orphan)
        .expect("注入历史残留失活粗粒度行失败");
    let v4_with_seq2 = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }],
                "usage": { "inputTokens": 100, "outputTokens": 20, "totalTokens": 120 }
            },
            {
                "id": "t1-new",
                "status": "completed",
                "items": [{ "id": "u1-new", "type": "userMessage", "content": "新第 1 轮" }],
                "usage": { "inputTokens": 280, "outputTokens": 60, "totalTokens": 340 }
            },
            {
                "id": "t2-new",
                "status": "completed",
                "items": [{ "id": "u2-new", "type": "userMessage", "content": "新第 2 轮" }],
                "usage": { "inputTokens": 80, "outputTokens": 30, "totalTokens": 110 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(4000)),
        &v4_with_seq2,
    )
    .expect("v4 推进第 2 轮导入失败");
    let proj_v4 = store.project_token_usage(sid).expect("v4 投影失败");
    assert_eq!(proj_v4.total.total_tokens, 910);
    assert_eq!(
        proj_v4.latest_turn.expect("v4 latest_turn").total_tokens,
        110
    );
    assert!(
        store
            .list_token_entries(sid)
            .expect("读取 v4 账本失败")
            .iter()
            .any(|e| e.entry_id == "legacy-retired-turn-2-retired-usage"
                && !e.active_branch
                && e.total_tokens == 90),
        "无 prev_turn_id 的残留失活行必须经 retired 兜底标签归档保留"
    );
}

#[test]
fn legacy_import_preserves_retired_coarse_turn_across_fine_replacement_and_reimport() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "legacy-coarse-replaced-by-fine";

    // 步骤 1：粗粒度旧第 0 轮（100）。
    let v1_old_coarse = json!({
        "model": "claude-sonnet-4-5",
        "turns": [
            {
                "id": "t0-old",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "旧第 0 轮" }],
                "usage": { "inputTokens": 80, "outputTokens": 20, "totalTokens": 100 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(1000)),
        &v1_old_coarse,
    )
    .expect("v1 导入失败");
    assert_eq!(
        store
            .project_token_usage(sid)
            .expect("v1 投影失败")
            .total
            .total_tokens,
        100
    );

    // 步骤 2：细粒度新第 0 轮（r1 = 200）替换旧第 0 轮 -> 旧粗粒度行必须立刻归档释放共享主键。
    let v2_new_fine = json!({
        "model": "claude-sonnet-4-5",
        "turns": [
            {
                "id": "t0-new",
                "status": "completed",
                "items": [{ "id": "u0-new", "type": "userMessage", "content": "新第 0 轮" }],
                "_metricsRequests": {
                    "r1": { "inputTokens": 160, "outputTokens": 40, "totalTokens": 200 }
                }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(2000)),
        &v2_new_fine,
    )
    .expect("v2 细粒度新轮导入失败");
    let proj_v2 = store.project_token_usage(sid).expect("v2 投影失败");
    assert_eq!(proj_v2.total.total_tokens, 300);
    assert_eq!(
        proj_v2.latest_turn.expect("v2 latest_turn").total_tokens,
        200
    );
    assert!(
        store
            .list_token_entries(sid)
            .expect("读取 v2 账本失败")
            .iter()
            .all(|e| e.entry_id != "legacy-turn-0-usage"),
        "细粒度新轮替换旧粗粒度轮后，旧行不得继续占用 legacy-turn-0-usage"
    );

    // 步骤 3：同轮重导细粒度新第 0 轮（r1 = 200, r2 = 50）-> total 必须为 350（100 绝不被物理删除），latest_turn = 250。
    let v3_reimport_fine = json!({
        "model": "claude-sonnet-4-5",
        "turns": [
            {
                "id": "t0-new",
                "status": "completed",
                "items": [{ "id": "u0-new", "type": "userMessage", "content": "新第 0 轮" }],
                "_metricsRequests": {
                    "r1": { "inputTokens": 160, "outputTokens": 40, "totalTokens": 200 },
                    "r2": { "inputTokens": 40, "outputTokens": 10, "totalTokens": 50 }
                }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(3000)),
        &v3_reimport_fine,
    )
    .expect("v3 同轮重导细粒度失败");
    let proj_v3 = store.project_token_usage(sid).expect("v3 投影失败");
    assert_eq!(
        proj_v3.total.total_tokens, 350,
        "同轮重导细粒度新第 0 轮时绝不得物理删除旧轮历史消费 100"
    );
    assert_eq!(
        proj_v3.latest_turn.expect("v3 latest_turn").total_tokens,
        250
    );

    // 兜底验证：即使旧库曾在 legacy-turn-0-usage 留下 active_branch == 0 的历史消费行，
    // 同轮重导细粒度路径的 delete_token_entry 也绝不物理删除 active_branch == 0 记录。
    let mut legacy_inactive = make_ledger_entry(
        sid,
        "legacy-turn-0-usage",
        Some(0),
        60,
        20,
        CoverageStatus::Complete,
    );
    legacy_inactive.active_branch = false;
    store
        .upsert_token_entry(&legacy_inactive)
        .expect("注入历史遗留失活行失败");
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(4000)),
        &v3_reimport_fine,
    )
    .expect("v4 含残留失活行重导失败");
    let proj_v4 = store.project_token_usage(sid).expect("v4 投影失败");
    assert_eq!(
        proj_v4.total.total_tokens, 430,
        "delete_token_entry 必须限定 active_branch != 0，绝不删除历史失活行（350 + 80 = 430）"
    );
    assert_eq!(
        proj_v4.latest_turn.expect("v4 latest_turn").total_tokens,
        250
    );
}

#[test]
fn legacy_import_preserves_retired_coarse_turn_across_no_usage_replacement_and_backfill() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "legacy-coarse-replaced-by-empty-then-backfill";

    // 步骤 1：粗粒度旧第 0 轮（100）。
    let v1_old_coarse = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0-old",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "旧第 0 轮" }],
                "usage": { "inputTokens": 80, "outputTokens": 20, "totalTokens": 100 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(1000)),
        &v1_old_coarse,
    )
    .expect("v1 导入失败");

    // 步骤 2：无 usage 新第 0 轮替换旧第 0 轮 -> 旧粗粒度行必须归档改名并释放共享主键 legacy-turn-0-usage。
    let v2_no_usage = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0-new",
                "status": "completed",
                "items": [{ "id": "u0-new", "type": "userMessage", "content": "新第 0 轮（暂缺 usage）" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(2000)),
        &v2_no_usage,
    )
    .expect("v2 无 usage 新轮导入失败");
    let proj_v2 = store.project_token_usage(sid).expect("v2 投影失败");
    assert_eq!(proj_v2.total.total_tokens, 100);
    assert_eq!(proj_v2.latest_turn, None);
    assert!(
        store
            .list_token_entries(sid)
            .expect("读取 v2 账本失败")
            .iter()
            .all(|e| e.entry_id != "legacy-turn-0-usage"),
        "无 usage 新轮替换旧粗粒度轮后，旧行不得继续占用 legacy-turn-0-usage"
    );

    // 步骤 3：同轮补齐粗粒度 usage（200）-> 历史总消费必须为 100 + 200 = 300（非 200），latest_turn = 200。
    let v3_backfill_coarse = json!({
        "model": "gpt-5.4",
        "turns": [
            {
                "id": "t0-new",
                "status": "completed",
                "items": [{ "id": "u0-new", "type": "userMessage", "content": "新第 0 轮（补齐 usage）" }],
                "usage": { "inputTokens": 160, "outputTokens": 40, "totalTokens": 200 }
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid, Some(3000)),
        &v3_backfill_coarse,
    )
    .expect("v3 同轮补齐粗粒度 usage 失败");
    let proj_v3 = store.project_token_usage(sid).expect("v3 投影失败");
    assert_eq!(
        proj_v3.total.total_tokens, 300,
        "无 usage 新轮同轮补齐粗粒度 usage 时绝不得覆写旧轮历史消费 100（应为 300 而非 200）"
    );
    assert_eq!(
        proj_v3.latest_turn.expect("v3 latest_turn").total_tokens,
        200
    );

    // 兜底验证：模拟旧版数据库里已存在同轮且 legacy-turn-0-usage 为 active_branch == 0 的残留历史行，
    // 同轮写入新粗粒度行前必须无条件先归档再写入，确保旧版升级用户同样零丢账。
    let sid_legacy_state = "legacy-same-turn-inactive-coarse-backfill";
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid_legacy_state, Some(1000)),
        &v2_no_usage,
    )
    .expect("构造旧版状态无 usage 新轮失败");
    let mut stuck_inactive = make_ledger_entry(
        sid_legacy_state,
        "legacy-turn-0-usage",
        Some(0),
        80,
        20,
        CoverageStatus::Complete,
    );
    stuck_inactive.active_branch = false;
    store
        .upsert_token_entry(&stuck_inactive)
        .expect("注入旧版残留 active_branch=0 粗粒度行失败");
    import_legacy_session_json(
        store.connection(),
        &make_meta(sid_legacy_state, Some(2000)),
        &v3_backfill_coarse,
    )
    .expect("旧版残留状态同轮补齐粗粒度失败");
    let proj_legacy = store
        .project_token_usage(sid_legacy_state)
        .expect("旧版残留状态投影失败");
    assert_eq!(proj_legacy.total.total_tokens, 300);
    assert_eq!(
        proj_legacy
            .latest_turn
            .expect("旧版残留状态 latest_turn")
            .total_tokens,
        200
    );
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
fn legacy_import_parses_agy_acp_usage_and_blocks_false_complete_on_incomplete_gaps() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let make_agy_meta = |sid: &str, mtime: Option<i64>| {
        let mut meta = SessionMeta::new(
            sid,
            "antigravity",
            "antigravity:local",
            format!("native-{sid}"),
            format!("AGY {sid}"),
            1_700_000_000_000,
            1_700_000_010_000,
        );
        meta.legacy_source_mtime_ms = mtime;
        meta
    };

    // 1. 生产真实 `_acpUsage`（transcript 含 uncachedInputTokens 口径 + 原生 prompt 互斥口径）
    //    与 `_agyUsageIncomplete=true` 同存：真实消费全部精准入账、latest_turn 非空，
    //    但缺口条目严格阻断伪 Complete（覆盖度必须为 Partial）。
    let sid = "agy-acp-usage-and-gap";
    let payload_v1 = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "agy-t0",
                "status": "completed",
                "_agyUsageIncomplete": true,
                "_acpUsage": {
                    "inputTokens": 250,
                    "uncachedInputTokens": 200,
                    "cachedReadTokens": 50,
                    "outputTokens": 50,
                    "thoughtTokens": 12,
                    "totalTokens": 300,
                    "model": "gemini-3-pro",
                    "lastObservedAtMs": 1_700_000_001_234_i64,
                    "source": "transcript"
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }]
            },
            {
                "id": "agy-t1",
                "status": "completed",
                "_acpUsage": {
                    // ACP 原生 prompt 互斥口径（无 uncachedInputTokens）：总输入 = 210 + 45 = 255，总计 = 255 + 25 = 280。
                    "inputTokens": 210,
                    "cachedReadTokens": 45,
                    "outputTokens": 25,
                    "thoughtTokens": 8,
                    "totalTokens": 280,
                    "model": "gemini-3-pro",
                    "promptScope": "single",
                    "source": "prompt"
                },
                "items": [{ "id": "u1", "type": "userMessage", "content": "第 1 轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid, Some(1000)),
        &payload_v1,
    )
    .expect("v1 导入失败");

    let proj_v1 = store.project_token_usage(sid).expect("v1 投影失败");
    assert_eq!(
        proj_v1.coverage,
        CoverageStatus::Partial,
        "第 0 轮带 `_agyUsageIncomplete=true` 时严禁输出伪 Complete"
    );
    assert_eq!(proj_v1.total.input_tokens, 505);
    assert_eq!(proj_v1.total.cached_input_tokens, 95);
    assert_eq!(proj_v1.total.output_tokens, 75);
    assert_eq!(proj_v1.total.reasoning_tokens, 20);
    assert_eq!(proj_v1.total.total_tokens, 580);
    assert_eq!(
        proj_v1.latest_turn,
        Some(TokenUsageBreakdown {
            input_tokens: 255,
            cached_input_tokens: 45,
            cache_creation_tokens: 0,
            output_tokens: 25,
            reasoning_tokens: 8,
            total_tokens: 280,
        })
    );
    let entries_v1 = store.list_token_entries(sid).expect("读取账本失败");
    assert!(
        entries_v1.iter().any(|e| {
            e.entry_id == "legacy-turn-0-usage-gap"
                && e.coverage_status == CoverageStatus::Unknown
                && e.total_tokens == 0
                && e.active_branch
        }),
        "必须为 `_agyUsageIncomplete=true` 轮次写入独立缺口条目"
    );
    assert!(
        entries_v1
            .iter()
            .any(|e| e.entry_id == "legacy-turn-0-usage" && e.recorded_at_ms == 1_700_000_001_234),
        "`_acpUsage.lastObservedAtMs` 应映射到账本 recorded_at_ms"
    );

    // 2. 同轮晚到补齐：移除 `_agyUsageIncomplete` 并补全第 0 轮 `_acpUsage` 后，
    //    活跃缺口行自动清理且整会话覆盖度自愈恢复为 Complete，同时绝不双算。
    let payload_v2_healed = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "agy-t0",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 300,
                    "uncachedInputTokens": 220,
                    "cachedReadTokens": 80,
                    "outputTokens": 60,
                    "thoughtTokens": 15,
                    "totalTokens": 360,
                    "model": "gemini-3-pro",
                    "source": "transcript"
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "第 0 轮" }]
            },
            {
                "id": "agy-t1",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 210,
                    "cachedReadTokens": 45,
                    "outputTokens": 25,
                    "thoughtTokens": 8,
                    "totalTokens": 280,
                    "model": "gemini-3-pro",
                    "promptScope": "single",
                    "source": "prompt"
                },
                "items": [{ "id": "u1", "type": "userMessage", "content": "第 1 轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid, Some(2000)),
        &payload_v2_healed,
    )
    .expect("v2 同轮补齐导入失败");

    let proj_v2 = store.project_token_usage(sid).expect("v2 投影失败");
    assert_eq!(
        proj_v2.coverage,
        CoverageStatus::Complete,
        "同轮晚到补齐移除 `_agyUsageIncomplete` 后应恢复 Complete"
    );
    assert_eq!(proj_v2.total.total_tokens, 640);
    assert_eq!(proj_v2.total.input_tokens, 555);
    assert_eq!(proj_v2.total.cached_input_tokens, 125);
    assert_eq!(proj_v2.total.output_tokens, 85);
    assert_eq!(proj_v2.total.reasoning_tokens, 23);

    // 3. 含 `_agyUsageIncomplete=true` 的旧轮被完整新轮替换时，旧缺口须归档为非活跃历史记录，
    //    即使新轮完整，整会话历史投影仍不得输出伪 Complete（历史总消费确实存在过缺口）。
    let sid_replaced = "agy-incomplete-replaced";
    let incomplete_old = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "old-gap-turn",
                "status": "completed",
                "_agyUsageIncomplete": true,
                "items": [{ "id": "ou0", "type": "userMessage", "content": "旧缺口轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_replaced, Some(1000)),
        &incomplete_old,
    )
    .expect("旧缺口轮导入失败");
    let proj_old = store
        .project_token_usage(sid_replaced)
        .expect("旧缺口投影失败");
    assert_eq!(proj_old.coverage, CoverageStatus::Unknown);
    assert_eq!(proj_old.latest_turn, None);

    let replaced_new = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "new-complete-turn",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 400,
                    "uncachedInputTokens": 300,
                    "cachedReadTokens": 100,
                    "outputTokens": 100,
                    "totalTokens": 500,
                    "source": "transcript"
                },
                "items": [{ "id": "nu0", "type": "userMessage", "content": "新完整轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_replaced, Some(2000)),
        &replaced_new,
    )
    .expect("新完整轮替换导入失败");
    let proj_replaced = store
        .project_token_usage(sid_replaced)
        .expect("替换后投影失败");
    assert_eq!(
        proj_replaced.coverage,
        CoverageStatus::Partial,
        "历史上存在缺口轮被替换后，整会话覆盖度仍须保持 Partial"
    );
    assert_eq!(proj_replaced.total.total_tokens, 500);
    assert_eq!(
        proj_replaced
            .latest_turn
            .expect("新完整轮 latest_turn 不应为空")
            .total_tokens,
        500
    );

    // 4. 同轮既有细粒度 `_metricsRequests` 又有 `_acpUsage` 时细粒度优先，绝不 2x 双算；
    //    同时顶层 `_agyUsageIncomplete=true` 也能独立阻断伪 Complete，并在补齐重导后自动恢复。
    let sid_top_gap = "agy-fine-priority-and-top-gap";
    let with_top_gap = json!({
        "model": "gemini-3-pro",
        "_agyUsageIncomplete": true,
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "_metricsRequests": {
                    "req-1": { "inputTokens": 100, "outputTokens": 50, "totalTokens": 150 }
                },
                "_acpUsage": {
                    "inputTokens": 100,
                    "uncachedInputTokens": 100,
                    "cachedReadTokens": 0,
                    "outputTokens": 50,
                    "totalTokens": 150,
                    "source": "transcript"
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "细粒度优先测试" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_top_gap, Some(1000)),
        &with_top_gap,
    )
    .expect("顶层缺口导入失败");
    let proj_top_gap = store
        .project_token_usage(sid_top_gap)
        .expect("顶层缺口投影失败");
    assert_eq!(
        proj_top_gap.total.total_tokens, 150,
        "细粒度 `_metricsRequests` 与 `_acpUsage` 共存时绝不得双算"
    );
    assert_eq!(
        proj_top_gap.coverage,
        CoverageStatus::Partial,
        "顶层 `_agyUsageIncomplete=true` 必须阻断伪 Complete"
    );

    let without_top_gap = json!({
        "model": "gemini-3-pro",
        "turns": with_top_gap["turns"].clone()
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_top_gap, Some(2000)),
        &without_top_gap,
    )
    .expect("清除顶层缺口重导失败");
    let proj_top_healed = store
        .project_token_usage(sid_top_gap)
        .expect("清除顶层缺口投影失败");
    assert_eq!(proj_top_healed.total.total_tokens, 150);
    assert_eq!(proj_top_healed.coverage, CoverageStatus::Complete);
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
    assert!(win.has_older);
    assert!(win.has_newer);

    let win_by_id = crate::query_turns_around_id(&reader, sid, "t-2", 1, 1)
        .expect("按 id 只读查询失败")
        .expect("t-2 应命中");
    assert!(reader.is_autocommit(), "按 id 只读快照查询结束后必须释放事务");
    assert_eq!(win_by_id.total_turns, 4);
    assert_eq!(win_by_id.anchor_turn_seq, Some(2));

    // 2. 在外层显式只读快照事务中嵌套调用：即使写连接并发删除了整会话，同一 WAL 快照仍能读取一致窗口，不报错不撕裂。
    reader
        .execute_batch("BEGIN DEFERRED;")
        .expect("开启外层只读事务失败");
    let snap_before = crate::query_turns_around(&reader, sid, 2, 1, 1)
        .expect("外层事务内首查应复用快照");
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
    assert_eq!(
        store.get_session_meta(sid).expect("查询 meta 失败"),
        None
    );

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
fn legacy_import_records_missing_usage_gap_unless_marked_no_model_usage() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let make_agy_meta = |sid: &str, mtime: i64| {
        let mut meta = SessionMeta::new(
            sid,
            "antigravity",
            "antigravity:local",
            format!("native-{sid}"),
            format!("AGY {sid}"),
            1_700_000_000_000,
            1_700_000_010_000,
        );
        meta.legacy_source_mtime_ms = Some(mtime);
        meta
    };

    // 1. 第 0 轮完整，第 1 轮缺失 `_acpUsage` / `_metricsRequests` 且未标 `_agyNoModelUsage: true`：
    //    必须写入缺口条目并输出 Partial，绝不输出伪 Complete。
    let sid_missing = "agy-missing-turn-usage";
    let missing_payload = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 300,
                    "uncachedInputTokens": 200,
                    "cachedReadTokens": 100,
                    "outputTokens": 50,
                    "totalTokens": 350
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "有 usage 的第 0 轮" }]
            },
            {
                "id": "t1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": "缺 usage 的第 1 轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_missing, 1000),
        &missing_payload,
    )
    .expect("导入缺 usage 会话失败");
    let proj_missing = store
        .project_token_usage(sid_missing)
        .expect("投影缺 usage 会话失败");
    assert_eq!(
        proj_missing.coverage,
        CoverageStatus::Partial,
        "缺 usage 轮次未标 _agyNoModelUsage=true 时绝不得标为 Complete"
    );
    assert_eq!(proj_missing.total.total_tokens, 350);
    assert_eq!(
        proj_missing.latest_turn, None,
        "最新活跃轮缺 usage 时 latest_turn 必须为 None"
    );

    // 2. 空数值对象 `_acpUsage: {}` 与 `_metricsRequests: { "empty": {} }` 同样必须记缺口阻断伪 Complete。
    let sid_empty_obj = "agy-empty-usage-object";
    let empty_obj_payload = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 200,
                    "uncachedInputTokens": 200,
                    "outputTokens": 40,
                    "totalTokens": 240
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "正常轮" }]
            },
            {
                "id": "t1",
                "status": "completed",
                "_acpUsage": { "source": "transcript" },
                "items": [{ "id": "u1", "type": "userMessage", "content": "空数值 _acpUsage 轮" }]
            },
            {
                "id": "t2",
                "status": "completed",
                "_metricsRequests": { "r-empty": {} },
                "items": [{ "id": "u2", "type": "userMessage", "content": "空数值 _metricsRequests 轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_empty_obj, 1000),
        &empty_obj_payload,
    )
    .expect("导入空数值对象会话失败");
    let proj_empty_obj = store
        .project_token_usage(sid_empty_obj)
        .expect("投影空数值对象会话失败");
    assert_eq!(proj_empty_obj.coverage, CoverageStatus::Partial);
    assert_eq!(proj_empty_obj.total.total_tokens, 240);

    // 3. 显式标记 `_agyNoModelUsage: true` 的纯本地命令轮次不记缺口，整会话允许输出 Complete。
    let sid_no_model = "agy-no-model-usage-allowed";
    let no_model_payload = json!({
        "model": "gemini-3-pro",
        "turns": [
            {
                "id": "t0",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 300,
                    "uncachedInputTokens": 300,
                    "outputTokens": 60,
                    "totalTokens": 360
                },
                "items": [{ "id": "u0", "type": "userMessage", "content": "正常模型轮" }]
            },
            {
                "id": "t1",
                "status": "completed",
                "_agyNoModelUsage": true,
                "items": [{ "id": "u1", "type": "userMessage", "content": "/help 本地命令" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_no_model, 1000),
        &no_model_payload,
    )
    .expect("导入 _agyNoModelUsage 会话失败");
    let proj_no_model = store
        .project_token_usage(sid_no_model)
        .expect("投影 _agyNoModelUsage 会话失败");
    assert_eq!(
        proj_no_model.coverage,
        CoverageStatus::Complete,
        "显式标记 _agyNoModelUsage=true 的轮次不应制造伪缺口"
    );
    assert_eq!(proj_no_model.total.total_tokens, 360);

    // 4. 此前缺 usage 的同轮（t1）晚到补齐 `_metricsRequests` 后，活跃缺口自动清理并恢复 Complete。
    let healed_payload = json!({
        "model": "gemini-3-pro",
        "turns": [
            missing_payload["turns"][0].clone(),
            {
                "id": "t1",
                "status": "completed",
                "_metricsRequests": {
                    "req-t1": { "inputTokens": 150, "outputTokens": 50, "totalTokens": 200 }
                },
                "items": [{ "id": "u1", "type": "userMessage", "content": "晚到补齐的第 1 轮" }]
            }
        ]
    });
    import_legacy_session_json(
        store.connection(),
        &make_agy_meta(sid_missing, 2000),
        &healed_payload,
    )
    .expect("同轮晚到补齐重导失败");
    let proj_healed = store
        .project_token_usage(sid_missing)
        .expect("补齐后投影失败");
    assert_eq!(
        proj_healed.coverage,
        CoverageStatus::Complete,
        "同轮晚到补齐完整细粒度 usage 后应清除活跃缺口恢复 Complete"
    );
    assert_eq!(proj_healed.total.total_tokens, 550);
    assert_eq!(
        proj_healed
            .latest_turn
            .expect("补齐后应有 latest_turn")
            .total_tokens,
        200
    );
}

#[test]
fn legacy_import_spent_requests_preserves_active_turn_attribution_and_max_usage() {
    let store = SessionStore::open_in_memory().expect("打开内存库失败");
    let sid = "claude-spent-overlap-active";

    // 1. 活跃轮 `_metricsRequests` 与顶层 `spentRequests` / 前置 `_metricsRetired` 含相同 `req_id`：
    //    - 顶层 `spentRequests` 带较小旧快照（400+100）绝不得覆写活跃轮（1000+300），更不得把 turn_seq/active_branch 抹成 (None, false)；
    //    - 前置 `_metricsRetired` 带更大 output（450）时，须按分项 max() 保留消费（input=1000, output=450, total=1450）且仍归属活跃轮 0。
    let payload = json!({
        "model": "claude-sonnet-4-5",
        "spentRequests": {
            "req-shared": {
                "inputTokens": 400,
                "outputTokens": 100,
                "cachedInputTokens": 50
            },
            "req-only-retired": {
                "inputTokens": 200,
                "outputTokens": 50
            }
        },
        "turns": [
            {
                "_metricsRetired": true,
                "_metricsRequests": {
                    "req-shared": {
                        "inputTokens": 900,
                        "outputTokens": 450,
                        "cachedInputTokens": 120
                    }
                }
            },
            {
                "id": "turn-0",
                "status": "completed",
                "items": [{ "id": "u0", "type": "userMessage", "content": "活跃轮提问" }],
                "_metricsRequests": {
                    "req-shared": {
                        "inputTokens": 1000,
                        "outputTokens": 300,
                        "cachedInputTokens": 80
                    }
                }
            }
        ]
    });
    let mut meta = make_meta(sid, Some(1_700_000_010_000));
    meta.backend = "claude".into();
    import_legacy_session_json(store.connection(), &meta, &payload).expect("导入重叠请求会话失败");

    let entries = store.list_token_entries(sid).expect("读取账本失败");
    let shared = entries
        .iter()
        .find(|e| e.entry_id == "legacy-req-req-shared")
        .expect("应存在共享 req-shared 条目");
    assert_eq!(
        shared.turn_seq,
        Some(0),
        "顶层 spentRequests 严禁覆盖活跃轮 turn_seq 归属"
    );
    assert!(
        shared.active_branch,
        "顶层 spentRequests 严禁将活跃轮条目降级为 active_branch=false"
    );
    assert_eq!(shared.input_tokens, 1000, "应按 max() 保留较大 input_tokens");
    assert_eq!(shared.output_tokens, 450, "应按 max() 保留较大 output_tokens");
    assert_eq!(
        shared.cached_input_tokens, 120,
        "应按 max() 保留较大 cached_input_tokens"
    );
    assert_eq!(shared.total_tokens, 1450);

    let retired = entries
        .iter()
        .find(|e| e.entry_id == "legacy-req-req-only-retired")
        .expect("应存在纯退役 req-only-retired 条目");
    assert_eq!(retired.turn_seq, None);
    assert!(!retired.active_branch);

    let proj = store.project_token_usage(sid).expect("投影失败");
    assert_eq!(proj.coverage, CoverageStatus::Complete);
    assert_eq!(proj.total.total_tokens, 1450 + 250);
    assert_eq!(
        proj.latest_turn
            .expect("活跃轮归属被保留后 latest_turn 不得丢账")
            .total_tokens,
        1450
    );

    // 2. 验证批量多轮导入（60 轮）在跳过中间 COUNT(*) 后循环末一次性精准回写 turn_count。
    let batch_sid = "batch-import-60-turns";
    let batch_turns: Vec<Value> = (0..60_i64)
        .map(|seq| {
            json!({
                "id": format!("bt-{seq}"),
                "status": "completed",
                "items": [{ "id": format!("bu-{seq}"), "type": "userMessage", "content": format!("第 {seq} 轮") }],
                "usage": { "inputTokens": 10, "outputTokens": 5, "totalTokens": 15 }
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
    let batch_proj = store.project_token_usage(batch_sid).expect("批量投影失败");
    assert_eq!(batch_proj.coverage, CoverageStatus::Complete);
    assert_eq!(batch_proj.total.total_tokens, 60 * 15);
}
