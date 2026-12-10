//! Antigravity 被动唤醒 Round 7–12 跨文件水位线、脏恢复、oneshot 撤销与 ACP 错误帧回归测试。

use super::super::*;
use super::helpers::*;

#[tokio::test]
async fn passive_wakeup_round7_regressions_needs_read_stale_guard_and_queue_error_key_preservation()
{
    let (_dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = _dir.path().join("gemini-r7");
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let transcript_path = logs_dir.join("transcript.jsonl");
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    assert_eq!(old_snap.step_index, Some(2));

    // 1) R7-1A：settle_passive_active(settled_tail=None) 归零本地水位后，
    //    sync_local_transcript_from_root 走 needs_read=true 若读到的仍是旧轮 step=2 DONE，
    //    必须拒绝把旧 step=2 写回 last_known_tail 并保持 dirty_since_sync=true 与 pre_dirty_baseline=Some(step=2)。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r7-1",
            "status": "failed",
            "error": { "source": "antigravity", "message": "HTTP 400" },
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] },
                { "id": "agy-error-r7", "type": "error", "source": "antigravity", "message": "旧错" }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        c.passive_wakeup.turn_id = Some("agy-turn-r7-1".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        c.passive_wakeup.baseline_tail = Some(old_snap.cursor());
        // 先记录原失败轮次键 + 旧 ACP 错误键，再由被动唤醒以断连派生键暂停。
        c.remote_queue
            .pause_for_error("agy-turn-r7-1", "原失败轮已暂停");
        c.remote_queue
            .pause_for_error("agy-turn-r7-1:agy-error-r7", "旧错误项已暂停");
        c.remote_queue.paused = false;
        c.remote_queue
            .enqueue(json!({ "prompt": "M-r7" }), now_ms());
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.settle_passive_active(tid, None, true, None, true).await;
    let after_settle = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_settle
            .passive_wakeup
            .pre_dirty_baseline
            .and_then(|c| c.step_index),
        Some(2),
        "无游标收敛必须将进入本波前的基线保留至 pre_dirty_baseline"
    );
    assert!(after_settle.passive_wakeup.dirty_since_sync);
    assert!(after_settle.remote_queue.paused);

    let _ = ag
        .sync_local_transcript_from_root(tid, after_settle, gemini_root.clone())
        .await;
    let after_stale_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_stale_sync.passive_wakeup.last_known_tail.is_none()
            && after_stale_sync.passive_wakeup.dirty_since_sync
            && after_stale_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|c| c.step_index)
                == Some(2),
        "needs_read=true 读到未推进的旧轮 DONE 时，不得清脏或反向写入旧 last_known_tail"
    );

    // 2) R7-1B：磁盘半途刷盘写入 ActiveOrPending 中间行时，sync_local_transcript_from_root 同样不得清脏或抹掉 pre_dirty_baseline。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_stale_sync, gemini_root.clone())
        .await;
    let after_partial_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_partial_sync.passive_wakeup.last_known_tail.is_none()
            && after_partial_sync.passive_wakeup.dirty_since_sync
            && after_partial_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|c| c.step_index)
                == Some(2),
        "半途 ActiveOrPending 刷盘同步不得清脏或抹掉 pre_dirty_baseline"
    );

    // 真正写入推进后的 step=4 DONE 后，同步即成功捕获并清脏。
    std::fs::write(
        &transcript_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"新推进中间行"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"新推进完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_partial_sync, gemini_root.clone())
        .await;
    let after_fresh_sync = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_fresh_sync
            .passive_wakeup
            .last_known_tail
            .and_then(|c| c.step_index),
        Some(4)
    );
    assert!(!after_fresh_sync.passive_wakeup.dirty_since_sync);
    assert!(after_fresh_sync.passive_wakeup.pre_dirty_baseline.is_none());

    // 3) R7-2：派生被动暂停子键不得覆写原 failed/error 错误键，用户恢复队列后 drain_queues 复检不得误重暂停。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.remote_queue.paused = false;
        assert!(
            !c.remote_queue
                .pause_for_error("agy-turn-r7-1", "drain_queues 复检原失败键"),
            "原失败轮次键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
        );
        assert!(
            !c.remote_queue.pause_for_error(
                "agy-turn-r7-1:agy-error-r7",
                "drain_queues 复检旧 ACP 错误键"
            ),
            "原 ACP 错误项键被派生断连子键之后仍须保持去重，不得误重暂停已恢复的队列"
        );
        assert!(!c.remote_queue.paused);
    }
}

