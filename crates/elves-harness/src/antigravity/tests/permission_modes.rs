//! Antigravity 权限模式专项回归测试（P0-4、P1 方案 A 待生效与轮次结束自动分离、P2 审批卡顶部内联提示）。

use super::super::*;
use super::helpers::*;

const AUDIT_ACCEPT_SCRIPT: &str = "require('readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;if(q.method==='fixture/ready'){console.log(JSON.stringify({id:q.id,result:{ready:true}}));return;}console.log(JSON.stringify({id:q.id,result:{ok:true}}));});";

async fn attach_standalone_runtime(
    ag: &Arc<Antigravity>,
    tid: &str,
    native_id: &str,
    dangerously_skip_permissions: bool,
    initial_acp_mode: &str,
) -> Arc<ActiveRuntime> {
    let (client, channels) = spawn_node_acp_client(AUDIT_ACCEPT_SCRIPT).await;
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        native_id.to_owned(),
        None,
        Value::Null,
        false,
        true,
        dangerously_skip_permissions,
    ));
    rt.set_active_acp_mode(initial_acp_mode);
    ag.runtimes.lock().await.insert(tid.to_owned(), rt.clone());
    ag.spawn_runtime_pumps(tid.to_owned(), rt.clone(), channels);
    rt
}

#[tokio::test]
async fn current_mode_update_protects_bypass_and_publishes_normal_mode_revision() {
    let (_dir, ag, _auth, rt) = audit_fixture(
        "console.log(JSON.stringify({id:q.id,result:{ok:true}}));",
        false,
        true,
    )
    .await;
    let tid = AUDIT_THREAD_ID;

    // 1) 普通模式 + 普通运行时收到合法 current_mode_update：同步更新权限、递增 permission_revision 并广播设置变更。
    ag.published_events.lock().unwrap().clear();
    ag.handle_session_update_for_runtime(
        tid,
        Some(&rt),
        &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "auto" }),
    )
    .await;
    let after_normal = ag.conversation(tid).await.unwrap();
    assert_eq!(after_normal.permission_mode.as_deref(), Some("auto"));
    assert_eq!(after_normal.permission_revision, 1);
    assert_eq!(rt.effective_permission_mode(), "auto");
    let settings_ev = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| ev["method"] == "thread/settings/updated")
        .cloned()
        .expect("普通模式变化必须广播 thread/settings/updated");
    assert_eq!(settings_ev["params"]["threadId"], tid);
    assert_eq!(
        settings_ev["params"]["instanceId"],
        after_normal.config.instance_id()
    );
    assert_eq!(settings_ev["params"]["permissionMode"], "auto");
    assert_eq!(settings_ev["params"]["permissionRevision"], 1);
    assert_eq!(settings_ev["params"]["appliesTo"], "immediate");
    assert_eq!(settings_ev["params"]["permissionPending"], false);
    assert_eq!(
        settings_ev["params"]["nativeSettings"]["permissionMode"],
        "auto"
    );

    // 2) 会话已设为 bypassPermissions 时收到常规 current_mode_update：严禁覆写会话权限，但同步记录底层普通 runtime 模式。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("bypassPermissions".into());
        conv.permission_revision = 5;
    }
    ag.published_events.lock().unwrap().clear();
    ag.handle_session_update_for_runtime(
        tid,
        Some(&rt),
        &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "accept-edits" }),
    )
    .await;
    let after_bypass_conv = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_bypass_conv.permission_mode.as_deref(),
        Some("bypassPermissions"),
        "bypassPermissions 会话绝不得被 current_mode_update 回退"
    );
    assert_eq!(after_bypass_conv.permission_revision, 5);
    assert_eq!(
        rt.effective_permission_mode(),
        "accept-edits",
        "底层普通 runtime 实时模式槽位应记录最新常规 mode"
    );
    let pending_refresh_ev = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| ev["method"] == "thread/settings/updated")
        .cloned()
        .expect("待切入无限制期间底层普通宿主变更常规模式时应同步刷新待生效 nativeSettings");
    assert_eq!(
        pending_refresh_ev["params"]["permissionMode"], "bypassPermissions",
        "刷新待生效说明时绝不得回退已选无限制权限"
    );
    assert_eq!(pending_refresh_ev["params"]["permissionRevision"], 5);
    assert_eq!(pending_refresh_ev["params"]["permissionPending"], true);
    assert_eq!(
        pending_refresh_ev["params"]["nativeSettings"]["permissionMode"],
        "accept-edits"
    );

    // 3) 无限制运行时（dangerously_skip_permissions = true）收到常规 current_mode_update：严禁覆写会话权限。
    rt.client.close().await;
    let bypass_rt = attach_standalone_runtime(&ag, tid, "audit", true, "default").await;
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("default".into());
        conv.permission_revision = 7;
    }
    ag.published_events.lock().unwrap().clear();
    ag.handle_session_update_for_runtime(
        tid,
        Some(&bypass_rt),
        &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "auto" }),
    )
    .await;
    let after_bypass_rt = ag.conversation(tid).await.unwrap();
    assert_eq!(
        after_bypass_rt.permission_mode.as_deref(),
        Some("default"),
        "dangerously_skip_permissions=true 运行时推来的常规 mode 不得覆写会话权限"
    );
    assert_eq!(after_bypass_rt.permission_revision, 7);
    assert_eq!(bypass_rt.effective_permission_mode(), "bypassPermissions");
    assert!(!has_published_event(&ag, "thread/settings/updated"));
    bypass_rt.client.close().await;
}

