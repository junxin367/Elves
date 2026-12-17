//! Antigravity 单元测试共享夹具与辅助函数。
//!
//! 其中 `AUDIT_ACTION_TIMEOUT` 与 `audit_fixture` 使用 `pub(in super::super)`（等价于 `pub(in crate::antigravity)`），
//! 经由 `tests/mod.rs` 重导出，保持同级模块（`deletion`、`runtime_reclaim`、`steering`）原有引用路径不变。

use std::io::{Seek, SeekFrom, Write};

use base64::Engine as _;

use super::super::*;

pub(super) const AUDIT_THREAD_ID: &str = "antigravity-audit";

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

fn local_env_config(executable: impl Into<String>) -> EnvConfig {
    EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: executable.into(),
    }
}

pub(super) fn default_local_env_config() -> EnvConfig {
    local_env_config(r"C:\agy\bin\agy.exe")
}

pub(super) fn missing_agy_env_config(dir: &Path) -> EnvConfig {
    local_env_config(dir.join("missing-agy.exe").to_string_lossy().into_owned())
}

pub(super) fn test_conversation(
    id: impl Into<String>,
    native_id: impl Into<String>,
    config: EnvConfig,
) -> Conversation {
    Conversation {
        backend: antigravity_backend(),
        id: id.into(),
        native_id: native_id.into(),
        project_id: Value::Null,
        cwd: String::new(),
        linux_cwd: String::new(),
        config,
        title: String::new(),
        model: String::new(),
        effort: String::new(),
        permission_mode: Some("default".into()),
        permission_revision: 0,
        available_modes: vec!["default".into()],
        created_at: 1,
        updated_at: 1,
        pinned: false,
        unread: false,
        deleted: false,
        discovered: false,
        history_loaded: true,
        local_transcript_mtime_ms: 0,
        local_transcript_len: 0,
        local_projection_version: TRANSCRIPT_PROJECTION_VERSION,
        observed_checkpoint_step: None,
        observed_usage_step: None,
        context_updated_at_ms: 0,
        edit_history_head: String::new(),
        token_usage: Value::Null,
        goal: Value::Null,
        supports_native_goal: None,
        supports_native_fork: None,
        supports_native_fork_history: None,
        supports_native_side: None,
        forked_from: None,
        side: None,
        remote_queue: AntigravityQueue::default(),
        active_turn_id: None,
        passive_wakeup: PassiveWakeupState::default(),
        compaction: json!({ "state": "idle" }),
        compaction_model_restore: None,
        superseded_native_ids: Vec::new(),
        rewound_transcript_len: None,
        last_turn_outcome: Value::Null,
        turns: Vec::new().into(),
    }
}

pub(super) fn sync_test_conversation(
    id: &str,
    native_id: &str,
    turns: Vec<Value>,
    discovered: bool,
) -> Conversation {
    let mut conv = test_conversation(id, native_id, EnvConfig::default());
    conv.permission_mode = None;
    conv.available_modes.clear();
    conv.created_at = 1_000;
    conv.updated_at = 1_000;
    conv.discovered = discovered;
    conv.edit_history_head = "agy-head-0".into();
    conv.turns = turns.into();
    conv
}

pub(super) fn test_environment(
    id: &str,
    label: &str,
    distribution: &str,
    user: &str,
    home: &str,
) -> crate::preferences::Environment {
    crate::preferences::Environment {
        id: id.into(),
        label: label.into(),
        distribution: distribution.into(),
        user: user.into(),
        home: home.into(),
        claude_executable: String::new(),
        executables: BTreeMap::new(),
        configured: false,
        error: None,
        codex_home: String::new(),
        claude_home: String::new(),
    }
}

pub(super) fn completed_turn_with_items(id: &str, items: Value) -> Value {
    json!({
        "id": id,
        "status": "completed",
        "turnStartedAtMs": 1_000,
        "completedAt": 2_000,
        "items": items
    })
}

pub(super) fn completed_user_turn(id: &str, user_id: &str, text: &str) -> Value {
    completed_turn_with_items(
        id,
        json!([{ "id": user_id, "type": "userMessage", "content": [{ "type": "text", "text": text }] }]),
    )
}

