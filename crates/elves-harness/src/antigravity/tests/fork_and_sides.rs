//! Antigravity ACP 会话分叉（Fork）与 Side 支线会话全链路/边界回归测试。

use super::super::*;
use super::helpers::*;

fn configure_fork_source(c: &mut Conversation, fake_exe: &Path) {
    c.config.executable = fake_exe.to_string_lossy().into_owned();
    c.model = "gemini-4-carbon".into();
    c.effort = "low".into();
    c.permission_mode = Some("accept-edits".into());
    c.supports_native_fork = Some(true);
}

fn build_fake_acp_server_js(
    calls_log: &Path,
    state_path: &Path,
    mode_file: Option<&Path>,
    extra_preamble: &str,
    init_caps_expr: &str,
    method_handlers: &str,
) -> String {
    let calls_path = serde_json::to_string(&calls_log.to_string_lossy().into_owned()).unwrap();
    let state_path_js = serde_json::to_string(&state_path.to_string_lossy().into_owned()).unwrap();
    let mode_decl = match mode_file {
        Some(p) => format!(
            "const modePath = {};",
            serde_json::to_string(&p.to_string_lossy().into_owned()).unwrap()
        ),
        None => "const modePath = null;".to_owned(),
    };
    format!(
        r#"
const fs = require('fs');
const readline = require('readline');
const callsPath = {calls_path};
{mode_decl}
const statePath = {state_path_js};
const DEFAULT_MODELS = {{ currentModelId: 'gemini-4-neon-high', availableModels: [] }};
const DEFAULT_MODES = {{ currentModeId: 'default', availableModes: [{{ id: 'default' }}, {{ id: 'accept-edits' }}, {{ id: 'auto' }}] }};
const BASE_CONFIG_OPTIONS = [
  {{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }}, {{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }}] }},
  {{ id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high', options: [{{ value: 'low', name: 'Low' }}, {{ value: 'high', name: 'High' }}] }}
];
{extra_preamble}
function nextCounter() {{
  let n = 0;
  try {{ n = parseInt(fs.readFileSync(statePath, 'utf8'), 10) || 0; }} catch {{}}
  n += 1;
  fs.writeFileSync(statePath, String(n));
  return n;
}}
function reply(id, result) {{
  console.log(JSON.stringify({{ jsonrpc: '2.0', id, result }}));
}}
readline.createInterface({{ input: process.stdin }}).on('line', line => {{
  let q;
  try {{ q = JSON.parse(line); }} catch {{ return; }}
  if (q.id === undefined) return;
  if (!String(q.method || '').startsWith('fixture/')) {{
    fs.appendFileSync(callsPath, JSON.stringify({{ method: q.method, params: q.params }}) + '\n');
  }}
  const mode = modePath ? fs.readFileSync(modePath, 'utf8').trim() : 'ok';
  if (q.method === 'initialize') {{
    reply(q.id, {{
      protocolVersion: 1,
      agentCapabilities: ({init_caps_expr}),
      agentInfo: {{ name: 'Antigravity ACP Server', version: '1.5.25' }}
    }});
    return;
  }}
  if (q.method === 'authenticate') {{
    reply(q.id, {{}});
    return;
  }}
{method_handlers}
  reply(q.id, {{}});
}});
"#
    )
}

fn read_acp_calls(calls_log: &Path, skip: usize) -> Vec<Value> {
    std::fs::read_to_string(calls_log)
        .unwrap()
        .lines()
        .skip(skip)
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn read_session_prompts(calls_log: &Path, session_id: &str) -> Vec<String> {
    read_acp_calls(calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "session/prompt" && c["params"]["sessionId"] == session_id)
        .map(|c| {
            c["params"]["prompt"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn upsert_side_summaries(cli_dir: &Path, native_ids: &[&str], step_count: i64) {
    let conn = rusqlite::Connection::open(cli_dir.join("conversation_summaries.db")).unwrap();
    conn.execute(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, not_fully_idle INTEGER, status TEXT, step_count INTEGER, nesting_depth INTEGER, app_data_dir TEXT)",
        [],
    )
    .unwrap();
    for nid in native_ids {
        conn.execute(
            "INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, not_fully_idle, status, step_count, nesting_depth, app_data_dir) VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', ?2, 0, 'antigravity-cli')",
            rusqlite::params![nid, step_count],
        )
        .unwrap();
    }
}

fn set_persistent_side_threads(dir: &Path, inst_id: &str, enabled: bool) {
    let pref_db = crate::storage::Database::open(dir).unwrap();
    pref_db
        .write(
            crate::storage::Domain::InstancePreferences,
            &json!({ "instances": { inst_id: { "persistentSideThreads": enabled } } }),
        )
        .unwrap();
}

fn assert_side_system_prompt(prompt: &str, parent_native_id: &str) {
    assert!(prompt.contains("You are in a side conversation"));
    assert!(prompt.contains("read-only reference context"));
    assert!(prompt.contains("Do not continue, execute, or complete"));
    assert!(prompt.contains(&format!("Parent session ID: {parent_native_id}.")));
    assert!(prompt.contains(&format!("{parent_native_id}/")));
    assert!(prompt.contains("<side_conversation_boundary>"));
    assert!(prompt.contains("# Resuming from a compaction"));
    assert!(!prompt.contains("wait for one"));
    assert!(!prompt.contains("first 2 user turns"));
}

fn spawn_steer_queued(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    thread_id: &str,
    message_id: &str,
) -> tokio::task::JoinHandle<anyhow::Result<Value>> {
    let ag = ag.clone();
    let auth = auth.clone();
    let thread_id = thread_id.to_owned();
    let message_id = message_id.to_owned();
    tokio::spawn(async move {
        ag.command(
            "steerQueued",
            &json!({ "threadId": thread_id, "messageId": message_id }),
            &auth,
        )
        .await
    })
}

#[tokio::test]
async fn fork_thread_supports_acp_session_fork_and_enforces_latest_turn_and_inheritance() {
    // 1) 校验 ACP initialize 能力判定（支持 camelCase 与 snake_case，拒绝未宣告或 false）。
    assert!(projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(projection::supports_session_fork(&json!({
        "agentCapabilities": { "session_capabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "load": {} } }
    })));
    assert!(!projection::supports_session_fork(&json!({
        "agentCapabilities": { "sessionCapabilities": { "fork": false } }
    })));
    assert!(projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.28" },
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.27" },
        "agentCapabilities": { "sessionCapabilities": { "fork": {} } }
    })));
    assert!(!projection::supports_session_fork_at_turn(&json!({
        "agentInfo": { "version": "1.5.28" },
        "agentCapabilities": { "sessionCapabilities": { "load": {} } }
    })));

    let (_dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("acp-calls.jsonl");
    let mode_file = fake_gemini.path().join("acp-mode.txt");
    std::fs::write(&mode_file, "ok").unwrap();
    let fork_js = build_fake_acp_server_js(
        &calls_log,
        &fake_gemini.path().join("fork-counter.txt"),
        Some(&mode_file),
        "",
        "({ sessionCapabilities: mode === 'unsupported' ? { resume: {}, close: {}, load: {}, list: {} } : { resume: {}, close: {}, load: {}, list: {}, fork: {} } })",
        r#"
  if (q.method === 'session/fork') {
    if (mode === 'disconnect-on-fork') process.exit(0);
    if (mode === 'rpc-error-on-fork') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, error: { code: -32602, message: 'session fork rejected' } }));
      return;
    }
    const n = nextCounter();
    reply(q.id, {
      sessionId: 'forked-native-' + n,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: [
        ...BASE_CONFIG_OPTIONS,
        { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'auto' }] }
      ]
    });
    return;
  }
  if (q.method === 'session/set_config_option') {
    if (mode === 'fail-option') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, error: { code: -32602, message: 'option rejected' } }));
      return;
    }
    reply(q.id, {
      configOptions: [
        { id: 'model', category: 'model', currentValue: q.params.configId === 'model' ? q.params.value : 'gemini-4-carbon' },
        { id: 'thought_level', category: 'thought_level', currentValue: q.params.configId === 'thought_level' ? q.params.value : 'low' }
      ]
    });
    return;
  }