#[tokio::test]
async fn insert_recovered_uses_instance_default_permission_mode() {
    let dir = tempfile::tempdir().unwrap();
    crate::storage::test_write(
        dir.path(),
        crate::storage::Domain::InstancePreferences,
        serde_json::to_string(&json!({
            "instances": {
                "antigravity:local": {
                    "defaultPermissionMode": "bypassPermissions"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let bridge =
        Arc::new(crate::session_store_bridge::SessionStoreBridge::open_in_dir(dir.path()).unwrap());
    let local_meta = crate::session_store_bridge::build_session_store_meta(
        "antigravity-recovered-local",
        "antigravity",
        "antigravity",
        "antigravity:local".into(),
        "native-recovered-local",
        "重建本机会话",
        1_000,
        2_000,
    );
    let local_gen = bridge.next_mirror_generation_for(
        "antigravity-recovered-local",
        crate::session_store_bridge::MirrorGenerationKind::Content,
    );
    let mut local_dirty = crate::session_store_bridge::TurnDirtyLog::default();
    local_dirty.mark_full();
    bridge
        .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
            content_generation: local_gen,
            meta: local_meta,
            turns: crate::turn_cache::wrap_turns(vec![simple_completed_turn("t-1", "u-1", "你好")]),
            dirty: local_dirty,
            prev_active_len: None,
            prev_updated_at_ms: None,
        })
        .await
        .unwrap();

    let wsl_cfg = EnvConfig {
        distribution: "unset".into(),
        user: "tester".into(),
        executable: "agy".into(),
    };
    let wsl_instance_id = wsl_cfg.instance_id();
    let wsl_meta = crate::session_store_bridge::build_session_store_meta(
        "antigravity-recovered-wsl",
        "antigravity",
        "antigravity",
        wsl_instance_id,
        "native-recovered-wsl",
        "重建未配置 WSL 会话",
        1_000,
        2_000,
    );
    let wsl_gen = bridge.next_mirror_generation_for(
        "antigravity-recovered-wsl",
        crate::session_store_bridge::MirrorGenerationKind::Content,
    );
    let mut wsl_dirty = crate::session_store_bridge::TurnDirtyLog::default();
    wsl_dirty.mark_full();
    bridge
        .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
            content_generation: wsl_gen,
            meta: wsl_meta,
            turns: crate::turn_cache::wrap_turns(vec![simple_completed_turn(
                "t-2", "u-2", "hello",
            )]),
            dirty: wsl_dirty,
            prev_active_len: None,
            prev_updated_at_ms: None,
        })
        .await
        .unwrap();

    let mut saved = SavedStore::default();
    let mut existing_wsl =
        test_conversation("antigravity-existing-wsl", "native-existing-wsl", wsl_cfg);
    existing_wsl.permission_mode = Some("auto".into());
    saved
        .conversations
        .insert(existing_wsl.id.clone(), existing_wsl);

    let deletions = crate::session_deletion::Store::new(dir.path(), "antigravity").unwrap();
    let (_eager, changed) = Antigravity::reconcile_saved_from_session_store(
        dir.path(),
        &mut saved,
        &deletions,
        &bridge,
    );
    assert!(changed);
    assert_eq!(
        saved.conversations["antigravity-recovered-local"]
            .permission_mode
            .as_deref(),
        Some("bypassPermissions"),
        "insert_recovered 必须采纳实例已配置的默认权限模式 bypassPermissions"
    );
    assert_eq!(
        saved.conversations["antigravity-recovered-wsl"]
            .permission_mode
            .as_deref(),
        Some("default"),
        "未显式配置默认权限的实例回退 default"
    );
}

#[tokio::test]
async fn set_permissions_idle_vs_active_pending_and_turn_end_auto_settle() {
    let (_dir, ag, auth, rt_idle) = audit_fixture(
        "console.log(JSON.stringify({id:q.id,result:{ok:true}}));",
        false,
        true,
    )
    .await;
    let tid = AUDIT_THREAD_ID;

    // 1) 空闲会话从无限制（dangerously_skip_permissions=true）切出到 auto：立即分离旧宿主并返回 immediate。
    rt_idle.client.close().await;
    let idle_bypass_rt = attach_standalone_runtime(&ag, tid, "audit", true, "default").await;
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().permission_mode =
            Some("bypassPermissions".into());
    }
    let idle_out = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "auto" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(idle_out["appliesTo"], "immediate");
    assert_eq!(idle_out["permissionPending"], false);
    assert!(idle_out["pendingReason"].is_null());
    assert_eq!(idle_out["nativeSettings"]["permissionMode"], "auto");
    assert!(idle_out["nativeSettings"]["changes"]["permissionMode"].is_null());
    assert!(
        !ag.runtimes.lock().await.contains_key(tid),
        "空闲切出无限制后旧宿主必须立即分离"
    );
    let detail_idle = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_idle["thread"]["nativeSettings"]["permissionMode"],
        "auto"
    );
    assert!(detail_idle["thread"]["nativeSettings"]["changes"]["permissionMode"].is_null());
    idle_bypass_rt.client.close().await;

    // 2) 运行中会话从 auto 切入 bypassPermissions：返回 nextTurn + pending 定稿文案，本轮 finish_turn 后自动分离并转正。
    let active_normal_rt = attach_standalone_runtime(&ag, tid, "audit", false, "auto").await;
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("auto".into());
        conv.active_turn_id = Some("turn-active-1".into());
        conv.turns = vec![json!({
            "id": "turn-active-1",
            "status": "inProgress",
            "items": [],
            "_pendingPrompts": 1
        })]
        .into();
    }
    let pending_in = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    let expected_in_reason = "当前轮次（含运行中引导）仍按“自动执行”执行，本轮结束后自动生效。";
    assert_eq!(pending_in["appliesTo"], "nextTurn");
    assert_eq!(pending_in["permissionPending"], true);
    assert_eq!(pending_in["pendingReason"], expected_in_reason);
    assert_eq!(pending_in["nativeSettings"]["permissionMode"], "auto");
    assert_eq!(
        pending_in["nativeSettings"]["changes"]["permissionMode"]["requested"],
        "bypassPermissions"
    );
    assert_eq!(
        pending_in["nativeSettings"]["changes"]["permissionMode"]["state"],
        "pending"
    );
    assert_eq!(
        pending_in["nativeSettings"]["changes"]["permissionMode"]["reason"],
        expected_in_reason
    );
    assert!(
        ag.runtimes.lock().await.contains_key(tid),
        "运行中切入无限制不得中断当前运行中宿主"
    );
    let detail_pending = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_pending["thread"]["nativeSettings"]["changes"]["permissionMode"]["reason"],
        expected_in_reason
    );

    ag.published_events.lock().unwrap().clear();
    ag.finish_turn(
        tid,
        "turn-active-1",
        Ok(json!({ "stopReason": "end_turn" })),
    )
    .await;
    assert!(
        !ag.runtimes.lock().await.contains_key(tid),
        "本轮结束后必须自动分离权限组不匹配的旧宿主"
    );
    let settled_ev = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| ev["method"] == "thread/settings/updated")
        .cloned()
        .expect("本轮结束分离旧宿主后必须广播 thread/settings/updated 转正事件");
    assert_eq!(settled_ev["params"]["permissionMode"], "bypassPermissions");
    assert_eq!(settled_ev["params"]["appliesTo"], "immediate");
    assert_eq!(settled_ev["params"]["permissionPending"], false);
    assert_eq!(
        settled_ev["params"]["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
    assert!(settled_ev["params"]["nativeSettings"]["changes"]["permissionMode"].is_null());
    let detail_settled = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert!(detail_settled["thread"]["nativeSettings"]["changes"]["permissionMode"].is_null());
    active_normal_rt.client.close().await;

    // 3) 运行中无限制会话切出到 default：返回无限制待生效定稿文案，本轮结束后自动分离并广播转正。
    let active_bypass_rt = attach_standalone_runtime(&ag, tid, "audit", true, "default").await;
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("bypassPermissions".into());
        conv.active_turn_id = Some("turn-active-2".into());
        conv.turns = vec![json!({
            "id": "turn-active-2",
            "status": "inProgress",
            "items": [],
            "_pendingPrompts": 1
        })]
        .into();
    }
    let pending_out = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "default" }),
            &auth,
        )
        .await
        .unwrap();
    let expected_out_reason = "当前轮次仍按“无限制”执行，本轮结束后自动生效。";
    assert_eq!(pending_out["appliesTo"], "nextTurn");
    assert_eq!(pending_out["permissionPending"], true);
    assert_eq!(pending_out["pendingReason"], expected_out_reason);
    assert_eq!(
        pending_out["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(
        pending_out["nativeSettings"]["changes"]["permissionMode"]["requested"],
        "default"
    );
    assert_eq!(
        pending_out["nativeSettings"]["changes"]["permissionMode"]["reason"],
        expected_out_reason
    );

    ag.published_events.lock().unwrap().clear();
    ag.finish_turn(
        tid,
        "turn-active-2",
        Ok(json!({ "stopReason": "end_turn" })),
    )
    .await;
    assert!(
        !ag.runtimes.lock().await.contains_key(tid),
        "无限制运行中切出后，本轮结束应自动分离旧无限制宿主"
    );
    let settled_out_ev = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| ev["method"] == "thread/settings/updated")
        .cloned()
        .expect("无限制切出转正必须广播 thread/settings/updated");
    assert_eq!(settled_out_ev["params"]["permissionMode"], "default");
    assert_eq!(settled_out_ev["params"]["appliesTo"], "immediate");
    assert_eq!(settled_out_ev["params"]["permissionPending"], false);
    assert!(settled_out_ev["params"]["nativeSettings"]["changes"]["permissionMode"].is_null());
    active_bypass_rt.client.close().await;
}