#[tokio::test]
async fn handle_session_update_acp_error_chunk_does_not_fake_passive_active_and_pauses_queue() {
    let (_dir, ag, _auth, _rt) = audit_fixture("", false, true).await;
    let tid = "antigravity-audit";
    let turn_id = "agy-turn-live-err";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": turn_id,
            "status": "completed",
            "turnStartedAtMs": 1_000,
            "completedAt": 2_000,
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "检查" }] }
            ]
        })]
        .into();
        c.active_turn_id = None;
        c.passive_wakeup.clear_active();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.published_events.lock().unwrap().clear();

    // 1) 空闲态收到孤立 ACP 错误帧：拆成独立 error 项并通过 item/updated 推送，但不误触发被动活跃态。
    let err_text =
        "FAILED_PRECONDITION (code 400): User location is not supported for the API use.";
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
        }),
    )
    .await;
    let idle_conv = ag.conversation(tid).await.unwrap();
    assert!(
        !idle_conv.active(),
        "孤立错误帧不得把空闲会话误标为被动活跃态"
    );
    assert_eq!(idle_conv.turns[0]["items"][1]["type"], "error");
    assert_eq!(idle_conv.turns[0]["items"][1]["message"], err_text);
    assert!(ag.published_events.lock().unwrap().iter().any(|ev| {
        ev["method"] == "item/updated"
            && ev["params"]["item"]["type"] == "error"
            && ev["params"]["item"]["message"] == err_text
    }));

    // 2) 运行中轮次在正文后收到错误帧并以 end_turn 收尾：前序正文收尾且不拼接错误，同时暂停后续排队消息。
    let active_turn_id = "agy-turn-active-err";
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns.push(json!({
            "id": active_turn_id,
            "status": "inProgress",
            "turnStartedAtMs": 3_000,
            "items": [
                { "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "继续审查" }] }
            ]
        }));
        c.active_turn_id = Some(active_turn_id.into());
        c.remote_queue
            .enqueue(json!({ "prompt": "下一条排队消息" }), 3_100);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "等待审查结果返回。" }
        }),
    )
    .await;
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": format!("\n⚠ {err_text}\n") }
        }),
    )
    .await;
    ag.finish_turn(tid, active_turn_id, Ok(json!({ "stopReason": "end_turn" })))
        .await;

    let finished = ag.conversation(tid).await.unwrap();
    let items = finished.turns[1]["items"].as_array().unwrap();
    assert_eq!(items[1]["type"], "agentMessage");
    assert_eq!(items[1]["text"], "等待审查结果返回。");
    assert_eq!(items[2]["type"], "error");
    assert_eq!(items[2]["message"], err_text);
    assert!(
        finished.remote_queue.paused,
        "以实时 ACP 错误帧收尾的轮次必须暂停后续排队消息"
    );
}