"#,
    );
    let fake_exe = write_fake_node_wrapper(fake_gemini.path(), "fake-fork-agy", &fork_js);

    // 准备含 2 轮已完成历史的源会话，设置非默认模型/思考深度/权限模式与上下文用量。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        configure_fork_source(c, &fake_exe);
        c.token_usage = json!({ "total": { "totalTokens": 20000 }, "modelContextWindow": 1000000 });
        c.turns = vec![
            json!({
                "id": "turn-1",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "turnCompletedAtMs": 1_700_000_002_000u64,
                "items": [
                    { "id": "u1", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "第一轮问题" }] },
                    { "id": "a1", "type": "agentMessage", "status": "completed", "text": "第一轮回复" }
                ]
            }),
            json!({
                "id": "turn-2",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_010_000u64,
                "turnCompletedAtMs": 1_700_000_012_000u64,
                "items": [
                    { "id": "u2", "type": "userMessage", "sentAtMs": 1_700_000_010_000u64, "content": [{ "type": "text", "text": "第二轮问题" }] },
                    { "id": "a2", "type": "agentMessage", "status": "completed", "text": "第二轮回复" }
                ]
            }),
        ]
        .into();
    }

    // 2) 参数边界：拒绝 worktree / cwd 等目的地字段（400），拒绝较早轮次 turn-1（409），拒绝未知轮次（409）。
    for bad_payload in [
        json!({ "threadId": tid, "cwd": "C:\\other" }),
        json!({ "threadId": tid, "worktree": true }),
        json!({ "threadId": tid, "beforeTurnId": "turn-2" }),
        json!({ "threadId": tid, "turnId": "" }),
    ] {
        let err = ag
            .command("forkThread", &bad_payload, &auth)
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().map(|e| e.status_code()),
            Some(400),
            "非法载荷应返回 400: {bad_payload}"
        );
    }
    let early_err = ag
        .command(
            "forkThread",
            &json!({ "threadId": tid, "turnId": "turn-1" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        early_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    assert!(early_err.to_string().contains("仅支持从最新进度分支"));

    let missing_err = ag
        .command(
            "forkThread",
            &json!({ "threadId": tid, "turnId": "turn-missing" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        missing_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );

    // 3) 运行中与压缩中必须返回 409 拒绝分支。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-2".into());
    }
    let active_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        active_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.compaction = json!({ "state": "running" });
    }
    let compact_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        compact_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().compaction = json!({ "state": "idle" });
    }

    // 4) 从最后一条已结束回复（turn-2）分支成功：继承历史、模型、思考深度、权限模式、上下文占用并设置递增标题与 forkedFrom。
    let forked1 = ag
        .command(
            "forkThread",
            &json!({ "threadId": tid, "turnId": "turn-2" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(forked1["ok"], true);
    assert_eq!(forked1["status"], "created");
    assert_eq!(forked1["sourceThreadId"], tid);
    let fork1_id = forked1["threadId"].as_str().unwrap().to_owned();
    assert_eq!(fork1_id, "antigravity-forked-native-1");
    assert_eq!(forked1["conversationId"], fork1_id);
    assert_eq!(forked1["forkedFrom"]["threadId"], tid);
    assert_eq!(forked1["forkedFrom"]["baseTitle"], "隔离协议验证");
    assert_eq!(forked1["forkedFrom"]["turnId"], "turn-2");
    assert_eq!(forked1["warning"], "");

    let fork1_conv = ag.conversation(&fork1_id).await.unwrap();
    assert_eq!(fork1_conv.title, "隔离协议验证 (2)");
    assert_eq!(fork1_conv.model, "gemini-4-carbon");
    assert_eq!(fork1_conv.effort, "low");
    assert_eq!(fork1_conv.permission_mode.as_deref(), Some("accept-edits"));
    assert_eq!(fork1_conv.turns.len(), 2);
    assert!(
        fork1_conv.turns.iter().all(is_inherited_turn),
        "分支继承历史必须全部标为 _agyInheritedHistory"
    );
    assert!(
        fork1_conv.editable_last_message().is_none(),
        "刚分支未发新消息前，继承末轮不得开放 /rewind 编辑"
    );
    let fork1_view =
        fork1_conv.view_with_capabilities(false, "audit", None, None, None, None, None);
    assert_eq!(fork1_view["capabilities"]["forkThread"], true);
    assert_eq!(fork1_view["capabilities"]["forkHistory"], false);
    assert_eq!(fork1_view["forkedFrom"]["threadId"], tid);

    // 验证发给 ACP 的请求包含 session/fork 及继承选项设置。
    let logged = read_acp_calls(&calls_log, 0);
    assert!(
        logged
            .iter()
            .any(|c| c["method"] == "session/fork" && c["params"]["sessionId"] == "audit")
    );
    assert!(
        logged
            .iter()
            .any(|c| c["method"] == "session/set_config_option"
                && c["params"]["configId"] == "model"
                && c["params"]["value"] == "gemini-4-carbon")
    );
    assert!(
        logged
            .iter()
            .any(|c| c["method"] == "session/set_config_option"
                && c["params"]["configId"] == "thought_level"
                && c["params"]["value"] == "low")
    );
    assert!(
        logged
            .iter()
            .any(|c| c["method"] == "session/set_mode" && c["params"]["modeId"] == "accept-edits")
    );

    // 5) 在新分支上继续二次分支（不传 turnId，等价 /fork）：标题递增为 (3) 且保留原 baseTitle，不产生 (2) (2)。
    let forked2 = ag
        .command("forkThread", &json!({ "threadId": fork1_id }), &auth)
        .await
        .unwrap();
    assert_eq!(forked2["ok"], true);
    let fork2_id = forked2["threadId"].as_str().unwrap().to_owned();
    let fork2_conv = ag.conversation(&fork2_id).await.unwrap();
    assert_eq!(fork2_conv.title, "隔离协议验证 (3)");
    assert_eq!(
        fork2_conv.forked_from.as_ref().unwrap()["threadId"],
        fork1_id
    );
    assert_eq!(
        fork2_conv.forked_from.as_ref().unwrap()["baseTitle"],
        "隔离协议验证"
    );

    // 6) 新分支后续产生仅包含分支点后新步骤的独立 transcript.jsonl 时，merge_local_turns 必须保留 2 轮继承历史并追加新轮次。
    let mut fork1_sync = fork1_conv.clone();
    let new_branch_turns = vec![json!({
        "id": "agy-local-turn-4",
        "status": "completed",
        "turnStartedAtMs": 1_700_000_099_000u64,
        "turnCompletedAtMs": 1_700_000_100_000u64,
        "items": [
            { "id": "u-new", "type": "userMessage", "sentAtMs": 1_700_000_099_000u64, "content": [{ "type": "text", "text": "分支后的新消息" }] },
            { "id": "a-new", "type": "agentMessage", "status": "completed", "text": "分支后的新回复" }
        ]
    })];
    let sync_outcome = fork1_sync.merge_local_turns(new_branch_turns, &[], &[]);
    assert!(sync_outcome.tail_changed);
    assert_eq!(
        fork1_sync.turns.len(),
        3,
        "必须完整保留 2 轮继承历史并追加新分支轮次"
    );
    assert_eq!(fork1_sync.turns[0]["id"], "turn-1");
    assert_eq!(fork1_sync.turns[1]["id"], "turn-2");
    assert_eq!(fork1_sync.turns[2]["id"], "agy-local-turn-4");

    // 7) 创建成功但模型同步失败：不得报整次失败诱发重复创建，应返回 ok:true + warning 且不挂载坏热连接。
    std::fs::write(&mode_file, "fail-option").unwrap();
    let forked_warn = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_warn["ok"], true);
    let warn_id = forked_warn["threadId"].as_str().unwrap();
    assert!(
        forked_warn["warning"]
            .as_str()
            .unwrap()
            .contains("模型或权限同步未确认")
    );
    assert!(
        !ag.runtimes.lock().await.contains_key(warn_id),
        "选项同步失败时应关闭热连接待下次发送重连"
    );

    // 8) 源会话 model/effort 为空且 permissionMode 为 default（与 setup 默认一致）时，不得多发 session/set_config_option / set_mode RPC。
    std::fs::write(&mode_file, "ok").unwrap();
    let before_empty_model_calls = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.model.clear();
        c.effort.clear();
        c.permission_mode = Some("default".into());
    }
    let forked_default = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_default["ok"], true);
    let default_fork_id = forked_default["threadId"].as_str().unwrap().to_owned();
    let default_fork_conv = ag.conversation(&default_fork_id).await.unwrap();
    assert_eq!(
        default_fork_conv.model, "gemini-4-neon",
        "空模型源会话分支后应回填 setup 默认模型"
    );
    assert_eq!(default_fork_conv.effort, "high");
    assert_eq!(
        default_fork_conv.permission_mode.as_deref(),
        Some("default")
    );
    let added_calls = read_acp_calls(&calls_log, before_empty_model_calls);
    assert!(
        !added_calls.iter().any(|c| matches!(
            c["method"].as_str(),
            Some("session/set_config_option" | "session/set_mode")
        )),
        "空模型且默认权限源会话分支不应多发 set_config_option / set_mode: {added_calls:?}"
    );

    // 9) 源会话为 bypassPermissions 时正确继承无限制模式，且热连接以 dangerously_skip_permissions=true 启动。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.permission_mode = Some("bypassPermissions".into());
    }
    let forked_bypass = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    assert_eq!(forked_bypass["ok"], true);
    let bypass_id = forked_bypass["threadId"].as_str().unwrap().to_owned();
    assert_eq!(
        ag.conversation(&bypass_id)
            .await
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("bypassPermissions")
    );
    assert_eq!(
        ag.runtimes
            .lock()
            .await
            .get(&bypass_id)
            .map(|rt| rt.dangerously_skip_permissions),
        Some(true)
    );

    // 10) 旧版 CLI 未宣告 sessionCapabilities.fork：返回 409 并自动将源会话 supports_native_fork 更新为 Some(false)；
    //     随后实时实例级 catalog_supports_fork 变为 Some(true)（如用户手动升级 CLI）时，视图必须优先采用新探测结果。
    //     共享进程池模式下先关停步骤 9 留下的新版共享宿主，模拟真实切换至旧版 CLI 进程。
    ag.acp_pool.shutdown_all(Duration::from_secs(2)).await;
    std::fs::write(&mode_file, "unsupported").unwrap();
    let unsup_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        unsup_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    let downgraded = ag.conversation(tid).await.unwrap();
    assert_eq!(downgraded.supports_native_fork, Some(false));
    assert_eq!(
        downgraded.view_with_capabilities(false, "audit", None, None, Some(true), None, None)["capabilities"]
            ["forkThread"],
        true,
        "实时实例级 catalog_supports_fork=true 必须优先于会话历史落盘的 Some(false)"
    );

    // 11) account_usage 实例汇总跳过 _agyInheritedHistory 继承轮次与尚未产生自有轮次的分支会话：
    //     既不重复计入源会话历史 Token，也不被空自有轮的新分支污染为 totalIncomplete。
    let cfg_for_usage = ag.conversation(tid).await.unwrap().config;
    let inst_id_for_usage = cfg_for_usage.instance_id();
    {
        let mut saved = ag.saved.lock().await;
        for conv_id in [tid, fork1_id.as_str()] {
            if let Some(c) = saved.conversations.get_mut(conv_id) {
                c.turns[0]["_acpUsage"] = json!({
                    "inputTokens": 1000, "outputTokens": 100, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 1100
                });
                c.turns[1]["_acpUsage"] = json!({
                    "inputTokens": 500, "outputTokens": 50, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 550
                });
            }
        }
        // fork1 新增一条自有轮次（200 in + 20 out = 220），其余新分支保持 0 条自有轮次。
        if let Some(c) = saved.conversations.get_mut(fork1_id.as_str()) {
            c.turns.push(json!({
                "id": "fork1-own-turn-3",
                "status": "completed",
                "_acpUsage": {
                    "inputTokens": 200, "outputTokens": 20, "cachedReadTokens": 0, "thoughtTokens": 0, "totalTokens": 220
                },
                "items": [
                    { "id": "u3", "type": "userMessage", "content": [{ "type": "text", "text": "分支新问题" }] },
                    { "id": "a3", "type": "agentMessage", "status": "completed", "text": "分支新答复" }
                ]
            }));
        }
    }
    ag.usage_cache.lock().await.insert(
        inst_id_for_usage.clone(),
        CachedUsage {
            at: Instant::now(),
            response: json!({
                "ok": true,
                "backend": "antigravity",
                "instanceId": inst_id_for_usage,
                "usage": { "source": "antigravity-acp" }
            }),
        },
    );
    let usage_res = ag.account_usage(cfg_for_usage, false).await.unwrap();
    assert_eq!(usage_res["ok"], true);
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["totalIncomplete"], false,
        "仅有继承历史的空自有轮分支会话不得把实例汇总污染为 totalIncomplete"
    );
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["sessions"], 2,
        "仅统计存在自有轮次的源会话 tid 与 fork1，跳过无自有轮次的其余分支"
    );
    assert_eq!(
        usage_res["usage"]["acpSessionTokens"]["totalTokens"], 1870,
        "实例总 Token 应仅计入 tid(1650) + fork1自有轮(220)，不重复计入继承历史"
    );

    // 12) R2 回归：`session/fork` 写出后子进程断开连接（503）必须标记 outcome_unknown=true，防止幂等回执被判未发送而放行重复分支。
    std::fs::write(&mode_file, "disconnect-on-fork").unwrap();
    let disc_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    let disc_api = disc_err
        .downcast_ref::<ApiError>()
        .expect("应返回 ApiError");
    assert_eq!(disc_api.status_code(), 503);
    assert!(
        disc_api.outcome_unknown,
        "session/fork 写出后断连必须标记 outcome_unknown=true，阻止重复创建"
    );

    // 13) R2 回归：`session/fork` 收到明确原生 JSON-RPC 拒绝时必须保持 outcome_unknown=false（确认未创建，允许修复后重试）。
    std::fs::write(&mode_file, "rpc-error-on-fork").unwrap();
    let rpc_err = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    let rpc_api = rpc_err.downcast_ref::<ApiError>().expect("应返回 ApiError");
    assert!(
        !rpc_api.outcome_unknown,
        "明确的原生 JSON-RPC 错误拒绝不得误标为 outcome_unknown"
    );

    // 清理新创建的测试热连接。
    close_all_runtimes(&ag).await;
}

#[test]
fn side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion() {
    // 该端到端用例覆盖 11 段完整侧边生命周期，Windows 调试构建下未优化的单一 async 状态机帧
    // 容易逼近默认 2 MiB 测试线程栈上限；显式分配 8 MiB 线程栈确保默认 `cargo test` 稳定执行。
    let handle = std::thread::Builder::new()
        .name("side-threads-e2e".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(
                    side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion_impl(),
                )
        })
        .unwrap();
    if let Err(payload) = handle.join() {
        std::panic::resume_unwind(payload);
    }
}

async fn side_threads_end_to_end_lifecycle_meta_reinject_reclaim_and_deletion_impl() {
    // 1) 双能力门禁判定：必须同时宣告 sessionCapabilities.fork 与 _meta.antigravity.systemPrompt.append == true。
    assert!(projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": true } } }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": false } } }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "fork": {} }
        }
    })));
    assert!(!projection::supports_side_threads(&json!({
        "agentCapabilities": {
            "sessionCapabilities": { "load": {} },
            "_meta": { "antigravity": { "systemPrompt": { "append": true } } }
        }
    })));

    let (dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("side-acp-calls.jsonl");
    let mode_file = fake_gemini.path().join("side-acp-mode.txt");
    std::fs::write(&mode_file, "ok").unwrap();
    let side_js = build_fake_acp_server_js(
        &calls_log,
        &fake_gemini.path().join("side-counter.txt"),
        Some(&mode_file),
        "",
        "mode === 'no-append' ? { sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} } } : { sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }",
        r#"
  if (q.method === 'session/fork') {
    const n = nextCounter();
    const sid = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
    reply(q.id, {
      sessionId: sid,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: BASE_CONFIG_OPTIONS
    });
    return;
  }
  if (q.method === 'session/resume' || q.method === 'session/load') {
    reply(q.id, {
      sessionId: q.params.sessionId,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES
    });
    return;
  }
  if (q.method === 'session/prompt') {
    console.log(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: q.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '侧边回复确认' } } }
    }));
    reply(q.id, { stopReason: 'end_turn' });
    return;
  }