#[tokio::test]
async fn map_permission_request_with_context_and_pending_refresh_on_set_permissions() {
    let hook_params = json!({
        "toolCall": {
            "toolCallId": "tc-hook-1",
            "title": "Run shell command",
            "kind": "execute",
            "rawInput": { "CommandLine": "rm -rf /tmp/demo" }
        },
        "_meta": {
            "antigravity": {
                "permissionReason": "force_ask"
            }
        },
        "options": [
            { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "reject_once", "kind": "reject_once", "name": "Reject" }
        ]
    });
    let mapped_hook = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-1",
        &hook_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("bypassPermissions"),
            runtime_skip_permissions: true,
            runtime_effective_mode: Some("bypassPermissions"),
        },
    );
    let hook_hint = mapped_hook.elves_request["params"]["approvalHeaderHint"]
        .as_str()
        .expect("无限制命中 force_ask 必须输出 approvalHeaderHint");
    assert_eq!(
        hook_hint,
        "命中本地 PreToolUse 钩子强制询问（force_ask），需单次确认"
    );
    assert!(!hook_hint.starts_with("无限制模式"));
    assert!(
        mapped_hook.elves_request["params"]
            .get("approvalDescription")
            .is_none(),
        "有 approvalHeaderHint 时 approvalDescription 必须为空"
    );

    let sensitive_file_params = json!({
        "toolCall": {
            "toolCallId": "tc-file-1",
            "title": "Edit settings",
            "kind": "edit",
            "rawInput": { "TargetFile": ".gemini/config/settings.json" }
        },
        "options": [
            { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "reject_once", "kind": "reject_once", "name": "Reject" }
        ]
    });
    let mapped_sensitive = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-2",
        &sensitive_file_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("bypassPermissions"),
            runtime_skip_permissions: true,
            runtime_effective_mode: Some("bypassPermissions"),
        },
    );
    let sensitive_hint = mapped_sensitive.elves_request["params"]["approvalHeaderHint"]
        .as_str()
        .unwrap();
    assert_eq!(
        sensitive_hint,
        "命中敏感路径或本地 Ask 规则保护（.gemini/config/settings.json），需单次确认"
    );
    assert!(
        mapped_sensitive.elves_request["params"]
            .get("approvalDescription")
            .is_none()
    );

    let generic_once_params = json!({
        "toolCall": {
            "toolCallId": "tc-once-1",
            "title": "Run command",
            "kind": "execute",
            "rawInput": { "CommandLine": "git status" }
        },
        "options": [
            { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "reject_once", "kind": "reject_once", "name": "Reject" }
        ]
    });
    let mapped_generic = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-3",
        &generic_once_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("bypassPermissions"),
            runtime_skip_permissions: true,
            runtime_effective_mode: Some("bypassPermissions"),
        },
    );
    assert_eq!(
        mapped_generic.elves_request["params"]["approvalHeaderHint"],
        "命中本地 PreToolUse 钩子、Ask 规则或权限上限，需单次确认"
    );
    assert!(
        mapped_generic.elves_request["params"]
            .get("approvalDescription")
            .is_none()
    );

    let auto_review_params = json!({
        "toolCall": {
            "toolCallId": "tc-auto-1",
            "title": "Write file",
            "kind": "edit",
            "rawInput": { "TargetFile": "/etc/hosts" }
        },
        "_meta": {
            "antigravity": {
                "autoReview": {
                    "decision": "escalated",
                    "mode": "auto",
                    "trigger": { "type": "default_grant", "detail": "write_file(/)" }
                }
            }
        },
        "options": [
            { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "allow_always", "kind": "allow_always", "name": "Always allow" },
            { "optionId": "reject_once", "kind": "reject_once", "name": "Reject" }
        ]
    });
    // 待生效切入无限制：approvalHeaderHint 优先展示待生效原因且清空 approvalDescription。
    let mapped_pending = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-4",
        &auto_review_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("bypassPermissions"),
            runtime_skip_permissions: false,
            runtime_effective_mode: Some("auto"),
        },
    );
    assert_eq!(
        mapped_pending.elves_request["params"]["approvalHeaderHint"],
        "当前轮次仍按“自动执行”执行，本轮结束后自动生效"
    );
    assert!(
        mapped_pending.elves_request["params"]
            .get("approvalDescription")
            .is_none()
    );

    // 常规 auto 模式：不设置 approvalHeaderHint，完整保留原有 approvalDescription。
    let mapped_normal_auto = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-5",
        &auto_review_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("auto"),
            runtime_skip_permissions: false,
            runtime_effective_mode: Some("auto"),
        },
    );
    assert!(
        mapped_normal_auto.elves_request["params"]
            .get("approvalHeaderHint")
            .is_none()
    );
    assert_eq!(
        mapped_normal_auto.elves_request["params"]["approvalDescription"],
        "超出自动模式默认授权范围（write_file(/)）"
    );

    // 集成测试：挂起审批期间调用 setPermissions 切入无限制，原地刷新挂起请求的 approvalHeaderHint 并清除副标题；
    // 切回 auto 后还原原 approvalDescription。
    let (_dir, ag, auth, rt) = audit_fixture(
        "console.log(JSON.stringify({id:q.id,result:{ok:true}}));",
        true,
        true,
    )
    .await;
    let tid = AUDIT_THREAD_ID;
    rt.set_active_acp_mode("auto");
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().permission_mode = Some("auto".into());
    }
    ag.handle_incoming_request(
        tid,
        &rt,
        AcpIncomingRequest {
            id: json!(801),
            method: "session/request_permission".into(),
            params: auto_review_params,
        },
    )
    .await;
    let before_detail = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    let before_req = &before_detail["thread"]["requests"][0];
    assert!(before_req["params"].get("approvalHeaderHint").is_none());
    assert_eq!(
        before_req["params"]["approvalDescription"],
        "超出自动模式默认授权范围（write_file(/)）"
    );

    ag.published_events.lock().unwrap().clear();
    ag.command(
        "setPermissions",
        &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
        &auth,
    )
    .await
    .unwrap();
    assert!(
        has_published_event(&ag, "remote/requestsChanged"),
        "刷新挂起审批卡顶部提示后必须广播 remote/requestsChanged"
    );
    let pending_detail = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    let pending_req = &pending_detail["thread"]["requests"][0];
    assert_eq!(
        pending_req["params"]["approvalHeaderHint"],
        "当前轮次仍按“自动执行”执行，本轮结束后自动生效"
    );
    assert!(pending_req["params"].get("approvalDescription").is_none());

    ag.published_events.lock().unwrap().clear();
    ag.command(
        "setPermissions",
        &json!({ "threadId": tid, "permissionMode": "auto" }),
        &auth,
    )
    .await
    .unwrap();
    assert!(
        has_published_event(&ag, "remote/requestsChanged"),
        "撤回待生效状态后必须再次广播 remote/requestsChanged 还原挂起审批视图"
    );
    let reverted_detail = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    let reverted_req = &reverted_detail["thread"]["requests"][0];
    assert!(reverted_req["params"].get("approvalHeaderHint").is_none());
    assert_eq!(
        reverted_req["params"]["approvalDescription"],
        "超出自动模式默认授权范围（write_file(/)）"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn protect_unsettled_native_wait_sidebar_native_settings_and_multifile_sensitive_path() {
    // 1) 多文件审批中第 2 个文件命中敏感路径时，必须识别该敏感文件而非漏判为首个普通文件。
    let multifile_params = json!({
        "toolCall": {
            "toolCallId": "tc-multi-1",
            "title": "Edit files",
            "kind": "edit",
            "locations": [
                { "path": "src/app.ts" },
                { "path": ".git/config" }
            ]
        },
        "options": [
            { "optionId": "allow_once", "kind": "allow_once", "name": "Allow once" },
            { "optionId": "reject_once", "kind": "reject_once", "name": "Reject" }
        ]
    });
    let mapped_multi = projection::map_permission_request_with_context(
        "antigravity-t1",
        "req-multi-1",
        &multifile_params,
        projection::AgyPermissionRequestContext {
            requested_mode: Some("bypassPermissions"),
            runtime_skip_permissions: true,
            runtime_effective_mode: Some("bypassPermissions"),
        },
    );
    assert_eq!(
        mapped_multi.elves_request["params"]["approvalHeaderHint"],
        "命中敏感路径或本地 Ask 规则保护（.git/config），需单次确认"
    );

    // 2) 未结算后台任务/唤醒保护：主轮结束后若仍有未落定后台任务（has_pending_native_wait），
    //    finish_turn 与 setPermissions 均不得提前 session/close 误杀连接，且侧栏聚合同步投影 pending nativeSettings；
    //    待后台任务落定后再调用 settle_pending_permission_runtime_if_idle 即自动分离旧宿主并转正。
    let (_dir, ag, auth, rt) = audit_fixture(
        "console.log(JSON.stringify({id:q.id,result:{ok:true}}));",
        false,
        true,
    )
    .await;
    let tid = AUDIT_THREAD_ID;
    rt.set_active_acp_mode("auto");
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("auto".into());
        conv.turns = vec![json!({
            "id": "turn-bg-1",
            "status": "completed",
            "items": [{
                "id": "cmd-bg-1",
                "type": "commandExecution",
                "status": "completed",
                "backgroundTaskId": "audit/task-1"
            }]
        })]
        .into();
    }

    let switch_res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        switch_res["appliesTo"], "nextTurn",
        "存在未落定后台等待时不得强行 session/close 分离连接"
    );
    assert_eq!(switch_res["permissionPending"], true);
    assert!(ag.runtimes.lock().await.contains_key(tid));

    // 侧栏轻量聚合必须同步投影相同的 pending nativeSettings，防止切换会话首帧跳变。
    let mut sidebar = json!({ "recent": [], "pinned": [], "projects": [] });
    ag.merge_sidebar_instances_lightweight(&mut sidebar, None)
        .await;
    let sidebar_row = sidebar["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == tid)
        .expect("侧栏 recent 必须包含测试会话");
    assert_eq!(
        sidebar_row["nativeSettings"]["changes"]["permissionMode"]["state"],
        "pending"
    );
    assert_eq!(sidebar_row["nativeSettings"]["permissionMode"], "auto");

    // 标记后台任务落定后，调用 settle_pending_permission_runtime_if_idle 自动分离旧宿主并广播转正。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        let mut updated_turns: Vec<Value> = conv.turns.iter().cloned().collect();
        updated_turns[0]["items"][0]["backgroundStatus"] = json!("completed");
        conv.turns = updated_turns.into();
    }
    ag.published_events.lock().unwrap().clear();
    ag.settle_pending_permission_runtime_if_idle(tid).await;
    assert!(
        !ag.runtimes.lock().await.contains_key(tid),
        "后台等待落定后必须自动摘除旧权限组宿主"
    );
    assert!(
        has_published_event(&ag, "thread/settings/updated"),
        "摘除旧宿主后必须广播 thread/settings/updated 转正"
    );
    rt.client.close().await;
}