pub(super) fn simple_completed_turn(id: &str, user_id: &str, text: &str) -> Value {
    json!({
        "id": id,
        "status": "completed",
        "items": [{ "id": user_id, "type": "userMessage", "content": [{ "type": "text", "text": text }] }]
    })
}

pub(super) fn rfc3339_ms(ts: &str) -> u64 {
    u64::try_from(
        chrono::DateTime::parse_from_rfc3339(ts)
            .unwrap()
            .timestamp_millis(),
    )
    .unwrap()
}

pub(super) fn test_png_data_url() -> String {
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(crate::tests::TEST_PNG_1X1)
    )
}

pub(super) fn transcript_logs_dir(gemini_root: &Path, native_id: &str) -> PathBuf {
    let logs_dir = gemini_root
        .join("antigravity-cli")
        .join("brain")
        .join(native_id)
        .join(".system_generated")
        .join("logs");
    std::fs::create_dir_all(&logs_dir).unwrap();
    logs_dir
}

pub(super) fn bind_gemini_logs_dir(
    ag: &Antigravity,
    gemini_root: PathBuf,
    native_id: &str,
) -> PathBuf {
    let logs_dir = transcript_logs_dir(&gemini_root, native_id);
    *ag.test_gemini_root.lock().unwrap() = Some(gemini_root);
    logs_dir
}

pub(super) fn write_jsonl_rows(path: &Path, rows: &[Value]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let content = rows
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    std::fs::write(path, content).unwrap();
}

pub(super) fn write_transcript_rows(
    gemini_root: &Path,
    native_id: &str,
    file_name: &str,
    rows: &[Value],
) -> PathBuf {
    let path = transcript_logs_dir(gemini_root, native_id).join(file_name);
    write_jsonl_rows(&path, rows);
    path
}

pub(super) fn write_sparse_transcript_tail(path: &Path, base_len: u64, tail: &[u8]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let mut file = std::fs::File::create(path).unwrap();
    file.set_len(base_len).unwrap();
    file.seek(SeekFrom::End(0)).unwrap();
    file.write_all(tail).unwrap();
}

pub(super) fn write_fake_node_wrapper(dir: &Path, stem: &str, js_body: &str) -> PathBuf {
    let js_path = dir.join(format!("{stem}.js"));
    std::fs::write(&js_path, js_body).unwrap();
    #[cfg(windows)]
    {
        let cmd = dir.join(format!("{stem}.cmd"));
        std::fs::write(
            &cmd,
            format!("@echo off\r\nnode \"{}\"\r\n", js_path.display()),
        )
        .unwrap();
        cmd
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let sh = dir.join(format!("{stem}.sh"));
        std::fs::write(
            &sh,
            format!("#!/bin/sh\nexec node \"{}\"\n", js_path.display()),
        )
        .unwrap();
        std::fs::set_permissions(&sh, std::fs::Permissions::from_mode(0o755)).unwrap();
        sh
    }
}

