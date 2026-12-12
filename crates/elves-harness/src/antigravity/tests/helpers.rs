//! Antigravity 单元测试共享夹具与辅助函数。
//!
//! 其中 `AUDIT_ACTION_TIMEOUT` 与 `audit_fixture` 使用 `pub(in super::super)`（等价于 `pub(in crate::antigravity)`），
//! 经由 `tests/mod.rs` 重导出，保持同级模块（`deletion`、`runtime_reclaim`、`steering`）原有引用路径不变。

use super::super::*;

pub(super) fn discovery_entry(native_id: &str, updated_at: &str) -> Value {
    json!({"sessionId": native_id, "cwd": "/work/project",
        "title": "原生标题", "updatedAt": updated_at})
}

pub(super) fn edited_discovery_store(config: &EnvConfig) -> SavedStore {
    let mut saved = SavedStore::default();
    assert!(Antigravity::merge_discovered_session(
        &mut saved,
        config,
        &discovery_entry("before-edit", "2026-11-30T01:00:00Z"),
        &json!({})
    ));
    let c = saved
        .conversations
        .get_mut("antigravity-before-edit")
        .unwrap();
    c.native_id = "after-edit".into();
    c.title = "保留用户标题".into();
    c.pinned = true;
    c.permission_mode = Some("bypassPermissions".into());
    c.active_turn_id = Some("managed-turn".into());
    c.turns = vec![json!({"id":"managed-turn","status":"inProgress",
        "items":[{"id":"kept","type":"userMessage"}],"_agyInheritedHistory":true})]
    .into();
    saved
}

// Windows 并行用例的进程启动和首次写盘不计入动作死锁判断；5 秒仍可检测锁重入，避免 2 秒调度抖动误报。
pub(in super::super) const AUDIT_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

pub(in super::super) async fn audit_fixture(
    reply: &str,
    active: bool,
    steering: bool,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    Arc<ActiveRuntime>,
) {
    let (dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", &format!(
            "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}{reply}}});"
        )])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        "audit".into(),
        input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", "audit", true),
        Value::Null,
        false,
        steering,
        false,
    ));
    let c: Conversation = serde_json::from_value(json!({
        "id":"antigravity-audit", "nativeId":"audit", "projectId":null,
        "cwd":dir.path(), "linuxCwd":"",
        "config":{"executable":dir.path().join("missing-agy.exe")},
        "title":"隔离协议验证", "model":"test-model", "effort":"high",
        "permissionMode":"default", "createdAt":1, "updatedAt":1,
        "pinned":false, "unread":false, "deleted":false, "historyLoaded":true,
        "activeTurnId":if active {json!("turn-1")} else {Value::Null},
        "turns":if active {json!([{"id":"turn-1","status":"inProgress","items":[]}])} else {json!([])},
    })).unwrap();
    ag.saved.lock().await.conversations.insert(c.id.clone(), c);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some("antigravity-audit"))
            .await
            .unwrap();
    }
    ag.runtimes
        .lock()
        .await
        .insert("antigravity-audit".into(), rt.clone());
    ag.spawn_runtime_pumps("antigravity-audit".into(), rt.clone(), channels);
    (dir, ag, auth, rt)
}

pub(super) const AUDIT_REJECT: &str = r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,error:{code:-32602,message:"rejected for regression"}}));"#;

pub(super) const AUDIT_ACCEPT: &str =
    r#"console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result:{}}));"#;

pub(super) const ELICITATION_AUDIT: &str = r#"
        if(!q.method){(globalThis.replies??=[]).push(q);return;}
        if(q.method==="initialize")globalThis.capabilities=q.params.clientCapabilities;
        if(q.method==="session/prompt")globalThis.prompts=(globalThis.prompts??0)+1;
        if(q.method==="fixture/emit")for(const frame of q.params.frames)console.log(JSON.stringify(frame));
        console.log(JSON.stringify({id:q.id,result:q.method==="fixture/state"
            ?{replies:globalThis.replies??[],prompts:globalThis.prompts??0,capabilities:globalThis.capabilities}:{}}));
    "#;

pub(super) fn elicitation_frame(id: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"elicitation/create",
        "params":{"sessionId":"audit","mode":"form","message":"请分别作答",
            "requestedSchema":{"type":"object","properties":{
                "branch":{"type":"string","oneOf":[{"const":"a","title":"主分支"},{"const":"b","title":"开发分支"}]},
                "checks":{"type":"array","items":{"anyOf":[{"const":"1","title":"编译"},{"const":"2","title":"测试"}]}},
                "other":{"type":"string","title":"其他说明"}}}}})
}

pub(super) async fn emit_elicitation(runtime: &Arc<ActiveRuntime>, frames: Vec<Value>) {
    runtime
        .client
        .request_with_timeout(
            "fixture/emit",
            json!({"frames":frames}),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
}

pub(super) async fn wait_elicitations(ag: &Antigravity, count: usize) {
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        loop {
            if ag
                .requests
                .lock()
                .await
                .get("antigravity-audit")
                .map_or(0, |map| map.len())
                == count
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

pub(super) async fn elicitation_state(runtime: &ActiveRuntime) -> Value {
    runtime
        .client
        .request_with_timeout("fixture/state", json!({}), Some(AUDIT_ACTION_TIMEOUT))
        .await
        .unwrap()
}