#[tokio::test]
async fn detached_mismatched_runtime_broadcasts_settled_permission_immediately() {
    let (_dir, ag, auth, rt) = audit_fixture(
        "console.log(JSON.stringify({id:q.id,result:{ok:true}}));",
        false,
        true,
    )
    .await;
    let tid = AUDIT_THREAD_ID;
    rt.set_active_acp_mode("default");
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(tid).unwrap();
        conv.permission_mode = Some("default".into());
        conv.turns = vec![json!({
            "id": "turn-timer-1",
            "status": "completed",
            "items": [{
                "id": "cmd-timer-1",
                "type": "commandExecution",
                "status": "completed",
                "backgroundTaskId": "audit/task-2"
            }]
        })]
        .into();
    }

    // 1) 后台定时器等待期间切为无限制：进入 permissionPending: true
    let switch_res = ag
        .command(
            "setPermissions",
            &json!({ "threadId": tid, "permissionMode": "bypassPermissions" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(switch_res["permissionPending"], true);

    // 2) 模拟后台定时器唤醒落盘后经 transcript_sync_evict / 死连接摘除 / 空闲回收直接移除旧普通宿主（skip=false）：
    //    notify_permission_settled_on_runtime_detached 必须当场补发 thread/settings/updated（permissionPending: false），杜绝滞留待生效
    ag.published_events.lock().unwrap().clear();
    let detached = ag
        .runtimes
        .lock()
        .await
        .remove(tid)
        .expect("旧普通宿主应存在");
    ag.notify_permission_settled_on_runtime_detached(tid, detached.dangerously_skip_permissions)
        .await;

    let settled_ev = ag
        .published_events
        .lock()
        .unwrap()
        .iter()
        .find(|ev| ev["method"] == "thread/settings/updated")
        .cloned()
        .expect("移除与会话权限组不一致的旧宿主后必须立即广播 thread/settings/updated 转正");
    assert_eq!(settled_ev["params"]["threadId"], tid);
    assert_eq!(settled_ev["params"]["permissionMode"], "bypassPermissions");
    assert_eq!(settled_ev["params"]["permissionPending"], false);
    assert_eq!(settled_ev["params"]["appliesTo"], "immediate");
    assert!(
        settled_ev["params"]["nativeSettings"]["changes"]["permissionMode"].is_null(),
        "旧宿主移除后 nativeSettings.changes.permissionMode 必须清空"
    );

    let read_after = ag.detail_authorized(tid, Some(&auth)).await.unwrap();
    assert_eq!(read_after["thread"]["permissionMode"], "bypassPermissions");
    assert!(
        read_after["thread"]["nativeSettings"]["changes"]["permissionMode"].is_null(),
        "read_thread 同步确认待生效状态已彻底解除"
    );

    // 3) 若被移除的宿主权限组本就与当前已保存权限一致（skip=true == bypassPermissions），不得发出冗余广播
    ag.published_events.lock().unwrap().clear();
    ag.notify_permission_settled_on_runtime_detached(tid, true)
        .await;
    assert!(
        !has_published_event(&ag, "thread/settings/updated"),
        "权限组本就一致的宿主摘除不应广播冗余 thread/settings/updated"
    );

    detached.client.close().await;
}

#[test]
fn external_discovered_session_inherits_configured_instance_default_permission_mode() {
    let config = EnvConfig::default();
    let mut saved = SavedStore::default();
    let imported = Antigravity::merge_discovered_session_with_default_permission(
        &mut saved,
        &config,
        &discovery_entry("cli-ext-bypass", "2026-12-25T06:00:00Z"),
        &json!({ "projects": [] }),
        Some("bypassPermissions"),
    );
    assert!(imported);
    assert_eq!(
        saved.conversations["antigravity-cli-ext-bypass"]
            .permission_mode
            .as_deref(),
        Some("bypassPermissions"),
        "外部 CLI 新建并被首次发现导入的会话必须采纳实例默认无限制权限"
    );
}