#[tokio::test]
async fn passive_wakeup_round8_regressions_cross_file_watermark_dirty_recovery_and_no_transcript_retry()
 {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r8");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_path = logs_dir.join("transcript.jsonl");

    // 1) R8-1A：多轮非脏会话重读遇到半途 ActiveOrPending 刷盘时，必须保留旧基线到 pre_dirty_baseline，
    //    磁盘后续完成落盘新 DONE 后可正常清脏，绝不进入 (dirty=true, pre_dirty_baseline=None) 永久锁死。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![
            json!({
                "id": "agy-turn-r8-1",
                "status": "completed",
                "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
            }),
            json!({
                "id": "agy-turn-r8-2",
                "status": "completed",
                "items": [{ "id": "u2", "type": "userMessage", "content": [{ "type": "text", "text": "第二轮" }] }]
            }),
        ]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
            "\n"
        ),
    )
    .unwrap();
    let c_before_partial = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_before_partial, gemini_root.clone())
        .await;
    let after_partial = ag.conversation(tid).await.unwrap();
    assert!(after_partial.passive_wakeup.dirty_since_sync);
    assert_eq!(
        after_partial
            .passive_wakeup
            .pre_dirty_baseline
            .and_then(|cur| cur.step_index),
        Some(2),
        "非脏重读遇到半途 ActiveOrPending 置脏前必须保留旧基线到 pre_dirty_baseline"
    );
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第一轮完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"第二轮半途落盘"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_partial, gemini_root.clone())
        .await;
    let recovered_1a = ag.conversation(tid).await.unwrap();
    assert!(
        !recovered_1a.passive_wakeup.dirty_since_sync
            && recovered_1a
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(4),
        "多轮会话在磁盘落盘新 DONE 后必须正常清脏并捕获 step=4"
    );

    // 2) R8-3B：双文件同毫秒交错落盘（transcript_full.jsonl 先落盘 step=6 DONE，transcript.jsonl 同时间戳先半途 ActiveOrPending），
    //    随后仅 transcript.jsonl 补全为 step=6 DONE 且 transcript_full.jsonl 未再变化（!needs_read）时，必须由 !needs_read O(1) 尾读自愈清脏。
    let t_dual = std::time::SystemTime::now();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        let prev_mtime = c.local_transcript_mtime_ms;
        let prev_len = c.local_transcript_len;
        c.passive_wakeup
            .mark_dirty_for_new_work(prev_mtime, prev_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"第二轮完成"}"#,
            "\n",
            r#"{"step_index":5,"type":"USER_INPUT","status":"DONE","content":"第三轮"}"#,
            "\n",
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮完整完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    std::fs::write(
        &compact_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"RUN"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full_path)
        .unwrap()
        .set_modified(t_dual)
        .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact_path)
        .unwrap()
        .set_modified(t_dual)
        .unwrap();
    let c_before_dual = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_before_dual, gemini_root.clone())
        .await;
    let after_half_dual = ag.conversation(tid).await.unwrap();
    assert!(
        after_half_dual.passive_wakeup.dirty_since_sync
            && after_half_dual.passive_wakeup.last_known_tail.is_none(),
        "compact 半行 JSON 导致 ActiveOrPending 时必须保持脏态"
    );
    // 仅更新 compact 完成落盘（保持 full 的 mtime/len 不变，使下一次 sync 命中 !needs_read）
    std::fs::write(
        &compact_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"第三轮紧凑完成"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact_path)
        .unwrap()
        .set_modified(t_dual + std::time::Duration::from_millis(20))
        .unwrap();
    let synced_dual = ag
        .sync_local_transcript_from_root(tid, after_half_dual, gemini_root.clone())
        .await;
    assert!(!synced_dual, "full 未变化应走 !needs_read 路径");
    let after_dual_heal = ag.conversation(tid).await.unwrap();
    assert!(
        !after_dual_heal.passive_wakeup.dirty_since_sync
            && after_dual_heal
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(6),
        "!needs_read 路径必须在推进门禁放行后自愈清脏并捕获 step=6"
    );

    // 3) R8-2B：settle_passive_active(None) 回退保存同源 canonical 水位时，
    //    即使旧轮 compact 比 full 晚 50ms，sync_local_transcript_from_root 也必须拒绝误采旧 DONE。
    let t_old_full = std::time::SystemTime::now() - std::time::Duration::from_secs(3);
    let t_old_compact = t_old_full + std::time::Duration::from_millis(50);
    std::fs::write(
        &full_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6完整"}"#,
    )
    .unwrap();
    std::fs::write(
        &compact_path,
        r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮6紧凑"}"#,
    )
    .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&full_path)
        .unwrap()
        .set_modified(t_old_full)
        .unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&compact_path)
        .unwrap()
        .set_modified(t_old_compact)
        .unwrap();
    let (_, old_full_mtime, old_full_len) =
        local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = old_full_mtime;
        c.local_transcript_len = old_full_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.turn_id = Some("agy-turn-r8-2".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        c.passive_wakeup.baseline_tail = c
            .passive_wakeup
            .effective_baseline(c.local_transcript_mtime_ms, c.local_transcript_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_skew_settle = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_skew_settle, gemini_root.clone())
        .await;
    let after_skew_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_skew_sync.passive_wakeup.dirty_since_sync
            && after_skew_sync.passive_wakeup.last_known_tail.is_none(),
        "compact 比 full 晚 50ms 的同一旧轮不得击穿同源 canonical 水位防护"
    );

    // 4) R8-1B：新建会话首轮尚未落盘转录即失败，第 2 轮（turns.len()==2）首次成功落盘时，
    //    不受 `turns.len() <= 1` 误拦，经 `confirmed_no_transcript_on_disk` / `allow_unbaselined_idle_capture` 正常首捕并清脏。
    let _ = std::fs::remove_file(&full_path);
    let _ = std::fs::remove_file(&compact_path);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 模拟重启后第 2 轮派发前 sync 确认磁盘尚无任何转录文件，再调用 mark_dirty_for_new_work。
    let c_no_file = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_no_file, gemini_root.clone())
        .await;
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        assert!(
            c.passive_wakeup.confirmed_no_transcript_on_disk,
            "磁盘确认无转录文件后必须记录 confirmed_no_transcript_on_disk"
        );
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第2轮首次落盘"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"第2轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let c_after_retry_write = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_after_retry_write, gemini_root.clone())
        .await;
    let recovered_1b = ag.conversation(tid).await.unwrap();
    assert!(
        !recovered_1b.passive_wakeup.dirty_since_sync
            && recovered_1b
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(2),
        "首轮无转录失败后第 2 轮（turns.len()>=2）首次落盘必须正常捕获 step=2 并清脏"
    );
}