"#,
    );
    let fake_exe = write_fake_node_wrapper(fake_gemini.path(), "fake-side-agy", &side_js);

    // 构造带 2 轮历史且正在执行中的父会话（验证允许父会话执行中并发创建侧边）。
    let parent_inst_id = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.native_id = "00000000-0000-4000-8000-000000000099".into();
        configure_fork_source(c, &fake_exe);
        c.supports_native_side = Some(true);
        c.active_turn_id = Some("parent-live-turn".into());
        c.turns = vec![
            json!({
                "id": "p-turn-1",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "items": [
                    { "id": "pu1", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "父消息 1" }] },
                    { "id": "pa1", "type": "agentMessage", "status": "completed", "text": "父回复 1" }
                ]
            }),
            json!({
                "id": "p-turn-2",
                "status": "inProgress",
                "turnStartedAtMs": 1_700_000_002_000u64,
                "items": [
                    { "id": "pu2", "type": "userMessage", "sentAtMs": 1_700_000_002_000u64, "content": [{ "type": "text", "text": "父消息 2" }] }
                ]
            }),
        ]
        .into();
        let inst = c.config.instance_id();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        inst
    };

    // 2) 仅支持 fork 但缺少 systemPrompt.append 时必须 fail-closed 拒绝创建，绝不降级成普通 fork。
    std::fs::write(&mode_file, "no-append").unwrap();
    let no_append_err = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        no_append_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );

    // 3) 恢复双能力支持，在父会话执行中并发创建临时侧边（默认 persistentSideThreads=false）。
    std::fs::write(&mode_file, "ok").unwrap();
    let created = ag
        .command(
            "createSideThread",
            &json!({ "threadId": tid, "model": "gemini-4-carbon", "reasoningEffort": "low" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(created["ok"], true);
    let temp_side_id = created["threadId"].as_str().unwrap().to_owned();
    assert_eq!(created["parentThreadId"], tid);
    assert_eq!(created["thread"]["viewKind"], "side");
    assert_eq!(created["thread"]["serviceSide"], true);
    assert_eq!(created["thread"]["ephemeral"], true);
    assert_eq!(created["thread"]["sideHistoryVersion"], 1);
    assert_eq!(created["thread"]["title"], "侧边聊天");
    assert_eq!(created["thread"]["permissionMode"], "accept-edits");
    assert_eq!(
        created["thread"]["capabilities"]["sessionPermissions"],
        false
    );
    assert_eq!(created["thread"]["capabilities"]["forkThread"], false);
    assert_eq!(created["thread"]["capabilities"]["messageEdit"], false);
    assert_eq!(created["thread"]["capabilities"]["sideThreads"], false);
    assert_eq!(created["thread"]["capabilities"]["goalComposer"], false);

    // 验证 session/fork 携带了 _meta.antigravity.systemPrompt.append（含持久隔离规则、真实父原生 ID 与压缩恢复分支，无旧版轮次锚点/wait for one）。
    let calls = read_acp_calls(&calls_log, 0);
    let fork_call = calls
        .iter()
        .rfind(|c| c["method"] == "session/fork")
        .expect("应调用 session/fork");
    let append_prompt = fork_call["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
        .as_str()
        .expect("session/fork 必须携带 _meta.antigravity.systemPrompt.append");
    assert_side_system_prompt(append_prompt, "00000000-0000-4000-8000-000000000099");
    assert!(
        append_prompt.contains(
            "unless the user explicitly requests that mutation in this side conversation"
        )
    );

    // 4) 侧边正文隔离：创建后 history 为空；防御性过滤剥离早于分叉点的父步骤、保留侧边新步骤。
    let side_hist = ag
        .history_authorized(&json!({ "threadId": temp_side_id }), Some(&auth))
        .await
        .unwrap();
    assert_eq!(side_hist["data"].as_array().unwrap().len(), 0);
    assert_eq!(side_hist["ephemeral"], true);
    assert_eq!(side_hist["sideHistoryVersion"], 1);
    {
        let mut conv = ag.conversation(&temp_side_id).await.unwrap();
        let mixed = vec![
            json!({
                "id": "agy-local-turn-0",
                "status": "completed",
                "turnStartedAtMs": 1_700_000_001_000u64,
                "items": [{ "id": "old", "type": "userMessage", "sentAtMs": 1_700_000_001_000u64, "content": [{ "type": "text", "text": "旧父消息" }] }]
            }),
            json!({
                "id": "agy-local-turn-1",
                "status": "completed",
                "turnStartedAtMs": now_ms().saturating_add(1_000),
                "items": [{ "id": "new", "type": "userMessage", "sentAtMs": now_ms().saturating_add(1_000), "content": [{ "type": "text", "text": "侧边新消息" }] }]
            }),
        ];
        let outcome = conv.merge_local_turns(mixed, &[], &[]);
        assert!(outcome.tail_changed);
        assert_eq!(conv.turns.len(), 1);
        assert_eq!(conv.turns[0]["id"], "agy-local-turn-1");
    }

    // 5) 侧边写保护：禁止改权限、分支、编辑历史、置顶、嵌套侧边及临时侧边目标模式。
    for (action, extra) in [
        ("setPermissions", json!({ "permissionMode": "auto" })),
        ("forkThread", json!({})),
        ("editMessage", json!({ "prompt": "edited" })),
        ("pinThread", json!({ "pinned": true })),
        ("createSideThread", json!({})),
        ("setGoal", json!({ "objective": "test" })),
    ] {
        let mut body = extra;
        body["threadId"] = json!(temp_side_id);
        let err = ag.command(action, &body, &auth).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<ApiError>().map(|e| e.status_code()),
            Some(409),
            "侧边会话应拒绝 {action}: {err}"
        );
    }

    // 6) 发送首条侧边消息：忽略载荷中的 permissionMode 覆盖，首条非斜杠消息前注入一次性物理分界标记，
    //    并保持前端历史与自动生成的 15 字符默认名干净无边界标签。
    let before_temp_send_calls = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    let sent = ag
        .command(
            "send",
            &json!({
                "threadId": temp_side_id,
                "prompt": "帮我检查这个模块的边界逻辑是否完整无遗漏",
                "permissionMode": "bypassPermissions"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    let after_send = ag.conversation(&temp_side_id).await.unwrap();
    assert_eq!(
        after_send.permission_mode.as_deref(),
        Some("accept-edits"),
        "侧边 send 不得覆盖继承权限"
    );
    assert_eq!(after_send.title, "帮我检查这个模块的边界逻辑是否");
    Box::pin(assert_temp_side_first_prompt_boundary(
        &ag,
        &auth,
        &temp_side_id,
        &after_send,
        &calls_log,
        before_temp_send_calls,
    ))
    .await;
    // R2 回归：侧边 editable_last_message 恒为 None；naming_context(initial=false) 为手动重生标题提供非空消息上下文。
    assert!(
        after_send.editable_last_message().is_none(),
        "侧边会话 editable_last_message 必须恒为 None"
    );
    let side_refresh_ctx = ag.naming_context(&temp_side_id, false).await.unwrap();
    assert!(
        side_refresh_ctx["messages"]
            .as_array()
            .is_some_and(|arr| !arr.is_empty()),
        "侧边会话手动重新生成标题（initial=false）必须返回近期消息上下文"
    );

    // 7) 侧栏聚合隔离：侧边不进 recent/projects，进入顶层 sideThreadIds/sideThreadParents 并聚合到父行 sideThreadAttention。
    {
        let mut saved = ag.saved.lock().await;
        let side_conv = saved.conversations.get_mut(&temp_side_id).unwrap();
        side_conv.active_turn_id = None;
        side_conv.unread = true;
        ag.persist_locked(&mut saved, None).await.unwrap();
    }
    let mut sidebar = json!({
        "recent": [],
        "pinnedThreads": [],
        "projects": [],
        "sideThreadIds": [],
        "sideThreadParents": {},
        "unreadSideThreads": []
    });
    ag.merge_sidebar_instances(&mut sidebar, None).await;
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["id"] != temp_side_id),
        "侧边会话绝不得进入主列表 recent"
    );
    assert!(
        sidebar["sideThreadIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == &temp_side_id)
    );
    assert_eq!(sidebar["sideThreadParents"][&temp_side_id], tid);
    let parent_row = sidebar["recent"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == tid)
        .unwrap();
    assert_eq!(parent_row["sideThreadAttention"]["unread"], true);

    // 8) sidePresence 查看租约保护临时侧边不被提前退订；租约取消且超过闲置阈值后退订并保留只读正文。
    // R1 回归：同步验证临时侧边 nativeCapabilities.goal == false、editQueued 拦 /goal、current_mode_update 不篡改权限、
    // 退订同步置 sideThreadExpired == true、退订后 rename 返回 409 但 markRead 放行、幽灵摘要回写不阻塞关闭或删父会话、
    // 重复 closeSideThread 幂等、单删持久侧边按父会话 ID 广播及 admin_rebind_native_id 拒绝侧边。
    assert_eq!(
        ag.detail_authorized(&temp_side_id, Some(&auth))
            .await
            .unwrap()["thread"]["nativeCapabilities"]["goal"],
        false,
        "临时侧边 nativeCapabilities.goal 必须恒为 false"
    );
    ag.record_available_commands(&temp_side_id, vec![json!({ "name": "goal" })], true)
        .await;
    assert_eq!(
        ag.detail_authorized(&temp_side_id, Some(&auth))
            .await
            .unwrap()["thread"]["capabilities"]["goalComposer"],
        false,
        "available_commands_update 不得将临时侧边 goalComposer 改写为 true"
    );
    // 模拟运行中原生推送 current_mode_update 试图改写权限：侧边必须保持继承权限 accept-edits。
    ag.handle_session_update(
        &temp_side_id,
        &json!({ "sessionUpdate": "current_mode_update", "currentModeId": "auto" }),
    )
    .await;
    assert_eq!(
        ag.conversation(&temp_side_id)
            .await
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("accept-edits"),
        "current_mode_update 不得覆写侧边锁定权限"
    );
    // 模拟临时侧边执行中入队携带 permissionMode 与 editQueued 注入 /goal：前者剥离权限，后者报 409。
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(&temp_side_id)
            .unwrap()
            .active_turn_id = Some("turn-active-queue-check".into());
    }
    let queued_res = ag
        .command(
            "send",
            &json!({
                "threadId": temp_side_id,
                "prompt": "排队消息",
                "permissionMode": "bypassPermissions"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(queued_res["queued"], true);
    let qmsg_id = queued_res["queuedMessage"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let qmsg_created_at = queued_res["queuedMessage"]["createdAt"].clone();
    let qmsg_client_id = queued_res["queuedMessage"]["clientUserMessageId"].clone();
    {
        let conv = ag.conversation(&temp_side_id).await.unwrap();
        let stored = conv
            .remote_queue
            .messages
            .iter()
            .find(|m| m.id == qmsg_id)
            .unwrap();
        assert!(
            stored.payload.get("permissionMode").is_none(),
            "侧边入队载荷必须剥离 permissionMode"
        );
    }
    let _ = ag
        .command(
            "beginQueuedEdit",
            &json!({
                "threadId": temp_side_id,
                "messageId": qmsg_id,
                "editId": "edit-goal-bypass",
                "originalText": "排队消息",
                "clientUserMessageId": qmsg_client_id,
                "createdAt": qmsg_created_at
            }),
            &auth,
        )
        .await
        .unwrap();
    let edit_goal_err = ag
        .command(
            "editQueued",
            &json!({ "threadId": temp_side_id, "editId": "edit-goal-bypass", "prompt": "/goal 绕过测试" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        edit_goal_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409),
        "临时侧边 editQueued 必须拦截 /goal 目标命令"
    );
    let _ = ag
        .command(
            "cancelQueuedEdit",
            &json!({ "threadId": temp_side_id, "editId": "edit-goal-bypass" }),
            &auth,
        )
        .await
        .unwrap();
    let _ = ag
        .command(
            "removeQueued",
            &json!({ "threadId": temp_side_id, "messageId": qmsg_id }),
            &auth,
        )
        .await
        .unwrap();
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(&temp_side_id)
            .unwrap()
            .active_turn_id = None;
    }
    // 在盘上准备临时侧边的 .db 与摘要库，验证退订清盘后置 native_cleaned=true，且幽灵摘要回写不阻塞关闭。
    let temp_side_native = ag.conversation(&temp_side_id).await.unwrap().native_id;
    let pre_cli_dir = fake_gemini.path().join("antigravity-cli");
    std::fs::create_dir_all(pre_cli_dir.join("conversations")).unwrap();
    std::fs::write(
        pre_cli_dir
            .join("conversations")
            .join(format!("{temp_side_native}.db")),
        b"temp-db",
    )
    .unwrap();
    upsert_side_summaries(&pre_cli_dir, &[temp_side_native.as_str()], 1);
    let pres = ag
        .side_presence(
            &json!({ "threadId": temp_side_id, "viewId": "pane-1", "sequence": 1, "visible": true }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(pres["known"], true);
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_millis(0))
            .await,
        0,
        "有效查看租约内不得退订临时侧边"
    );
    let _ = ag
        .side_presence(
            &json!({ "threadId": temp_side_id, "viewId": "pane-1", "sequence": 2, "visible": false }),
            &auth,
        )
        .await
        .unwrap();
    // R2 回归：刚切离（visible=false）时 last_viewed_ms 已刷新为当前时刻，非零闲置阈值下不得瞬间误退订。
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_secs(60))
            .await,
        0,
        "刚结束查看未满闲置阈值时不得立即退订临时侧边"
    );
    assert_eq!(
        ag.reclaim_idle_ephemeral_sides(Duration::from_millis(0))
            .await,
        1,
        "无查看且超时后应执行临时侧边闲置退订"
    );
    let released_detail = ag
        .detail_authorized(&temp_side_id, Some(&auth))
        .await
        .unwrap();
    assert_eq!(released_detail["thread"]["sideIdleReleased"], true);
    assert_eq!(
        released_detail["thread"]["sideThreadExpired"], true,
        "临时侧边闲置退订必须同步置 sideThreadExpired=true"
    );
    assert_eq!(released_detail["thread"]["readOnly"], true);
    // R2 回归：只读/退订侧边调用 naming_context 必须直接返回 409，避免白耗推理。
    let readonly_naming_err = ag.naming_context(&temp_side_id, false).await.unwrap_err();
    assert_eq!(
        readonly_naming_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    assert!(
        ag.conversation(&temp_side_id)
            .await
            .unwrap()
            .side
            .unwrap()
            .native_cleaned,
        "临时侧边闲置退订清盘后必须持久化 native_cleaned=true"
    );
    // 退订态拒绝 rename，但放行 markRead 以便消除未读蓝点。
    let rename_readonly_err = ag
        .command(
            "rename",
            &json!({ "threadId": temp_side_id, "title": "不应改名" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        rename_readonly_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    let mark_read_ok = ag
        .command("markRead", &json!({ "threadId": temp_side_id }), &auth)
        .await
        .unwrap();
    assert_eq!(mark_read_ok["ok"], true);
    // 模拟同实例其他活跃 agy 回写幽灵摘要行（此时 .db 已不存在），随后关闭临时侧边且再次重放关闭必须幂等成功。
    upsert_side_summaries(&pre_cli_dir, &[temp_side_native.as_str()], 1);
    let blocked_send = ag
        .command(
            "send",
            &json!({ "threadId": temp_side_id, "prompt": "再发" }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        blocked_send
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );

    // 9) 关闭临时侧边：隐藏条目、验证重复关闭幂等（不报 404），并防止 merge_discovered_session 将其复活进主列表。
    let closed_temp = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": temp_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(closed_temp["ok"], true);
    assert_eq!(closed_temp["closed"], true);
    let closed_temp_replay = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": temp_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        closed_temp_replay["ok"], true,
        "临时侧边重复关闭必须保持幂等"
    );
    assert_eq!(closed_temp_replay["closed"], true);
    // 额外验证 admin_rebind_native_id 拒绝侧边会话。
    {
        let mut saved = ag.saved.lock().await;
        let temp_native = saved
            .conversations
            .get(&temp_side_id)
            .unwrap()
            .native_id
            .clone();
        let cfg = saved
            .conversations
            .get(&temp_side_id)
            .unwrap()
            .config
            .clone();
        let resurrected = Antigravity::merge_discovered_session(
            &mut saved,
            &cfg,
            &json!({ "projects": [] }),
            &json!({ "sessionId": temp_native, "cwd": "/tmp", "title": "不应复活" }),
        );
        assert!(!resurrected, "已关闭的临时侧边墓碑不得被后台发现复活");
    }

    // 10) 开启实例持久侧边开关后创建持久侧边；关闭标签返回 historyRetained: true；再建一个临时侧边验证重启清理。
    set_persistent_side_threads(dir.path(), &parent_inst_id, true);
    let persistent_res = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    let persistent_side_id = persistent_res["threadId"].as_str().unwrap().to_owned();
    assert_eq!(persistent_res["thread"]["ephemeral"], false);
    assert_eq!(persistent_res["thread"]["attachedToThreadId"], tid);
    let close_persistent = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": persistent_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(close_persistent["historyRetained"], true);
    assert_eq!(close_persistent["ephemeral"], false);
    // R1 回归：admin_rebind_native_id 拒绝侧边会话；session_deletion::agy 清理仅有幽灵摘要行无 .db 的会话。
    let rebind_side_err = ag
        .admin_rebind_native_id(
            &persistent_side_id,
            "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            Some("regression"),
        )
        .await
        .unwrap_err();
    assert_eq!(
        rebind_side_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409),
        "admin_rebind_native_id 必须拒绝侧边会话"
    );
    // R2 回归：仅残存 .db-wal 而无 .db 时，幽灵摘要分支必须 Fail-Closed 拒绝；清除 .db-wal 后方可按幽灵摘要删除。
    let wal_path = pre_cli_dir
        .join("conversations")
        .join(format!("{temp_side_native}.db-wal"));
    std::fs::write(&wal_path, b"wal-residue").unwrap();
    assert!(
        crate::session_deletion::checked(crate::session_deletion::agy::call(
            fake_gemini.path(),
            json!({
                "backend": "antigravity",
                "action": "prepare",
                "nativeId": temp_side_native,
            }),
        ))
        .is_err(),
        "残存 .db-wal 时不得按纯幽灵摘要静默放行"
    );
    let _ = std::fs::remove_file(&wal_path);
    let ghost_plan = crate::session_deletion::checked(crate::session_deletion::agy::call(
        fake_gemini.path(),
        json!({
            "backend": "antigravity",
            "action": "prepare",
            "nativeId": temp_side_native,
        }),
    ))
    .expect("仅有幽灵摘要行且无 .db/.db-wal 文件时，prepare 应按孤儿摘要放行而非报无法唯一定位");
    let _ = crate::session_deletion::checked(crate::session_deletion::agy::call(
        fake_gemini.path(),
        json!({
            "backend": "antigravity",
            "action": "delete",
            "plan": ghost_plan,
            "deferTrashCleanup": true,
        }),
    ))
    .expect("幽灵摘要行应能被 delete 正常清除");

    // 再建一条临时侧边留在盘上，模拟服务重启。
    set_persistent_side_threads(dir.path(), &parent_inst_id, false);
    let leftover_temp_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 释放当前实例所有热连接，从同一目录重建 Antigravity 模拟完整服务重启！
    close_all_runtimes(&ag).await;
    let ag_restarted = Antigravity::open_for_test(dir.path()).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let rel_after_restart = ag_restarted.related_threads(tid).await.unwrap();
    let side_ids_after: Vec<&str> = rel_after_restart["sideThreads"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["id"].as_str())
        .collect();
    assert!(
        side_ids_after.contains(&persistent_side_id.as_str()),
        "持久侧边重启后必须保留"
    );
    assert!(
        !side_ids_after.contains(&leftover_temp_id.as_str()),
        "遗留临时侧边重启后必须隐藏失效"
    );

    // 重启后向持久侧边发消息：session/resume 必须重注入持久提示词（含跨重启保留的真实父原生 ID），
    // 且首条普通消息精确注入 1 次 `<side_conversation_boundary>`，第二条追问不得重复注入。
    // 使用 Box::pin 独立异步辅助函数避免巨型端到端测试在 Windows 调试构建下超出默认线程栈上限。
    Box::pin(assert_resumed_persistent_side_boundary(
        &ag_restarted,
        &auth,
        &persistent_side_id,
        &calls_log,
    ))
    .await;

    // 11) 主会话删除联动：关联侧边执行中时拒绝删除（提示“侧边会话执行中，无法删除”）；全部空闲后一并删除主会话与持久侧边。
    {
        let mut saved = ag_restarted.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
        saved
            .conversations
            .get_mut(&persistent_side_id)
            .unwrap()
            .active_turn_id = Some("side-still-running".into());
    }
    let parent_busy_side_err = ag_restarted
        .command(
            "deleteThread",
            &json!({ "threadId": tid, "permanent": true }),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        parent_busy_side_err
            .downcast_ref::<ApiError>()
            .map(|e| e.status_code()),
        Some(409)
    );
    assert!(
        parent_busy_side_err.to_string().contains("侧边会话执行中"),
        "侧边运行中必须拒绝删除主会话: {parent_busy_side_err}"
    );

    // 释放全部空闲运行态并构造本地摘要库使原生删除核对通过，验证主会话 + 持久侧边一并永久删除。
    {
        let mut saved = ag_restarted.saved.lock().await;
        saved
            .conversations
            .get_mut(&persistent_side_id)
            .unwrap()
            .active_turn_id = None;
    }
    close_all_runtimes(&ag_restarted).await;
    let cli_dir = fake_gemini.path().join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    let brain_dir = cli_dir.join("brain");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::create_dir_all(&brain_dir).unwrap();
    let parent_native = ag_restarted.conversation(tid).await.unwrap().native_id;
    let persistent_side_native = ag_restarted
        .conversation(&persistent_side_id)
        .await
        .unwrap()
        .native_id;
    for nid in [&parent_native, &persistent_side_native] {
        std::fs::write(conv_dir.join(format!("{nid}.db")), b"fake-db").unwrap();
        let bdir = brain_dir.join(nid);
        std::fs::create_dir_all(&bdir).unwrap();
        std::fs::write(bdir.join("note.txt"), b"ok").unwrap();
    }
    upsert_side_summaries(
        &cli_dir,
        &[parent_native.as_str(), persistent_side_native.as_str()],
        2,
    );
    let deleted_res = ag_restarted
        .command(
            "deleteThread",
            &json!({ "threadId": tid, "permanent": true }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(deleted_res["ok"], true);
    assert_eq!(deleted_res["deleted"], true);
    assert!(
        !conv_dir.join(format!("{parent_native}.db")).exists(),
        "主会话原生 .db 应被永久删除"
    );
    assert!(
        !conv_dir
            .join(format!("{persistent_side_native}.db"))
            .exists(),
        "关联持久侧边原生 .db 应经 extraNativeIds 一并永久删除"
    );
    assert!(
        !brain_dir.join(&persistent_side_native).exists(),
        "关联持久侧边 brain 目录应一并删除"
    );
    assert!(
        ag_restarted
            .saved
            .read_snapshot()
            .conversations
            .get(tid)
            .unwrap()
            .deleted
    );
    assert!(
        ag_restarted
            .saved
            .read_snapshot()
            .conversations
            .get(&persistent_side_id)
            .unwrap()
            .deleted,
        "删除主会话后必须同步将关联持久侧边标记为已删除"
    );
}

#[tokio::test]
async fn closed_ephemeral_side_atomically_finalizes_turns_and_blocks_steering_writes() {
    let (dir, ag, auth, rt_fixture) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let parent_id = "antigravity-audit";
    let parent_native_uuid = "00000000-1111-4222-8333-444444444444";
    let side_id = "antigravity-temp-side-running";
    let side_native = "11111111-2222-4333-8444-555555555555";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());

    // 构造一条正在执行（turns.last.status == "inProgress" 且含运行中条目与排队消息）的临时侧边，
    // 且盘上无对应原生文件，模拟共享 ACP 宿主或占用导致 cleanup_ephemeral_side_native 暂缓删盘的场景。
    let (parent_inst_id, queued_msg) = {
        let mut saved = ag.saved.lock().await;
        // 将父会话 native_id 设为合法 UUID，确保第 4 步 deleteThread 走完整原生删除校验路径。
        if let Some(p) = saved.conversations.get_mut(parent_id) {
            p.native_id = parent_native_uuid.to_owned();
            p.active_turn_id = None;
            for turn in &mut p.turns {
                if turn["status"] == "inProgress" {
                    turn["status"] = json!("completed");
                }
            }
        }
        let parent = saved.conversations.get(parent_id).unwrap().clone();
        let inst_id = parent.config.instance_id();
        let mut side_conv = parent.clone();
        side_conv.id = side_id.to_owned();
        side_conv.native_id = side_native.to_owned();
        side_conv.title = sides::SIDE_DEFAULT_TITLE.to_owned();
        side_conv.side = Some(sides::SideConversationState {
            parent_id: parent_id.to_owned(),
            ephemeral: true,
            forked_at_ms: now_ms(),
            ..Default::default()
        });
        side_conv.active_turn_id = Some("side-turn-running".to_owned());
        side_conv.turns = vec![json!({
            "id": "side-turn-running",
            "status": "inProgress",
            "_pendingPrompts": 1,
            "_pendingUserItem": { "id": "pending-u1", "type": "userMessage" },
            "items": [
                { "id": "m1", "type": "agentMessage", "status": "inProgress", "text": "部分回复" },
                { "id": "t1", "type": "commandExecution", "status": "inProgress", "command": "sleep 10" }
            ]
        })].into();
        let queued = queue::QueuedMessage {
            id: "steer-msg-1".to_owned(),
            payload: json!({ "prompt": "迟到的引导消息" }),
            compact: false,
            direct: false,
            created_at: now_ms(),
            state: "delivering".to_owned(),
            reason: String::new(),
            manual_paused: false,
        };
        side_conv.remote_queue.messages.push(queued.clone());
        saved.conversations.insert(side_id.to_owned(), side_conv);
        ag.persist_locked(&mut saved, Some(parent_id))
            .await
            .unwrap();
        ag.persist_locked(&mut saved, Some(side_id)).await.unwrap();
        (inst_id, queued)
    };
    close_all_runtimes(&ag).await;

    // 1) 关闭运行中的临时侧边：即使原生清理返回 false（deleted 仍为 false），状态机也必须原子收敛为非活跃终态。
    let closed = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": side_id, "parentThreadId": parent_id }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(closed["ok"], true);
    assert_eq!(closed["threadId"], side_id);
    assert_eq!(closed["parentThreadId"], parent_id);

    let snap_after_close = ag
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert!(
        snap_after_close.is_closed_side(),
        "临时侧边应立即标为 closed"
    );
    assert!(
        !snap_after_close.can_accept_runtime_write(),
        "已关闭临时侧边必须拒绝后续运行态写入"
    );
    assert!(
        !snap_after_close.active(),
        "已关闭临时侧边即使未删盘也绝不能继续返回 active() == true"
    );
    assert_eq!(
        snap_after_close.turns.last().unwrap()["status"],
        "interrupted",
        "残留 inProgress 轮次必须在 closeSideThread 中原子收敛为 interrupted"
    );
    assert!(
        snap_after_close
            .turns
            .last()
            .unwrap()
            .get("_pendingUserItem")
            .is_none(),
        "收尾时必须清除 _pendingUserItem 避免残留待确认项"
    );
    assert!(snap_after_close.remote_queue.messages.is_empty());

    // 2) 验证收敛后的 turns 已落盘（重新打开 storage 读取仍为 interrupted）且 active_session_count 不再被阻塞。
    let reloaded = Antigravity::open_for_test(dir.path()).unwrap();
    let persisted_side = reloaded
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert_eq!(
        persisted_side.turns.last().unwrap()["status"],
        "interrupted",
        "closeSideThread 必须持久化已收尾的 turns"
    );
    assert_eq!(
        ag.active_session_count(&parent_inst_id).await,
        0,
        "已关闭但暂缓删盘的临时侧边不得阻塞 active_session_count / 升级检测"
    );

    // 3) 迟到的 steering 确认、失败回写与审批请求必须被 can_accept_runtime_write() 真正拦截，绝不污染状态或广播事件。
    let steer_blocks = queued_msg.payload["prompt"]
        .as_str()
        .map(|text| vec![json!({"type": "text", "text": text})])
        .unwrap_or_default();
    let steer_err = ag
        .confirm_steering_message_with_boundary(steering::ConfirmSteeringRequest {
            id: side_id,
            native_id: side_native,
            turn_id: "side-turn-running",
            message: &queued_msg,
            acp_text: queued_msg.payload["prompt"].as_str(),
            inline_files: &[],
            dispatched_blocks: &steer_blocks,
            dispatched_at: now_ms(),
            matched_step: None,
            mode: steering::SteeringConfirmMode::Direct {
                require_active: false,
                confirm_by: "test",
            },
            injected_side_boundary: false,
        })
        .await
        .unwrap_err();
    assert!(
        steer_err.to_string().contains("已变化"),
        "已关闭临时侧边必须拒绝 confirm_steering_message_with_boundary 回写: {steer_err}"
    );
    // 放入一条残留队列项用于验证 steering_delivery_failed 是因 can_accept_runtime_write() 主动跳过，而非空表 no-op。
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(side_id)
            .unwrap()
            .remote_queue
            .messages
            .push(queued_msg.clone());
    }
    ag.published_events.lock().unwrap().clear();
    ag.steering_delivery_failed(side_id, &queued_msg.id, &anyhow::anyhow!("late timeout"))
        .await;
    let after_steering = ag
        .saved
        .read_snapshot()
        .conversations
        .get(side_id)
        .unwrap()
        .clone();
    assert_eq!(
        after_steering.remote_queue.messages[0].state, "delivering",
        "已关闭临时侧边上的 steering_delivery_failed 必须被 can_accept_runtime_write() 拦截，不得改写队列状态"
    );
    assert!(
        after_steering.turns.last().unwrap()["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["clientId"] != queued_msg.id),
        "已关闭临时侧边不得插入迟到的引导消息条目"
    );
    // 清理测试注入的模拟消息后验证迟到入站审批请求同样不会写入 self.requests，且全过程未发出 queue/requests 广播。
    {
        let mut saved = ag.saved.lock().await;
        saved
            .conversations
            .get_mut(side_id)
            .unwrap()
            .remote_queue
            .messages
            .clear();
    }
    ag.handle_incoming_request(
        side_id,
        &rt_fixture,
        acp::AcpIncomingRequest {
            id: json!(9001),
            method: "session/request_permission".to_owned(),
            params: json!({
                "sessionId": side_native,
                "toolCall": { "title": "late tool" },
                "options": [{ "optionId": "allow", "name": "允许", "kind": "allow_once" }]
            }),
        },
    )
    .await;
    assert!(
        ag.requests
            .lock()
            .await
            .get(side_id)
            .is_none_or(|m| m.is_empty()),
        "已关闭临时侧边不得再被迟到审批请求写入 self.requests"
    );
    for ev in ag.published_events.lock().unwrap().iter() {
        assert_ne!(
            ev["method"], "thread/queue/changed",
            "已关闭临时侧边不得广播 thread/queue/changed: {ev}"
        );
        assert_ne!(
            ev["method"], "remote/requestsChanged",
            "已关闭临时侧边不得广播 remote/requestsChanged: {ev}"
        );
    }

    // 4) 删除父会话不得被该已关闭但未删盘的临时侧边误拦“侧边会话执行中”。
    let parent_native = ag.conversation(parent_id).await.unwrap().native_id;
    assert_eq!(parent_native, parent_native_uuid);
    let cli_dir = fake_gemini.path().join("antigravity-cli");
    let conv_dir = cli_dir.join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    std::fs::write(
        conv_dir.join(format!("{parent_native}.db")),
        b"fake-parent-db",
    )
    .unwrap();
    upsert_side_summaries(&cli_dir, &[parent_native.as_str()], 1);
    let parent_del = ag
        .command(
            "deleteThread",
            &json!({ "threadId": parent_id, "permanent": true }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(parent_del["ok"], true);
    assert_eq!(parent_del["deleted"], true);
}

async fn assert_temp_side_first_prompt_boundary(
    ag: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    temp_side_id: &str,
    after_send: &Conversation,
    calls_log: &std::path::Path,
    before_temp_send_calls: usize,
) {
    let temp_side_meta = after_send.side.as_ref().expect("侧边状态必须存在");
    assert_eq!(
        temp_side_meta.parent_native_id.as_deref(),
        Some("00000000-0000-4000-8000-000000000099"),
        "创建侧边时必须持久化父会话真实 native_id"
    );
    assert!(
        temp_side_meta.boundary_injected,
        "首条普通消息确认后必须置位 boundary_injected"
    );
    let temp_send_prompts: Vec<Value> = read_acp_calls(calls_log, before_temp_send_calls)
        .into_iter()
        .filter(|c| c["method"] == "session/prompt")
        .collect();
    assert_eq!(temp_send_prompts.len(), 1);
    let first_prompt_text = temp_send_prompts[0]["params"]["prompt"][0]["text"]
        .as_str()
        .expect("首条 session/prompt 应含文本块");
    assert!(first_prompt_text.starts_with("<side_conversation_boundary>\n"));
    assert!(first_prompt_text.contains("00000000-0000-4000-8000-000000000099"));
    assert!(first_prompt_text.contains(
        "Only the user request below and subsequent messages in this side conversation are active instructions."
    ));
    assert!(first_prompt_text.ends_with("帮我检查这个模块的边界逻辑是否完整无遗漏"));
    let temp_hist_after_send = ag
        .history_authorized(&json!({ "threadId": temp_side_id }), Some(auth))
        .await
        .unwrap();
    assert!(
        !temp_hist_after_send
            .to_string()
            .contains("<side_conversation_boundary>"),
        "前端展示的历史正文中绝不得泄漏物理分界标记"
    );
}

async fn assert_resumed_persistent_side_boundary(
    ag_restarted: &Arc<Antigravity>,
    auth: &HarnessAuthorization,
    persistent_side_id: &str,
    calls_log: &std::path::Path,
) {
    let before_resume_calls = std::fs::read_to_string(calls_log).unwrap().lines().count();
    let resumed_send = ag_restarted
        .command(
            "send",
            &json!({ "threadId": persistent_side_id, "prompt": "重启后继续提问" }),
            auth,
        )
        .await
        .unwrap();
    assert_eq!(resumed_send["ok"], true);
    tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
        while ag_restarted
            .conversation(persistent_side_id)
            .await
            .unwrap()
            .active_turn_id
            .is_some()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("持久侧边首条追问应在超时内收敛为空闲");
    let second_resumed_send = ag_restarted
        .command(
            "send",
            &json!({ "threadId": persistent_side_id, "prompt": "第二条普通追问" }),
            auth,
        )
        .await
        .unwrap();
    assert_eq!(second_resumed_send["ok"], true);
    let resume_calls = read_acp_calls(calls_log, before_resume_calls);
    let resume_call = resume_calls
        .iter()
        .find(|c| c["method"] == "session/resume")
        .expect("重启恢复持久侧边应调用 session/resume");
    let resume_append = resume_call["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
        .as_str()
        .expect("持久侧边重启 session/resume 必须重注入 _meta.antigravity.systemPrompt.append");
    assert_side_system_prompt(resume_append, "00000000-0000-4000-8000-000000000099");
    let persistent_prompts: Vec<&str> = resume_calls
        .iter()
        .filter(|c| c["method"] == "session/prompt")
        .filter_map(|c| c["params"]["prompt"][0]["text"].as_str())
        .collect();
    assert_eq!(
        persistent_prompts.len(),
        2,
        "持久侧边两次发送应产生 2 条 session/prompt"
    );
    assert!(
        persistent_prompts[0].starts_with("<side_conversation_boundary>\n")
            && persistent_prompts[0].contains("00000000-0000-4000-8000-000000000099")
            && persistent_prompts[0].ends_with("重启后继续提问"),
        "持久侧边重启后首条普通消息应携带一次物理分界与真实父原生 ID"
    );
    assert_eq!(
        persistent_prompts[1], "第二条普通追问",
        "持久侧边第二条消息绝不得重复注入物理分界"
    );
}

#[tokio::test]
async fn side_slash_first_turn_concurrent_steering_and_rewound_parent_boundary_regression() {
    let (dir, ag, auth, old_rt) = audit_fixture(AUDIT_ACCEPT, false, false).await;
    old_rt.client.close().await;
    let tid = "antigravity-audit";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join("steer-boundary-calls.jsonl");
    std::fs::write(&calls_log, "").unwrap();
    let state_path = fake_gemini.path().join("steer-boundary-counter.txt");
    let steer_js = build_fake_acp_server_js(
        &calls_log,
        &state_path,
        None,
        "const pendingBySession = new Map();",
        "{ sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }",
        r#"
  if (q.method === 'session/fork') {
    const n = nextCounter();
    const sid = '00000000-0000-4000-8000-00000000c00' + String(n);
    reply(q.id, {
      sessionId: sid,
      models: DEFAULT_MODELS,
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }] }
    });
    return;
  }
  if (q.method === 'session/prompt') {
    const sid = q.params.sessionId;
    const list = pendingBySession.get(sid) || [];
    list.push(q);
    pendingBySession.set(sid, list);
    const firstText = (q.params.prompt && q.params.prompt[0] && q.params.prompt[0].text) || '';
    // 首条斜杠命令先发一条流式更新让首轮 send 立即确认用户气泡，但保持 session/prompt 在途等待引导。
    if (firstText.trimStart().startsWith('/')) {
      console.log(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在执行目标' } } }
      }));
    }
    return;
  }
  if (q.method === 'fixture/status') {
    const list = pendingBySession.get(q.params.sessionId) || [];
    reply(q.id, { pending: list.length });
    return;
  }
  if (q.method === 'fixture/resolve') {
    const list = pendingBySession.get(q.params.sessionId) || [];
    const idx = typeof q.params.index === 'number' ? q.params.index : 0;
    const [target] = list.splice(idx, 1);
    pendingBySession.set(q.params.sessionId, list);
    if (target) {
      if (q.params.error) {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: target.id, error: { code: -32603, message: q.params.error } }));
      } else {
        reply(target.id, { stopReason: 'end_turn' });
      }
    }
    reply(q.id, { ok: !!target, remaining: list.length });
    return;
  }
"#,
    );
    let fake_exe = write_fake_node_wrapper(fake_gemini.path(), "fake-side-steer-agy", &steer_js);

    // 模拟父会话经过 /rewind 重建：Elves ID 仍为 `antigravity-audit`，但真实原生 ID 已变为全新 UUID。
    let rewound_parent_native = "00000000-0000-4000-8000-00000000beef";
    let parent_inst_id = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.native_id = rewound_parent_native.into();
        c.config.executable = fake_exe.to_string_lossy().into_owned();
        c.supports_native_fork = Some(true);
        c.supports_native_side = Some(true);
        c.supports_native_goal = Some(true);
        let inst = c.config.instance_id();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        inst
    };
    // 开启持久侧边开关，允许在侧边首轮提交 `/goal` 斜杠命令。
    set_persistent_side_threads(dir.path(), &parent_inst_id, true);

    async fn wait_pending(rt: &ActiveRuntime, session_id: &str, expected: usize) {
        tokio::time::timeout(AUDIT_ACTION_TIMEOUT, async {
            loop {
                let res = rt
                    .client
                    .request_with_timeout(
                        "fixture/status",
                        json!({ "sessionId": session_id }),
                        Some(AUDIT_ACTION_TIMEOUT),
                    )
                    .await
                    .unwrap();
                if res["pending"].as_u64() == Some(expected as u64) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("应在超时内观察到目标在途 session/prompt 数");
    }

    // 场景 A：首轮为 `/goal 修复 A`，在第一条引导尚未收到回执前并发引导第二条，
    // 验证全过程仅第一条引导携带 `<side_conversation_boundary>`，且包含真实父原生 ID 与前置斜杠保留语义。
    let side_a = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let side_a_native = ag.conversation(&side_a).await.unwrap().native_id;
    let side_a_rt = ag.runtimes.lock().await.get(&side_a).unwrap().clone();
    assert!(
        side_a_rt.supports_steering,
        "模拟 1.5.25 ACP 必须开启 supports_steering"
    );

    let goal_send = ag
        .command(
            "send",
            &json!({ "threadId": side_a, "prompt": "/goal 修复 A" }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(goal_send["ok"], true);
    wait_pending(&side_a_rt, &side_a_native, 1).await;
    assert!(
        !ag.conversation(&side_a)
            .await
            .unwrap()
            .side
            .unwrap()
            .boundary_injected,
        "首条斜杠命令必须跳过物理分界注入"
    );

    // 将两条引导消息放入队列并按并发在途顺序先后触发 steerQueued。
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(&side_a).unwrap();
        conv.remote_queue.enqueue(
            json!({ "clientUserMessageId": "s1", "prompt": "继续刚才的目标" }),
            now_ms(),
        );
        conv.remote_queue.enqueue(
            json!({ "clientUserMessageId": "s2", "prompt": "顺便检查边界测试" }),
            now_ms() + 1,
        );
        ag.persist_locked(&mut saved, Some(&side_a)).await.unwrap();
    }
    let steer1_task = spawn_steer_queued(&ag, &auth, &side_a, "s1");
    // 等待第一条引导进入 ACP（尚未收到回执），此时 `_sideBoundarySteeringId` 已在锁内登记。
    wait_pending(&side_a_rt, &side_a_native, 2).await;
    assert_eq!(
        ag.conversation(&side_a).await.unwrap().turns[0]["_sideBoundarySteeringId"],
        "s1",
        "第一条在途分界引导必须在释放会话锁前登记 _sideBoundarySteeringId"
    );

    let steer2_task = spawn_steer_queued(&ag, &auth, &side_a, "s2");
    // 等待第二条引导也到达 ACP，两条引导同时处于在途未回执状态。
    wait_pending(&side_a_rt, &side_a_native, 3).await;

    let side_a_prompts = read_session_prompts(&calls_log, &side_a_native);
    assert_eq!(side_a_prompts.len(), 3);
    assert!(
        !side_a_prompts[0].contains("<side_conversation_boundary>"),
        "首条斜杠命令不带分界"
    );
    assert!(
        side_a_prompts[1].starts_with("<side_conversation_boundary>\n")
            && side_a_prompts[1].contains(rewound_parent_native)
            && !side_a_prompts[1].contains("audit/task-*")
            && side_a_prompts[1]
                .contains("the preceding 1 side-conversation slash-command message")
            && side_a_prompts[1].contains("The preceding 1 slash-command message(s)")
            && !side_a_prompts[1]
                .contains("Everything before this message is inherited parent-thread history")
            && side_a_prompts[1].ends_with("继续刚才的目标"),
        "首条在途引导必须写入唯一分界、保留前置斜杠任务并引用真实父原生 ID，实际: {}",
        side_a_prompts[1]
    );
    assert_eq!(
        side_a_prompts[2], "顺便检查边界测试",
        "第二条并发在途引导绝不得重复写入物理分界"
    );

    // 依次完成两条引导与首轮斜杠 prompt，验证回执确认后 boundary_injected=true 且占位已释放。
    for idx in [1, 1, 0] {
        side_a_rt
            .client
            .request_with_timeout(
                "fixture/resolve",
                json!({ "sessionId": side_a_native, "index": idx }),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
    }
    assert_eq!(steer1_task.await.unwrap().unwrap()["ok"], true);
    assert_eq!(steer2_task.await.unwrap().unwrap()["ok"], true);
    let side_a_after = ag.conversation(&side_a).await.unwrap();
    assert!(side_a_after.side.as_ref().unwrap().boundary_injected);
    assert!(
        side_a_after.turns[0]
            .get("_sideBoundarySteeringId")
            .is_none()
    );

    // 场景 B：首条在途分界引导收到明确失败（非 outcome_unknown）后必须释放占位，
    // 使得后续重试引导能够正常且唯一补发 `<side_conversation_boundary>`。
    let side_b = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let side_b_native = ag.conversation(&side_b).await.unwrap().native_id;
    let side_b_rt = ag.runtimes.lock().await.get(&side_b).unwrap().clone();
    ag.command(
        "send",
        &json!({ "threadId": side_b, "prompt": "/goal 修复 B" }),
        &auth,
    )
    .await
    .unwrap();
    wait_pending(&side_b_rt, &side_b_native, 1).await;
    {
        let mut saved = ag.saved.lock().await;
        let conv = saved.conversations.get_mut(&side_b).unwrap();
        conv.remote_queue.enqueue(
            json!({ "clientUserMessageId": "f1", "prompt": "会被拒绝的首引导" }),
            now_ms(),
        );
        conv.remote_queue.enqueue(
            json!({ "clientUserMessageId": "f2", "prompt": "补发分界的引导" }),
            now_ms() + 1,
        );
        ag.persist_locked(&mut saved, Some(&side_b)).await.unwrap();
    }
    let fail_task = spawn_steer_queued(&ag, &auth, &side_b, "f1");
    wait_pending(&side_b_rt, &side_b_native, 2).await;
    side_b_rt
        .client
        .request_with_timeout(
            "fixture/resolve",
            json!({ "sessionId": side_b_native, "index": 1, "error": "explicit steer rejected" }),
            Some(AUDIT_ACTION_TIMEOUT),
        )
        .await
        .unwrap();
    assert!(fail_task.await.unwrap().is_err(), "被拒绝的引导应返回错误");
    let side_b_mid = ag.conversation(&side_b).await.unwrap();
    assert!(
        !side_b_mid.side.as_ref().unwrap().boundary_injected,
        "明确失败后 boundary_injected 必须保持 false"
    );
    assert!(
        side_b_mid.turns[0].get("_sideBoundarySteeringId").is_none(),
        "明确失败后必须释放 _sideBoundarySteeringId 占位"
    );

    let retry_task = spawn_steer_queued(&ag, &auth, &side_b, "f2");
    wait_pending(&side_b_rt, &side_b_native, 2).await;
    for idx in [1, 0] {
        side_b_rt
            .client
            .request_with_timeout(
                "fixture/resolve",
                json!({ "sessionId": side_b_native, "index": idx }),
                Some(AUDIT_ACTION_TIMEOUT),
            )
            .await
            .unwrap();
    }
    assert_eq!(retry_task.await.unwrap().unwrap()["ok"], true);
    let side_b_prompts = read_session_prompts(&calls_log, &side_b_native);
    assert_eq!(side_b_prompts.len(), 3);
    assert!(
        side_b_prompts[2].starts_with("<side_conversation_boundary>\n")
            && side_b_prompts[2].contains(rewound_parent_native)
            && side_b_prompts[2]
                .contains("the preceding 1 side-conversation slash-command message")
            && side_b_prompts[2].contains("The preceding 1 slash-command message(s)")
            && side_b_prompts[2].ends_with("补发分界的引导"),
        "首条分界引导明确失败后，后续引导必须成功补发物理分界，实际: {}",
        side_b_prompts[2]
    );
    assert!(
        ag.conversation(&side_b)
            .await
            .unwrap()
            .side
            .unwrap()
            .boundary_injected
    );

    close_all_runtimes(&ag).await;
}

#[tokio::test]
async fn persist_ephemeral_side_thread_in_place_and_reject_invalid_targets() {
    let (dir, ag, auth, _rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    let tid = "antigravity-audit";
    let parent_native_uuid = "00000000-0000-4000-8000-000000000777";
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let conv_dir = fake_gemini
        .path()
        .join("antigravity-cli")
        .join("conversations");
    std::fs::create_dir_all(&conv_dir).unwrap();
    let calls_log = fake_gemini.path().join("persist-side-acp.jsonl");
    std::fs::write(&calls_log, "").unwrap();
    let side_js = build_fake_acp_server_js(
        &calls_log,
        &fake_gemini.path().join("persist-side-counter.txt"),
        None,
        "",
        "{ sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }",
        r#"
  if (q.method === 'session/fork') {
    const n = nextCounter();
    const sid = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
    reply(q.id, {
      sessionId: sid,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: BASE_CONFIG_OPTIONS
    });
    return;
  }
  if (q.method === 'session/resume') {
    reply(q.id, {
      sessionId: q.params.sessionId,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: BASE_CONFIG_OPTIONS
    });
    return;
  }
  if (q.method === 'session/prompt') {
    console.log(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: q.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '临时聊出的关键结论' } } }
    }));
    reply(q.id, { stopReason: 'end_turn' });
    return;
  }
"#,
    );
    let fake_exe = write_fake_node_wrapper(fake_gemini.path(), "fake-persist-side-agy", &side_js);
    let parent_inst_id = {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.native_id = parent_native_uuid.into();
        configure_fork_source(c, &fake_exe);
        c.supports_native_side = Some(true);
        // 模拟父会话初始尚未落盘 supports_native_goal，验证临时侧边期间异步到达的 /goal 能力在转持久并重启后不丢失。
        c.supports_native_goal = None;
        let inst = c.config.instance_id();
        ag.persist_locked(&mut saved, Some(tid)).await.unwrap();
        inst
    };
    set_persistent_side_threads(dir.path(), &parent_inst_id, false);

    // 1) 创建临时侧边并发言：异步收到 available_commands_update(/goal) 后临时态仍压制为 false，但底层已记录。
    let created = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap();
    let side_id = created["threadId"].as_str().unwrap().to_owned();
    assert_eq!(created["thread"]["ephemeral"], true);
    assert_eq!(created["thread"]["canPersist"], true);
    assert_eq!(created["thread"]["capabilities"]["goalComposer"], false);
    let side_native = ag.conversation(&side_id).await.unwrap().native_id;
    std::fs::write(conv_dir.join(format!("{side_native}.db")), b"sqlite-stub").unwrap();

    ag.record_available_commands(&side_id, vec![json!({ "name": "goal" })], true)
        .await;
    let detail_while_temp = ag.detail_authorized(&side_id, Some(&auth)).await.unwrap();
    assert_eq!(
        detail_while_temp["thread"]["capabilities"]["goalComposer"],
        false
    );
    assert_eq!(
        detail_while_temp["thread"]["nativeCapabilities"]["goal"],
        false
    );

    ag.command(
        "send",
        &json!({ "threadId": side_id, "prompt": "记录持久方案" }),
        &auth,
    )
    .await
    .unwrap();
    let rel_before = ag.related_threads(tid).await.unwrap();
    assert_eq!(rel_before["sideThreads"][0]["ephemeral"], true);
    assert_eq!(rel_before["sideThreads"][0]["canPersist"], true);

    // 同时创建一个 0 轮未发言的临时侧边（boundary_injected == false），稍后一并离线转持久并跨重启发言。
    let unspoken_side_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let unspoken_native = ag.conversation(&unspoken_side_id).await.unwrap().native_id;
    std::fs::write(
        conv_dir.join(format!("{unspoken_native}.db")),
        b"sqlite-stub",
    )
    .unwrap();
    assert!(
        !ag.conversation(&unspoken_side_id)
            .await
            .unwrap()
            .side
            .unwrap()
            .boundary_injected
    );

    // 2) 错误父 ID 与普通主会话必须拒绝。
    assert_eq!(
        ag.command(
            "persistSideThread",
            &json!({ "threadId": side_id, "parentThreadId": "antigravity-other" }),
            &auth,
        )
        .await
        .unwrap_err()
        .downcast_ref::<ApiError>()
        .map(|e| e.status_code()),
        Some(409)
    );
    assert_eq!(
        ag.command(
            "persistSideThread",
            &json!({ "threadId": tid, "parentThreadId": "antigravity-other" }),
            &auth,
        )
        .await
        .unwrap_err()
        .downcast_ref::<ApiError>()
        .map(|e| e.status_code()),
        Some(409)
    );

    // 3) 关闭存活运行时后原地升级为持久侧边（走离线查盘 + 重复调用幂等）：解锁目标能力、关闭标签保留历史、拒绝按临时侧边误清盘。
    let stale_ephemeral_snapshot = ag.conversation(&side_id).await.unwrap();
    assert_eq!(stale_ephemeral_snapshot.side_ephemeral(), Some(true));
    close_all_runtimes(&ag).await;
    let persisted = ag
        .command(
            "persistSideThread",
            &json!({ "threadId": side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(persisted["ok"], true);
    assert_eq!(persisted["persisted"], true);
    assert_eq!(persisted["ephemeral"], false);
    assert_eq!(persisted["canPersist"], false);
    assert_eq!(persisted["thread"]["ephemeral"], false);
    assert_eq!(persisted["thread"]["canPersist"], false);
    assert_eq!(persisted["thread"]["attachedToThreadId"], tid);
    assert_eq!(persisted["thread"]["capabilities"]["goalComposer"], true);
    // 即使在途任务持有转持久前的旧 ephemeral=true 快照进入 cleanup_ephemeral_side_native，二次守卫也必须拒绝删盘与置位 native_cleaned。
    assert!(
        !ag.cleanup_ephemeral_side_native(&stale_ephemeral_snapshot)
            .await
    );
    assert!(conv_dir.join(format!("{side_native}.db")).is_file());
    assert!(
        !ag.conversation(&side_id)
            .await
            .unwrap()
            .side
            .unwrap()
            .native_cleaned
    );

    let persisted_unspoken = ag
        .command(
            "persistSideThread",
            &json!({ "threadId": unspoken_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(persisted_unspoken["ephemeral"], false);
    assert_eq!(
        persisted_unspoken["thread"]["capabilities"]["goalComposer"],
        true
    );

    let persisted_again = ag
        .command(
            "persistSideThread",
            &json!({ "threadId": side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(persisted_again["ephemeral"], false);

    let rel_after = ag.related_threads(tid).await.unwrap();
    assert_eq!(rel_after["sideThreads"][0]["ephemeral"], false);
    assert_eq!(rel_after["sideThreads"][0]["canPersist"], false);

    let close_res = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(close_res["historyRetained"], true);

    // 4) 模拟关闭并重启服务：
    //    - 冷态（未拉起 ACP）首屏详情仍保留已持久化的 goalComposer=true；
    //    - 已发言转持久侧边再次 send 时经 session/resume 重注入 systemPrompt.append 且不重复加物理分界；
    //    - 0 轮未发言转持久侧边首次 send 时经 session/resume 重注入 systemPrompt.append 并补注入唯一物理分界。
    let ag_restarted = Antigravity::open_for_test(dir.path()).unwrap();
    *ag_restarted.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let cold_detail = ag_restarted
        .detail_authorized(&side_id, Some(&auth))
        .await
        .unwrap();
    assert_eq!(cold_detail["thread"]["capabilities"]["goalComposer"], true);
    assert_eq!(cold_detail["thread"]["nativeCapabilities"]["goal"], true);
    let hist = ag_restarted
        .history_authorized(&json!({ "threadId": side_id }), Some(&auth))
        .await
        .unwrap();
    assert_eq!(hist["ephemeral"], false);
    assert_eq!(hist["data"].as_array().unwrap().len(), 1);

    let before_restart_sends = std::fs::read_to_string(&calls_log).unwrap().lines().count();
    ag_restarted
        .command(
            "send",
            &json!({ "threadId": side_id, "prompt": "重启后继续完善方案" }),
            &auth,
        )
        .await
        .unwrap();
    ag_restarted
        .command(
            "send",
            &json!({ "threadId": unspoken_side_id, "prompt": "未发言转持久后的第一问" }),
            &auth,
        )
        .await
        .unwrap();
    ag_restarted
        .command(
            "send",
            &json!({ "threadId": unspoken_side_id, "prompt": "未发言转持久后的第二问" }),
            &auth,
        )
        .await
        .unwrap();

    let restart_calls = read_acp_calls(&calls_log, before_restart_sends);
    for expected_nid in [&side_native, &unspoken_native] {
        let resume_call = restart_calls
            .iter()
            .find(|c| c["method"] == "session/resume" && c["params"]["sessionId"] == *expected_nid)
            .unwrap_or_else(|| panic!("重启续聊侧边 {expected_nid} 必须走 session/resume"));
        let append = resume_call["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
            .as_str()
            .expect("重启恢复转持久侧边必须重注入 _meta.antigravity.systemPrompt.append");
        assert_side_system_prompt(append, parent_native_uuid);
    }

    let side_prompts = read_session_prompts(&calls_log, &side_native);
    assert_eq!(side_prompts.len(), 2);
    assert!(side_prompts[0].starts_with("<side_conversation_boundary>\n"));
    assert_eq!(
        side_prompts[1], "重启后继续完善方案",
        "转持久前已注入过物理分界的侧边，重启后续聊绝不得重复注入"
    );

    let unspoken_prompts = read_session_prompts(&calls_log, &unspoken_native);
    assert_eq!(unspoken_prompts.len(), 2);
    assert!(
        unspoken_prompts[0].starts_with("<side_conversation_boundary>\n")
            && unspoken_prompts[0].contains(parent_native_uuid)
            && unspoken_prompts[0].ends_with("未发言转持久后的第一问"),
        "0 轮未发言转持久侧边重启后首条普通消息必须补注入物理分界"
    );
    assert_eq!(
        unspoken_prompts[1], "未发言转持久后的第二问",
        "0 轮未发言转持久侧边第二条消息绝不得重复注入物理分界"
    );

    // 5) 原生磁盘数据已缺失且无存活运行时的临时侧边拒绝转为持久侧边（409）；
    //    WSL 实例在 UNC 未命中且 WSL 探测不可达时返回 503，绝不误报 409 本地数据已缺失。
    let orphan_side = ag_restarted
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    close_all_runtimes(&ag_restarted).await;
    let persist_err_status = |service: &Arc<Antigravity>, side_id: &str| {
        let service = Arc::clone(service);
        let payload = json!({ "threadId": side_id, "parentThreadId": tid });
        let auth = auth.clone();
        async move {
            service
                .command("persistSideThread", &payload, &auth)
                .await
                .unwrap_err()
                .downcast_ref::<ApiError>()
                .map(|e| e.status_code())
        }
    };
    assert_eq!(
        persist_err_status(&ag_restarted, &orphan_side).await,
        Some(409)
    );
    *ag_restarted.test_gemini_root.lock().unwrap() = None;
    {
        let mut saved = ag_restarted.saved.lock().await;
        let conv = saved.conversations.get_mut(&orphan_side).unwrap();
        conv.config.distribution = "invalid/distro".into();
        conv.config.user = "elves-test".into();
    }
    assert_eq!(
        persist_err_status(&ag_restarted, &orphan_side).await,
        Some(503)
    );
    close_all_runtimes(&ag_restarted).await;
}

fn build_fork_audit_acp_wrapper(
    fake_dir: &std::path::Path,
    wrapper_name: &str,
    calls_log: &std::path::Path,
    counter_file: &std::path::Path,
    fail_fork_flag: Option<&std::path::Path>,
    session_id_prefix: &str,
) -> std::path::PathBuf {
    let extra_preamble = match fail_fork_flag {
        Some(flag) => {
            let js = serde_json::to_string(&flag.to_string_lossy().as_ref()).unwrap();
            format!("const failForkFlag = {js};")
        }
        None => String::new(),
    };
    let fail_check = if fail_fork_flag.is_some() {
        "if (fs.existsSync(failForkFlag)) { replyErr(q.id, -32000, 'simulated_fork_failure'); return; }"
    } else {
        ""
    };
    let handlers = format!(
        r#"
  if (q.method === 'session/resume' || q.method === 'session/load') {{
    reply(q.id, {{
      sessionId: q.params.sessionId,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: BASE_CONFIG_OPTIONS,
    }});
    return;
  }}
  if (q.method === 'session/fork') {{
    const n = nextCounter();
    fs.appendFileSync(callsPath, JSON.stringify({{ method: 'fixture/fork_pid', pid: process.pid, source: q.params.sessionId, n }}) + '\n');
    {fail_check}
    reply(q.id, {{
      sessionId: '{session_id_prefix}' + n,
      models: DEFAULT_MODELS,
      modes: DEFAULT_MODES,
      configOptions: BASE_CONFIG_OPTIONS,
    }});
    return;
  }}
  if (q.method === 'session/close') {{
    reply(q.id, {{}});
    return;
  }}
"#
    );
    let acp_js = build_fake_acp_server_js(
        calls_log,
        counter_file,
        None,
        &extra_preamble,
        "({ sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } })",
        &handlers,
    );
    write_fake_node_wrapper(fake_dir, wrapper_name, &acp_js)
}

async fn setup_fork_audit_env(
    prefix: &str,
) -> (
    tempfile::TempDir,
    Arc<Antigravity>,
    HarnessAuthorization,
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let (dir, ag, auth, old_rt) = audit_fixture(AUDIT_ACCEPT, false, true).await;
    old_rt.client.close().await;
    ag.runtimes.lock().await.clear();
    let fake_gemini = tempfile::tempdir().unwrap();
    *ag.test_gemini_root.lock().unwrap() = Some(fake_gemini.path().to_path_buf());
    let calls_log = fake_gemini.path().join(format!("{prefix}-calls.jsonl"));
    let counter_file = fake_gemini.path().join(format!("{prefix}-counter.txt"));
    (dir, ag, auth, fake_gemini, calls_log, counter_file)
}

#[tokio::test]
async fn busy_parent_side_and_fork_use_isolated_auxiliary_host_without_draining_parent_or_polluting_tasks()
 {
    let (_dir, ag, auth, fake_gemini, calls_log, counter_file) = setup_fork_audit_env("aux").await;
    let tid = "antigravity-audit";
    let parent_native = "11111111-2222-3333-4444-555555555555";
    let fail_fork_flag = fake_gemini.path().join("fail-fork.flag");

    // 假 ACP 进程：记录每次调用的进程 PID，供断言 session/fork 是否发生在原 Active 宿主或独立附属宿主；
    // 当 fail-fork.flag 存在时返回 -32000 模拟上游分叉失败，验证附属宿主自动退出与原宿主零损坏。
    let fake_exe = build_fork_audit_acp_wrapper(
        fake_gemini.path(),
        "fake-aux-agy",
        &calls_log,
        &counter_file,
        Some(&fail_fork_flag),
        "aaaaaaaa-bbbb-cccc-dddd-00000000000",
    );

    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        configure_fork_source(c, &fake_exe);
        c.native_id = parent_native.into();
        c.supports_native_side = Some(true);
        c.active_turn_id = None;
        c.turns = vec![json!({
            "id": "turn-1",
            "status": "completed",
            "items": [
                { "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "背景问题" }] },
                { "id": "a1", "type": "agentMessage", "status": "completed", "text": "已完成回复" }
            ]
        })]
        .into();
    }

    // 先把父会话挂载到共享 Active 宿主 h_parent。
    let parent_conv = ag.conversation(tid).await.unwrap();
    let (parent_rt, _) = ag.ensure_runtime(&parent_conv, false).await.unwrap();
    let parent_host = parent_rt.host.clone().expect("父会话应挂载在共享宿主");
    let parent_pid = parent_rt.client.os_pid().expect("父宿主应有 OS PID");
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    // 1) 源父会话执行中且持未结算后台任务：并发侧边分叉必须走独立附属宿主，
    //    原 Active 宿主绝不被降级，父宿主从未收到此次 session/fork，父后台任务零污染，
    //    且侧边关闭解绑后附属宿主立即优雅退出整树（亦不拖累父宿主转 Draining）。
    let bg_task_id = format!("{parent_native}/task-18");
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = Some("turn-running".into());
        c.turns = vec![json!({
            "id": "turn-running",
            "status": "inProgress",
            "items": [
                { "id": "u-bg", "type": "userMessage", "content": [{ "type": "text", "text": "跑长任务" }] },
                {
                    "id": "cmd-bg",
                    "type": "commandExecution",
                    "status": "inProgress",
                    "command": "cargo test",
                    "backgroundTaskId": bg_task_id
                }
            ]
        })]
        .into();
    }
    let fork_records_before = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .count();

    let busy_side_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let busy_side_rt = ag
        .runtimes
        .lock()
        .await
        .get(&busy_side_id)
        .cloned()
        .expect("活跃父会话侧边应已挂载");
    let busy_side_host = busy_side_rt.host.clone().expect("应有附属宿主");
    assert_ne!(
        busy_side_host.id, parent_host.id,
        "活跃父会话分叉严禁复用父会话原宿主"
    );
    assert_eq!(
        busy_side_host.state(),
        acp_pool::HostState::Draining,
        "独立附属分叉宿主初始必须为专用 Draining 态"
    );
    assert!(
        !busy_side_host.requires_idle_migration(),
        "附属分叉宿主在发消息时不应无故迁移回父宿主"
    );
    assert_eq!(
        parent_host.state(),
        acp_pool::HostState::Active,
        "注册附属分叉宿主严禁降级父会话原 Active 宿主"
    );
    let fork_pids: Vec<u64> = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .skip(fork_records_before)
        .filter_map(|c| c["pid"].as_u64())
        .collect();
    assert_eq!(fork_pids.len(), 1);
    assert_ne!(
        fork_pids[0],
        u64::from(parent_pid),
        "session/fork 绝不可落在父会话原宿主 PID 上"
    );
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .has_pending_native_wait(),
        "父会话后台任务状态必须保持完好零污染"
    );

    // 关闭侧边解绑后，独立附属宿主必须自动优雅退出，原 Active 宿主维持活跃。
    let _ = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": busy_side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !busy_side_host.client.has_exited() {
        assert!(
            Instant::now() < deadline,
            "侧边解绑后独立附属分叉宿主应自动优雅退出"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    // 2) 父会话主轮已结束（!active()）但仍持有未落定后台等待（has_pending_native_wait() == true）：
    //    `forkThread` 同样必须走独立附属宿主且不降级原 Active 宿主。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.turns = vec![json!({
            "id": "turn-bg-wait",
            "status": "completed",
            "items": [
                { "id": "u-w", "type": "userMessage", "content": [{ "type": "text", "text": "启动守护任务" }] },
                {
                    "id": "cmd-w",
                    "type": "commandExecution",
                    "status": "completed",
                    "command": "npm run dev",
                    "backgroundTaskId": bg_task_id
                }
            ]
        })]
        .into();
    }
    let parent_wait_conv = ag.conversation(tid).await.unwrap();
    assert!(!parent_wait_conv.active());
    assert!(parent_wait_conv.has_pending_native_wait());

    let forked_wait_id = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let forked_wait_host = ag
        .runtimes
        .lock()
        .await
        .get(&forked_wait_id)
        .and_then(|rt| rt.host.clone())
        .expect("含后台等待的分支应挂载在独立附属宿主");
    assert_ne!(forked_wait_host.id, parent_host.id);
    assert_eq!(forked_wait_host.state(), acp_pool::HostState::Draining);
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    // 2.5) 主轮已结束且无 turns 后台等待标记，但 `live_task_trackers` 仍持有未结算后台任务：
    //      `fork_source_requires_isolated_host` 必须只读返回 true，且不得副作用清空 `active_shells`。
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        c.active_turn_id = None;
        c.turns = vec![json!({
            "id": "turn-clean",
            "status": "completed",
            "items": [
                { "id": "u-c", "type": "userMessage", "content": [{ "type": "text", "text": "空闲问题" }] },
                { "id": "a-c", "type": "agentMessage", "status": "completed", "text": "空闲回复" }
            ]
        })]
        .into();
    }
    ag.seed_live_task_tracker_for_test(tid, 1813, true, true);
    let conv_with_tracker = ag.conversation(tid).await.unwrap();
    assert!(!conv_with_tracker.active());
    assert!(!conv_with_tracker.has_pending_native_wait());
    assert!(
        ag.fork_source_requires_isolated_host(&conv_with_tracker)
            .await,
        "主轮结束且无 turns 等待标记但 live_task_trackers 存在未结算后台任务时，必须判定走独立附属分叉宿主"
    );
    assert_eq!(
        ag.live_task_tracker_counts_for_test(tid),
        (1, 1),
        "忙态判定必须纯只读，严禁副作用清空 active_shells 或 open_shells"
    );
    // 清理测试注入的 tracker 后恢复完全空闲，进入锁后二次复核竞态验证。
    ag.remove_live_task_tracker(tid);
    assert!(
        !ag.fork_source_requires_isolated_host(&conv_with_tracker)
            .await,
        "清理 live_task_trackers 后完全空闲源会话应恢复允许复用共享宿主"
    );

    // 3) `sides.rs` 获取 `discover:<inst_id>` 锁后二次复核竞态：
    //    锁前父会话完全空闲（拿了共享 Active 宿主占位），等待锁期间父会话变忙，
    //    持锁后必须立即放弃原占位并切走独立附属分叉宿主，原宿主不降级且不收 session/fork。
    let inst_id = ag.conversation(tid).await.unwrap().config.instance_id();
    let discover_gate = ag.lock(&format!("discover:{inst_id}")).await;
    let discover_guard = discover_gate.lock().await;

    let fork_records_before_race = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .count();

    let ag_race = ag.clone();
    let auth_race = auth.clone();
    let race_task = tokio::spawn(async move {
        ag_race
            .command("createSideThread", &json!({ "threadId": tid }), &auth_race)
            .await
    });

    // 确定性等待 createSideThread 越过锁前空闲检查、在共享 parent_host 上预占 pending_slots 并阻塞于 discover 锁，
    // 避免固定 sleep 在高负载下抢先置忙导致加锁二次复核分支从未真正执行。
    let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while parent_host.pending_slots() == 0 {
        assert!(
            tokio::time::Instant::now() < wait_deadline,
            "等待 createSideThread 预占共享 parent_host 槽位超时，加锁二次复核竞态前置未成立"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-became-busy".into());
    }
    drop(discover_guard);

    let race_side_id = race_task.await.unwrap().unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let race_side_host = ag
        .runtimes
        .lock()
        .await
        .get(&race_side_id)
        .and_then(|rt| rt.host.clone())
        .expect("二次复核变忙后侧边应挂载在独立附属宿主");
    assert_ne!(
        race_side_host.id, parent_host.id,
        "锁前空闲、加锁时父会话已变忙必须切走独立附属分叉宿主"
    );
    assert_eq!(race_side_host.state(), acp_pool::HostState::Draining);
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    let race_fork_pids: Vec<u64> = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .skip(fork_records_before_race)
        .filter_map(|c| c["pid"].as_u64())
        .collect();
    assert_eq!(race_fork_pids.len(), 1);
    assert_ne!(
        race_fork_pids[0],
        u64::from(parent_pid),
        "加锁复核变忙后 session/fork 绝不可发往父会话原宿主 PID"
    );

    // 4) 源父会话完全空闲且无挂起后台任务：侧边分叉必须复用匹配 HostKey 的共享 Active 宿主。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
    }
    let idle_side_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let idle_side_host = ag
        .runtimes
        .lock()
        .await
        .get(&idle_side_id)
        .and_then(|rt| rt.host.clone())
        .expect("空闲侧边应已挂载宿主");
    assert_eq!(
        idle_side_host.id, parent_host.id,
        "源父会话完全空闲且无后台任务时应继续复用匹配 HostKey 的共享 Active 宿主"
    );
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    // 5) 异常注入：忙态源会话 `session/fork` 返回上游失败时，独立附属分叉宿主必须随 reservation drop
    //    立即退出并归还全部槽位（零进程/宿主残留），父会话 Active 宿主与存储状态零损坏。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = Some("turn-fail-fork".into());
    }
    let saved_count_before_fail = ag.saved.read_snapshot().conversations.len();
    let hosts_before_fail = ag.acp_pool.snapshot_non_exited_hosts().len();
    std::fs::write(&fail_fork_flag, b"1").unwrap();
    let fork_err = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .expect_err("注入 session/fork 失败时 createSideThread 必须返回错误");
    assert!(
        fork_err.to_string().contains("simulated_fork_failure"),
        "应透传真实上游分叉失败原因: {fork_err}"
    );
    let _ = std::fs::remove_file(&fail_fork_flag);
    let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while ag.acp_pool.snapshot_non_exited_hosts().len() > hosts_before_fail {
        assert!(
            tokio::time::Instant::now() < cleanup_deadline,
            "session/fork 失败后独立附属分叉宿主未自动退出回收，疑似进程/槽位泄漏"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);
    assert_eq!(parent_host.pending_slots(), 0);
    assert_eq!(
        ag.saved.read_snapshot().conversations.len(),
        saved_count_before_fail,
        "分叉失败后 SavedStore 不得残留损坏会话记录"
    );

    // 6) `turn_dispatch::fork_thread` 加 `discover:<inst_id>` 锁后二次复核竞态：
    //    锁前完全空闲预占共享宿主，等待锁期间向 `live_task_trackers` 注入未结算后台任务，
    //    加锁后必须切走独立附属分叉宿主，原宿主不降级且 tracker 计数无损。
    {
        let mut saved = ag.saved.lock().await;
        saved.conversations.get_mut(tid).unwrap().active_turn_id = None;
    }
    let fork_discover_guard = discover_gate.lock().await;
    let fork_records_before_td_race = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .count();
    let ag_td = ag.clone();
    let auth_td = auth.clone();
    let td_race_task = tokio::spawn(async move {
        ag_td
            .command("forkThread", &json!({ "threadId": tid }), &auth_td)
            .await
    });
    let td_wait_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while parent_host.pending_slots() == 0 {
        assert!(
            tokio::time::Instant::now() < td_wait_deadline,
            "等待 forkThread 预占共享 parent_host 槽位超时"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    ag.seed_live_task_tracker_for_test(tid, 2026, true, true);
    drop(fork_discover_guard);

    let td_race_id = td_race_task.await.unwrap().unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let td_race_host = ag
        .runtimes
        .lock()
        .await
        .get(&td_race_id)
        .and_then(|rt| rt.host.clone())
        .expect("forkThread 二次复核变忙后应挂载在独立附属宿主");
    assert_ne!(td_race_host.id, parent_host.id);
    assert_eq!(td_race_host.state(), acp_pool::HostState::Draining);
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);
    assert_eq!(ag.live_task_tracker_counts_for_test(tid), (1, 1));
    let td_race_pids: Vec<u64> = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .skip(fork_records_before_td_race)
        .filter_map(|c| c["pid"].as_u64())
        .collect();
    assert_eq!(td_race_pids.len(), 1);
    assert_ne!(td_race_pids[0], u64::from(parent_pid));

    // 7) `turn_dispatch::fork_thread` Liveness：清理 tracker 后完全空闲源会话应复用共享 Active 宿主。
    ag.remove_live_task_tracker(tid);
    let idle_fork_id = ag
        .command("forkThread", &json!({ "threadId": tid }), &auth)
        .await
        .unwrap()["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let idle_fork_host = ag
        .runtimes
        .lock()
        .await
        .get(&idle_fork_id)
        .and_then(|rt| rt.host.clone())
        .expect("空闲 forkThread 应已挂载宿主");
    assert_eq!(
        idle_fork_host.id, parent_host.id,
        "完全空闲且无后台任务的 forkThread 应复用共享 Active 宿主"
    );
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    close_all_runtimes(&ag).await;
    ag.acp_pool.shutdown_all(Duration::from_secs(2)).await;
}

#[tokio::test]
async fn busy_parent_fork_at_standby_host_cap_spawns_fifth_isolated_host_without_evicting_active_hosts()
 {
    let (_dir, ag, auth, fake_gemini, calls_log, counter_file) =
        setup_fork_audit_env("cap-fork").await;
    let tid = "antigravity-audit";
    let parent_native = "22222222-3333-4444-5555-666666666666";

    let fake_exe = build_fork_audit_acp_wrapper(
        fake_gemini.path(),
        "fake-cap-fork-agy",
        &calls_log,
        &counter_file,
        None,
        "bbbbbbbb-cccc-dddd-eeee-00000000000",
    );

    // 1) 在同一实例下先填满 MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE（4）个不同项目的 Active 宿主：
    //    - 第 1 个宿主挂忙态父会话（执行中 + 未结算后台任务）；
    //    - 第 2~4 个宿主挂其他 3 个不同项目（其中第 2~4 个故意拨早为空闲 60s），检验 AGY-018 独立分叉零干扰。
    let bg_task_id = format!("{parent_native}/task-18");
    let parent_proj = fake_gemini.path().join("cap-parent-proj");
    std::fs::create_dir_all(&parent_proj).unwrap();
    {
        let mut saved = ag.saved.lock().await;
        let c = saved.conversations.get_mut(tid).unwrap();
        configure_fork_source(c, &fake_exe);
        c.cwd = parent_proj.to_string_lossy().into_owned();
        c.native_id = parent_native.into();
        c.supports_native_side = Some(true);
        c.active_turn_id = Some("turn-cap-busy".into());
        c.turns = vec![json!({
            "id": "turn-cap-busy",
            "status": "inProgress",
            "items": [
                { "id": "u-cap-1", "type": "userMessage", "content": [{ "type": "text", "text": "满 4 宿主下执行后台任务" }] },
                {
                    "id": "cmd-cap-1",
                    "type": "commandExecution",
                    "status": "inProgress",
                    "command": "cargo test",
                    "backgroundTaskId": bg_task_id
                }
            ]
        })]
        .into();
    }
    let parent_conv = ag.conversation(tid).await.unwrap();
    assert!(
        parent_conv.has_pending_native_wait(),
        "前置条件：忙态父会话必须持有有效的未结算后台任务等待"
    );
    let (parent_rt, _) = ag.ensure_runtime(&parent_conv, false).await.unwrap();
    let parent_host = parent_rt.host.clone().expect("父会话应挂载共享宿主");
    let parent_pid = parent_rt.client.os_pid().expect("父宿主应有 OS PID");

    let mut sibling_hosts = Vec::new();
    for idx in 2..=acp_pool::MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE {
        let proj = fake_gemini.path().join(format!("cap-sibling-proj-{idx}"));
        std::fs::create_dir_all(&proj).unwrap();
        let sib_tid = format!("antigravity-cap-sib-{idx}");
        let mut sib = parent_conv.clone();
        sib.id = sib_tid.clone();
        sib.native_id = format!("33333333-4444-5555-6666-00000000000{idx}");
        sib.cwd = proj.to_string_lossy().into_owned();
        sib.active_turn_id = None;
        sib.turns.clear();
        ag.saved
            .lock()
            .await
            .conversations
            .insert(sib_tid.clone(), sib.clone());
        let (sib_rt, _) = ag.ensure_runtime(&sib, false).await.unwrap();
        sib_rt.last_activity_ms.store(
            now_ms().saturating_sub(60_000),
            std::sync::atomic::Ordering::Relaxed,
        );
        sibling_hosts.push(sib_rt.host.clone().unwrap());
    }
    assert_eq!(
        ag.acp_pool.snapshot_live_hosts().len(),
        acp_pool::MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE,
        "前置条件：同实例已满 4 个 Active 宿主"
    );

    // 2) 在已满 4 宿主条件下对忙态父会话发起 createSideThread（ForkFromSession）：
    //    必须直接放行第 5 个独立附属分叉宿主（0 次 503），不落在父宿主 PID 上，
    //    且既不踢掉/降级父会话原 Active 宿主，也不踢掉同实例其余 3 个原 Active 宿主。
    let side_id = ag
        .command("createSideThread", &json!({ "threadId": tid }), &auth)
        .await
        .expect("满 4 宿主下对忙态父会话创建侧边分叉必须放行，绝不可返回 503")["threadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let side_host = ag
        .runtimes
        .lock()
        .await
        .get(&side_id)
        .and_then(|rt| rt.host.clone())
        .expect("忙态侧边应挂载在独立附属分叉宿主");

    assert_ne!(side_host.id, parent_host.id);
    assert_eq!(side_host.state(), acp_pool::HostState::Draining);
    assert_eq!(
        parent_host.state(),
        acp_pool::HostState::Active,
        "满 4 宿主下开独立分叉宿主严禁降级或踢掉父会话原 Active 宿主"
    );
    assert!(parent_host.client.is_live());
    for (idx, h) in sibling_hosts.iter().enumerate() {
        assert_eq!(
            h.state(),
            acp_pool::HostState::Active,
            "独立附属分叉宿主不得误踢已有 Active 宿主 #{}",
            idx + 2
        );
        assert!(h.client.is_live());
    }
    assert_eq!(
        ag.acp_pool.snapshot_live_hosts().len(),
        acp_pool::MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE + 1,
        "满 4 宿主下忙态分叉应放行至 5 个存活宿主（4 Active + 1 独立附属 Draining）"
    );
    let fork_pids: Vec<u64> = read_acp_calls(&calls_log, 0)
        .into_iter()
        .filter(|c| c["method"] == "fixture/fork_pid")
        .filter_map(|c| c["pid"].as_u64())
        .collect();
    assert_eq!(fork_pids.len(), 1);
    assert_ne!(
        fork_pids[0],
        u64::from(parent_pid),
        "session/fork 绝不可在父会话原 Active 宿主上执行"
    );
    assert!(
        ag.conversation(tid)
            .await
            .unwrap()
            .has_pending_native_wait(),
        "父会话未结算后台任务必须保持零污染"
    );

    // 3) 侧边关闭解绑后，第 5 个独立附属宿主立即优雅退出，同实例存活宿主平稳回落至 4 个原 Active 宿主。
    let _ = ag
        .command(
            "closeSideThread",
            &json!({ "threadId": side_id, "parentThreadId": tid }),
            &auth,
        )
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !side_host.client.has_exited() {
        assert!(
            Instant::now() < deadline,
            "分叉侧边解绑后独立附属分叉宿主必须立即优雅退出"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(
        ag.acp_pool.snapshot_live_hosts().len(),
        acp_pool::MAX_IDLE_STANDBY_HOSTS_PER_INSTANCE
    );
    assert_eq!(parent_host.state(), acp_pool::HostState::Active);

    close_all_runtimes(&ag).await;
    ag.acp_pool.shutdown_all(Duration::from_secs(2)).await;
}