async fn spawn_node_acp_client(script: &str) -> (Arc<AcpClient>, AcpChannels) {
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", script])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let (client, channels) = AcpClient::spawn_command(command).await.unwrap();
    client
        .request_with_timeout("fixture/ready", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();
    (client, channels)
}

async fn register_audit_runtime(
    ag: &Arc<Antigravity>,
    conv: Conversation,
    rt: Arc<ActiveRuntime>,
    channels: AcpChannels,
) {
    let id = conv.id.clone();
    ag.saved.lock().await.conversations.insert(id.clone(), conv);
    {
        let mut saved = ag.saved.lock().await;
        ag.persist_locked(&mut saved, Some(&id)).await.unwrap();
    }
    ag.runtimes.lock().await.insert(id.clone(), rt.clone());
    ag.spawn_runtime_pumps(id, rt, channels);
}

// Windows 并行用例的进程启动和首次写盘不计入动作死锁判断；5 秒仍可检测锁重入，避免 2 秒调度抖动误报。
pub(in super::super) const AUDIT_ACTION_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn audit_fixture_with_dir_script(
    make_script: impl FnOnce(&Path) -> String,
    tid: &str,
    native_id: &str,
    title: &str,
    turns: Vec<Value>,
    active_turn_id: Option<&str>,
    steering: bool,
    with_receipt_source: bool,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    Arc<ActiveRuntime>,
) {
    let (dir, auth) = crate::tests::service_dispatch_fixture().await;
    let ag = Antigravity::open_for_test(dir.path()).unwrap();
    let script = make_script(dir.path());
    let (client, channels) = spawn_node_acp_client(&script).await;
    let receipt_source = if with_receipt_source {
        input_receipt::Source::new(dir.path().to_owned(), "antigravity-cli", native_id, true)
    } else {
        None
    };
    let rt = Arc::new(ActiveRuntime::standalone(
        client,
        native_id.to_owned(),
        receipt_source,
        Value::Null,
        false,
        steering,
        false,
    ));
    let mut conv = test_conversation(tid, native_id, missing_agy_env_config(dir.path()));
    conv.cwd = dir.path().to_string_lossy().into_owned();
    conv.title = title.to_owned();
    conv.model = "test-model".into();
    conv.effort = "high".into();
    conv.available_modes.clear();
    conv.local_projection_version = 0;
    conv.compaction = Value::Null;
    conv.active_turn_id = active_turn_id.map(str::to_owned);
    conv.turns = turns.into();
    register_audit_runtime(&ag, conv, rt.clone(), channels).await;
    (dir, ag, auth, rt)
}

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
    let turns = if active {
        vec![json!({"id":"turn-1","status":"inProgress","items":[]})]
    } else {
        Vec::new()
    };
    let active_turn_id = active.then_some("turn-1");
    let script = format!(
        "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{const q=JSON.parse(line);if(q.id===undefined)return;if(q.method==='fixture/ready'){{console.log(JSON.stringify({{id:q.id,result:{{ready:true}}}}));return;}}{reply}}});"
    );
    audit_fixture_with_dir_script(
        move |_| script,
        AUDIT_THREAD_ID,
        "audit",
        "隔离协议验证",
        turns,
        active_turn_id,
        steering,
        true,
    )
    .await
}

pub(super) async fn close_all_runtimes(ag: &Antigravity) {
    for rt in ag.runtimes.lock().await.drain().map(|(_, rt)| rt) {
        rt.client.close().await;
    }
}

pub(super) async fn wait_until_inactive(ag: &Antigravity, tid: &str, timeout: Duration) {
    tokio::time::timeout(timeout, async {
        while ag.conversation(tid).await.unwrap().active() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("会话 {tid} 在 {timeout:?} 内未收敛为空闲"));
}

pub(super) async fn wait_until_active(ag: &Antigravity, tid: &str, timeout: Duration) {
    tokio::time::timeout(timeout, async {
        while !ag.conversation(tid).await.unwrap().active() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("会话 {tid} 在 {timeout:?} 内未进入活跃态"));
}

pub(super) fn assert_api_status(err: &anyhow::Error, expected: u16, context: &str) {
    assert_eq!(
        err.downcast_ref::<ApiError>().map(|e| e.status_code()),
        Some(expected),
        "{context}: {err:#}"
    );
}

pub(super) fn has_published_event(ag: &Antigravity, method: &str) -> bool {
    ag.published_events
        .lock()
        .unwrap()
        .iter()
        .any(|ev| ev["method"] == method)
}

pub(super) async fn enqueue_audit_message(
    ag: &Antigravity,
    tid: &str,
    payload: Value,
    created_at: u64,
) {
    ag.saved
        .lock()
        .await
        .conversations
        .get_mut(tid)
        .unwrap()
        .remote_queue
        .enqueue(payload, created_at);
}

pub(super) async fn start_audit_turn(ag: &Antigravity, tid: &str, turn_id: &str) {
    let mut saved = ag.saved.lock().await;
    let c = saved.conversations.get_mut(tid).unwrap();
    c.turns
        .push(json!({"id": turn_id, "status": "inProgress", "items": []}));
    c.active_turn_id = Some(turn_id.into());
}

pub(super) fn permission_request(
    rpc_id: Value,
    tool_call_id: &str,
    title: &str,
    option_id: &str,
    option_name: &str,
) -> AcpIncomingRequest {
    AcpIncomingRequest {
        id: rpc_id,
        method: "session/request_permission".into(),
        params: json!({
            "toolCall": { "toolCallId": tool_call_id, "title": title },
            "options": [{ "optionId": option_id, "kind": "allow_once", "name": option_name }]
        }),
    }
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
                .get(AUDIT_THREAD_ID)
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