#[tokio::test]
async fn passive_wakeup_round9_regressions_settle_gen_toctou_unreachable_root_and_unbaselined_dirty_recovery()
 {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r9");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R9-3：根目录不可达（如 WSL 停机 / 9P 瞬断）时，sync_local_transcript_from_root 绝不得误置 confirmed_no_transcript_on_disk=true。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let unreachable_root = dir.path().join("nonexistent-wsl-root");
    let c_snap = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_snap, unreachable_root)
        .await;
    assert!(
        !ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .confirmed_no_transcript_on_disk,
        "根目录不可达时绝不能误将已有会话标为 confirmed_no_transcript_on_disk=true"
    );

    // 2) R9-4：spawn_capture_idle_transcript_tail 必须核对 passive_settle_gen，
    //    并发经历被动唤醒激活并 settle_passive_active(None) 后，旧尾捕获不得反向清脏写回旧 step。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"旧轮完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let old_snap = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r9-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "第一轮" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = old_snap.mtime_ms;
        c.local_transcript_len = old_snap.file_len;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(old_snap.cursor());
        c.passive_wakeup
            .mark_dirty_for_new_work(old_snap.mtime_ms, old_snap.file_len);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 触发异步尾捕获（此时磁盘仍停留 step=2，进入 20ms 重试窗口）。
    ag.spawn_capture_idle_transcript_tail(tid);
    // 在重试完成前，模拟并发推进到 step=4 并经历一次被动唤醒 + settle_passive_active(None)（递增 passive_settle_gen）。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.turn_id = Some("agy-turn-r9-1".into());
        c.passive_wakeup.started_at_ms = Some(now_ms());
        let _ = ag.bump_passive_settle_gen(tid);
    }
    ag.settle_passive_active(tid, None, true, None, false).await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    let after_race = ag.conversation(tid).await.unwrap();
    assert!(
        after_race.passive_wakeup.dirty_since_sync
            && after_race.passive_wakeup.last_known_tail.is_none(),
        "并发被动唤醒已递增 passive_settle_gen 后，早先派发的 spawn_capture_idle_transcript_tail 绝不得反向清脏"
    );

    // 3) R9-5A：处于 `(dirty=true, pre_dirty_baseline=None, allow_unbaselined=false)` 时，
    //    首次读到来源不明的 IdleYielded(step=4) 应保持脏态并锚定 pre_dirty_baseline=Some(step=4)，
    //    下一次真正推进到 step=6 时正常清脏；且一次性 allow_unbaselined 在第二波激活时必须撤销。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_stuck = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_stuck, gemini_root.clone())
        .await;
    let after_anchor = ag.conversation(tid).await.unwrap();
    assert!(
        after_anchor.passive_wakeup.dirty_since_sync
            && after_anchor.passive_wakeup.last_known_tail.is_none()
            && after_anchor
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(4),
        "来源不明的 IdleYielded(step=4) 必须保守保持脏态并锚定 pre_dirty_baseline=Some(4)"
    );
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"第一轮"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2完成"}"#,
            "\n",
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","status":"DONE","content":"推进完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_anchor, gemini_root.clone())
        .await;
    let after_heal_5a = ag.conversation(tid).await.unwrap();
    assert!(
        !after_heal_5a.passive_wakeup.dirty_since_sync
            && after_heal_5a
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(6),
        "锚定 pre_dirty_baseline 后磁盘推进到 step=6 必须正常清脏"
    );
    // 验证一次性 allow_unbaselined 在跨波进入 Wave 2 时被撤销。
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        pw.allow_unbaselined_idle_capture = true;
        pw.dirty_authorization_consumed = true;
        pw.on_enter_passive_wave();
        assert!(!pw.allow_unbaselined_idle_capture);
        assert!(!pw.dirty_authorization_consumed);
    }

    // 4) R9-2A & R9-2B：转录越过 32 MiB 后，from_canonical_watermark 基线可经 canonical_any 正常清脏，
    //    且 rewound_transcript_len 在越过 32 MiB 后能被 probe_passive_transcript_tail 放行并由 sync 清零。
    let large_base_len: u64 = 33 * 1024 * 1024;
    {
        let mut f = std::fs::File::create(&full_path).unwrap();
        f.set_len(large_base_len).unwrap();
        use std::io::{Seek, Write};
        f.seek(std::io::SeekFrom::End(0)).unwrap();
        f.write_all(
            b"\n{\"step_index\":10,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\xE5\xAE\x8C\xE6\x88\x90\"}\n",
        )
        .unwrap();
    }
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_transcript_mtime_ms = 1_000;
        c.local_transcript_len = 31 * 1024 * 1024;
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        c.passive_wakeup.pre_dirty_baseline = Some(
            local_store::TranscriptTailCursor::from_canonical_watermark(1_000, 31 * 1024 * 1024),
        );
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let large_probe = ag.probe_passive_transcript_tail(tid).await;
    assert_eq!(
        large_probe.state,
        local_store::TranscriptTailState::IdleYielded,
        "文件越过 32 MiB 且大于 rewound_transcript_len 时 probe_passive_transcript_tail 不得永久返回 Unknown"
    );
    assert_eq!(large_probe.step_index, Some(10));
    let c_large = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_large, gemini_root.clone())
        .await;
    let after_large_sync = ag.conversation(tid).await.unwrap();
    assert!(
        !after_large_sync.passive_wakeup.dirty_since_sync
            && after_large_sync
                .passive_wakeup
                .last_known_tail
                .and_then(|cur| cur.step_index)
                == Some(10),
        "越过 32 MiB 后 from_canonical_watermark 必须经 canonical_any 正常清脏并捕获 step=10"
    );
    assert!(
        after_large_sync.rewound_transcript_len.is_none(),
        "越过 32 MiB 且大于旧回退水位后 sync_local_transcript_from_root 必须清零 rewound_transcript_len"
    );
}

