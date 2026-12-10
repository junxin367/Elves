use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::tempdir;

use crate::{
    CoverageStatus, DEFAULT_DEFER_OUTPUT_BYTES, SCHEMA_VERSION, SessionMeta, SessionStore,
    TokenLedgerEntry, TokenUsageBreakdown, UpsertTurnOptions, deferred_stub_blob_id,
    import_legacy_session_json, init_schema, verify_schema,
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