#[tokio::test]
async fn passive_wakeup_round10_regressions_oneshot_allow_revocation_stale_db_watermark_and_large_rewind_sync()
 {
    let (dir, ag, _auth, rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r10");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");
    let compact_path = logs_dir.join("transcript.jsonl");

    // 1) R10-2：新建会话（confirmed_no_transcript_on_disk=true）启动 Turn 1 后紧接进入 Wave 1，
    //    on_enter_passive_wave() 必须撤销一次性许可与 confirmed_no_transcript_on_disk，
    //    绝不让 Wave 1 settle_passive_active(None) 后的同步误采 Turn 1 旧 DONE (step=2) 清脏。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r10-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup = PassiveWakeupState::new_without_transcript();
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert!(c.passive_wakeup.allow_unbaselined_idle_capture);
        assert!(c.passive_wakeup.dirty_authorization_consumed);
        assert!(!c.passive_wakeup.confirmed_no_transcript_on_disk);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 续跑中" }
        }),
    )
    .await;
    let during_wave1 = ag.conversation(tid).await.unwrap();
    assert!(during_wave1.passive_wakeup.is_active());
    assert!(
        !during_wave1.passive_wakeup.allow_unbaselined_idle_capture,
        "进入 Wave 1 时必须撤销 Turn 1 的一次性无基线许可"
    );
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1_settle = ag.conversation(tid).await.unwrap();
    assert!(
        !after_wave1_settle
            .passive_wakeup
            .allow_unbaselined_idle_capture
    );
    let _ = ag
        .sync_local_transcript_from_root(tid, after_wave1_settle, gemini_root.clone())
        .await;
    let after_stale_t1_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_stale_t1_sync.passive_wakeup.dirty_since_sync
            && after_stale_t1_sync.passive_wakeup.last_known_tail.is_none()
            && after_stale_t1_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(2),
        "Wave 1 未刷盘前读到 Turn 1 旧 DONE(step=2) 必须保持脏态并锚定 pre_dirty_baseline=Some(2)"
    );

    // 验证 record_observed_tail(ActiveOrPending) 与 RewoundInPlace 同样受一次性撤销保护。
    {
        let mut pw = PassiveWakeupState::default();
        let active_snap = local_store::TranscriptTailSnapshot {
            state: local_store::TranscriptTailState::ActiveOrPending,
            step_index: Some(3),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            canonical_mtime_ms: Some(1_000),
            canonical_file_len: 100,
        };
        pw.record_observed_tail(&active_snap, None, None);
        assert!(pw.allow_unbaselined_idle_capture);
        assert!(pw.dirty_authorization_consumed);
        pw.on_enter_passive_wave();
        assert!(!pw.allow_unbaselined_idle_capture);

        let mut rw_pw = PassiveWakeupState::default();
        rw_pw.dirty_since_sync = true;
        rw_pw.allow_unbaselined_idle_capture = true;
        rw_pw.mark_dirty_for_new_work(0, 0);
        assert!(rw_pw.allow_unbaselined_idle_capture);
        assert!(rw_pw.dirty_authorization_consumed);
        rw_pw.on_enter_passive_wave();
        assert!(!rw_pw.allow_unbaselined_idle_capture);
        let done_snap = local_store::TranscriptTailSnapshot {
            state: local_store::TranscriptTailState::IdleYielded,
            step_index: Some(4),
            file_len: 200,
            mtime_ms: 2_000,
            is_compact: false,
            canonical_mtime_ms: Some(2_000),
            canonical_file_len: 200,
        };
        assert!(
            !rw_pw.can_capture_idle_tail(&done_snap),
            "撤销许可后即使 rewound_transcript_len 仍存在也不得绕过一次性门禁放行旧 DONE"
        );
    }

    // 2) R10-3：受管轮次 dispatch_turn_releasing 启动后必须失效持久化到 DB 的旧水位 local_transcript_mtime_ms/len
    //    （同时运行期 pre_dirty_baseline 完整保留），防止服务重启后拿陈旧水位误放行旧 DONE。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.local_transcript_mtime_ms = 1_234_567;
        c.local_transcript_len = 9_876;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    {
        let lc = ag.lifecycle_gate.read().await;
        let g = ag.lock(tid).await.lock_owned().await;
        let mut guard_slot = Some(g);
        let mut lc_slot = Some(lc);
        let _ = ag
            .dispatch_turn_releasing(
                tid,
                &rt,
                &json!({ "prompt": "测试水位失效" }),
                None,
                &mut guard_slot,
                &mut lc_slot,
            )
            .await
            .unwrap();
    }
    let after_dispatch = ag.conversation(tid).await.unwrap();
    assert_eq!(
        (
            after_dispatch.local_transcript_mtime_ms,
            after_dispatch.local_transcript_len
        ),
        (0, 0),
        "dispatch_turn_releasing 必须失效持久化旧水位以防服务重启后 Fail-Open"
    );
    assert_eq!(
        after_dispatch
            .passive_wakeup
            .pre_dirty_baseline
            .map(|cur| (cur.mtime_ms, cur.file_len)),
        Some((1_234_567, 9_876)),
        "运行期 pre_dirty_baseline 仍须完整保留启动前旧水位"
    );
    // 等待测试夹具 turn 结束再测 R10-4。
    tokio::time::timeout(Duration::from_secs(3), async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .expect("测试夹具受管轮次应在短时间内结束");

    // 3) R10-4：transcript_full.jsonl 越过 32 MiB 且 transcript.jsonl <= 32 MiB 时，
    //    sync_local_transcript_strict_for_edit 与 !needs_read 均按无上限同源文件长度清零 rewound_transcript_len。
    let large_len: u64 = 33 * 1024 * 1024;
    {
        let mut f = std::fs::File::create(&full_path).unwrap();
        f.set_len(large_len).unwrap();
        use std::io::{Seek, Write};
        f.seek(std::io::SeekFrom::End(0)).unwrap();
        f.write_all(
            b"\n{\"step_index\":8,\"type\":\"PLANNER_RESPONSE\",\"status\":\"DONE\",\"content\":\"33MiB\"}\n",
        )
        .unwrap();
    }
    std::fs::write(
        &compact_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"回退后消息"}"#,
            "\n",
            r#"{"step_index":8,"type":"PLANNER_RESPONSE","status":"DONE","content":"紧凑版回复"}"#,
            "\n"
        ),
    )
    .unwrap();
    let (_, compact_mtime, compact_len) =
        local_store::find_local_transcript_file(&gemini_root, "audit").unwrap();
    assert!(compact_len < 31 * 1024 * 1024);
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_for_edit = ag.conversation(tid).await.unwrap();
    ag.sync_local_transcript_strict_for_edit(tid, &c_for_edit)
        .await
        .unwrap();
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .rewound_transcript_len
            .is_none(),
        "sync_local_transcript_strict_for_edit 必须按无上限同源 full 长度清零 rewound_transcript_len"
    );
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.local_transcript_mtime_ms = compact_mtime;
        c.local_transcript_len = compact_len;
        c.rewound_transcript_len = Some(31 * 1024 * 1024);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    let c_no_read = ag.conversation(tid).await.unwrap();
    let synced = ag
        .sync_local_transcript_from_root(tid, c_no_read, gemini_root.clone())
        .await;
    assert!(!synced);
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .rewound_transcript_len
            .is_none(),
        "!needs_read 路径在 canonical_len 越过回退水位时也必须清零 rewound_transcript_len"
    );
}

#[tokio::test]
async fn passive_wakeup_round11_regressions_local_dirty_fail_closed_oneshot_pre_dirty_and_rewind_no_resurrect()
 {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r11");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R11-1：本机 Windows 实例在 dirty_since_sync=true && baseline_tail=None 时，
    //    probe_advanced_idle_tail 绝不得传递 local_started_at_ms 绕过 Fail-Closed 提前收敛。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n",
            r#"{"step_index":3,"type":"USER_INPUT","status":"DONE","content":"Turn2"}"#,
            "\n",
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn2刚落盘"}"#,
            "\n"
        ),
    )
    .unwrap();
    let snap4 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        assert!(c.config.is_local(), "夹具必须为本机实例");
        c.turns = vec![json!({
            "id": "agy-turn-r11-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.dirty_since_sync = true;
        c.passive_wakeup.turn_id = Some("agy-turn-r11-1".into());
        c.passive_wakeup.started_at_ms = Some(snap4.mtime_ms.saturating_add(10));
        c.passive_wakeup.baseline_tail = None;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    assert!(
        ag.probe_advanced_idle_tail(tid).await.is_none(),
        "本机实例在 dirty_since_sync=true && baseline_tail=None 时必须 Fail-Closed，不得放行旧 DONE"
    );

    // 2) R11-2：多轮会话 Turn 1(step=2) -> Turn 2(dirty, pre=2) -> 未捕 step=4 即进入 Wave 1 -> settle(None) -> sync，
    //    on_enter_passive_wave() 必须撤销已消费的 pre_dirty_baseline=Some(2)，防止 sync 误采 Turn 2 的 step=4 清脏；
    //    且连续 Turn 2 -> Turn 3 时 mark_dirty_for_new_work 同样必须撤销已消费的 pre_dirty_baseline=Some(2)。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(2),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        c.passive_wakeup.mark_dirty_for_new_work(0, 0);
        assert_eq!(
            c.passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index),
            Some(2)
        );
        assert!(c.passive_wakeup.dirty_authorization_consumed);
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 紧随 Turn 2 启动" }
        }),
    )
    .await;
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .passive_wakeup
            .pre_dirty_baseline
            .is_none(),
        "进入 Wave 1 时必须撤销 Turn 2 已消费的 pre_dirty_baseline=Some(2)"
    );
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1 = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, after_wave1, gemini_root.clone())
        .await;
    let after_sync = ag.conversation(tid).await.unwrap();
    assert!(
        after_sync.passive_wakeup.dirty_since_sync
            && after_sync.passive_wakeup.last_known_tail.is_none()
            && after_sync
                .passive_wakeup
                .pre_dirty_baseline
                .and_then(|cur| cur.step_index)
                == Some(4)
            && !after_sync.passive_wakeup.dirty_authorization_consumed,
        "Wave 1 事后同步读到 Turn 2 旧 DONE(step=4) 必须维持脏态并锚定为未消费的 pre_dirty_baseline=Some(4)"
    );

    {
        let mut pw = PassiveWakeupState::default();
        pw.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(2),
            file_len: 100,
            mtime_ms: 1_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        pw.mark_dirty_for_new_work(0, 0);
        assert_eq!(pw.pre_dirty_baseline.and_then(|c| c.step_index), Some(2));
        pw.mark_dirty_for_new_work(0, 0);
        assert!(
            pw.pre_dirty_baseline.is_none() && !pw.allow_unbaselined_idle_capture,
            "连续脏态受管轮次不得续借前序轮次已消费的 pre_dirty_baseline"
        );
    }

    // 3) R11-3：RewoundInPlace 后首轮重发消费一次性许可；未越过旧长度前再派发 Turn 3 / compact
    //    绝不得复活 allow_unbaselined_idle_capture，且已捕获 last_known_tail 不会被清空。
    {
        let mut pw = PassiveWakeupState::default();
        pw.reset_all();
        pw.dirty_since_sync = true;
        pw.allow_unbaselined_idle_capture = true;
        pw.mark_dirty_for_new_work(0, 0);
        assert!(pw.allow_unbaselined_idle_capture);
        assert!(pw.dirty_authorization_consumed);
        pw.mark_dirty_for_new_work(0, 0);
        assert!(
            !pw.allow_unbaselined_idle_capture && pw.pre_dirty_baseline.is_none(),
            "RewoundInPlace 首轮之后再发新轮不得复活已消费的无基线许可"
        );
        pw.reset_all();
        pw.last_known_tail = Some(local_store::TranscriptTailCursor {
            step_index: Some(10),
            file_len: 5_500,
            mtime_ms: 2_000,
            is_compact: false,
            from_canonical_watermark: false,
        });
        pw.mark_dirty_for_new_work(0, 0);
        assert_eq!(
            pw.pre_dirty_baseline.and_then(|c| c.step_index),
            Some(10),
            "已有 last_known_tail 时不得被 rewound 状态误清"
        );
        assert!(!pw.allow_unbaselined_idle_capture);
    }
}

#[tokio::test]
async fn passive_wakeup_round12_regressions_dirty_canonical_no_resurrect_and_edit_sync_settle_gen_guard()
 {
    let (dir, ag, _auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let gemini_root = dir.path().join("gemini-r12");
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root.clone());
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join("audit")
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    let full_path = logs_dir.join("transcript_full.jsonl");

    // 1) R12-1A：脏态经 sync 写回旧 local_transcript_mtime_ms/len 后进入 Wave 1（on_enter_passive_wave 撤销授权并置 consumed=false），
    //    Wave 1 经 settle_passive_active(None) 退出时绝不得拿旧 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
    std::fs::write(
        &full_path,
        concat!(
            r#"{"step_index":1,"type":"USER_INPUT","status":"DONE","content":"Turn1"}"#,
            "\n",
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","content":"Turn1完成"}"#,
            "\n"
        ),
    )
    .unwrap();
    let snap2 = local_store::read_local_transcript_tail_snapshot(&gemini_root, "audit");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.turns = vec![json!({
            "id": "agy-turn-r12-1",
            "status": "completed",
            "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "Turn1" }] }]
        })]
        .into();
        c.active_turn_id = None;
        c.local_projection_version = TRANSCRIPT_PROJECTION_VERSION;
        c.history_loaded = true;
        c.passive_wakeup.reset_all();
        c.passive_wakeup.last_known_tail = Some(snap2.cursor());
        c.passive_wakeup
            .mark_dirty_for_new_work(snap2.mtime_ms, snap2.file_len);
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 前端刷新读到旧 Turn 1 文件，写回 local_transcript_mtime_ms/len 但保持 dirty=true, consumed=true。
    let c_dirty = ag.conversation(tid).await.unwrap();
    let _ = ag
        .sync_local_transcript_from_root(tid, c_dirty, gemini_root.clone())
        .await;
    let after_stale_read = ag.conversation(tid).await.unwrap();
    assert!(after_stale_read.local_transcript_mtime_ms > 0);
    assert!(after_stale_read.passive_wakeup.dirty_since_sync);
    // 进入 Wave 1（on_enter_passive_wave 撤销授权并把 consumed 归 false），随后无游标收敛。
    ag.handle_session_update(
        tid,
        &json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Wave 1 续跑" }
        }),
    )
    .await;
    ag.settle_passive_active(tid, None, true, None, false).await;
    let after_wave1_settle = ag.conversation(tid).await.unwrap();
    assert!(
        after_wave1_settle.passive_wakeup.dirty_since_sync
            && after_wave1_settle
                .passive_wakeup
                .pre_dirty_baseline
                .is_none()
            && after_wave1_settle
                .passive_wakeup
                .last_canonical_watermark
                .is_none(),
        "脏态经 on_enter_passive_wave 撤销授权后，settle_passive_active(None) 绝不得拿旧 local_transcript_mtime_ms 复活 pre_dirty_baseline"
    );

    // 2) R12-1B：处于 Fail-Closed 脏态 (dirty=true, pre=None, allow=false, consumed=false) 时，
    //    mark_dirty_for_new_work 绝不得拿残留 local_transcript_mtime_ms/len 复活 pre_dirty_baseline。
    {
        let mut pw = PassiveWakeupState::default();
        pw.dirty_since_sync = true;
        pw.mark_dirty_for_new_work(1_000, 100);
        assert!(
            pw.pre_dirty_baseline.is_none()
                && pw.last_canonical_watermark.is_none()
                && !pw.allow_unbaselined_idle_capture,
            "脏态下 mark_dirty_for_new_work 绝不得复活旧 local_transcript_mtime_ms/len"
        );
    }

    // 3) R12-2：sync_local_transcript_strict_for_edit 读盘期间若并发发生被动唤醒并收敛（passive_settle_gen 变化），
    //    必须外层直接返回 409，绝不拿过期读盘覆写刚清零的 local_transcript_mtime_ms/len。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.passive_wakeup.reset_all();
        c.local_transcript_mtime_ms = 0;
        c.local_transcript_len = 0;
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
    }
    // 在 sync_local_transcript_strict_for_edit 执行期间抢先推进 passive_settle_gen：
    // 为稳定触发读盘后写锁前代次变化，先持住 saved 锁让 edit sync 停在获取 saved 锁处，期间递增 passive_settle_gen。
    let c_for_edit = ag.conversation(tid).await.unwrap();
    let saved_guard = ag.saved.lock().await;
    let ag_clone = ag.clone();
    let edit_sync_task = tokio::spawn(async move {
        ag_clone
            .sync_local_transcript_strict_for_edit(tid, &c_for_edit)
            .await
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ = ag.bump_passive_settle_gen(tid);
    drop(saved_guard);
    let edit_err = edit_sync_task.await.unwrap().expect_err(
        "并发 passive_settle_gen 变化时 sync_local_transcript_strict_for_edit 必须返回 409",
    );
    assert!(
        edit_err.to_string().contains("核对期间发生了新的原生执行"),
        "错误信息应明确提示并发原生执行: {edit_err}"
    );
    let after_aborted_edit = ag.conversation(tid).await.unwrap();
    assert_eq!(
        (
            after_aborted_edit.local_transcript_mtime_ms,
            after_aborted_edit.local_transcript_len
        ),
        (0, 0),
        "被 409 拒绝的过期编辑同步绝不得覆写已清零的 local_transcript_mtime_ms/len"
    );
}
