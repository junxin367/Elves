use super::*;

#[test]
fn background_task_view_uses_server_time_and_keeps_missing_time_unknown() {
    let status = json!({"sessionAlive":true,"backgroundTaskItems":[
        {"id":"start","startedAtMs":1000},
        {"id":"progress","elapsedMs":2500,"sampledAtMs":4000},
        {"id":"unknown"},
        {"id":"future","startedAtMs":9000}
    ]});
    let items = background_task_items(&status, 5000);
    assert_eq!(items[0]["elapsedMs"], 4000);
    assert_eq!(items[1]["elapsedMs"], 3500);
    assert!(items[2]["elapsedMs"].is_null());
    assert!(items[3]["elapsedMs"].is_null());
    assert!(
        background_task_items(&json!({"sessionAlive":false}), 5000)
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(background_task_items(&json!({"sessionAlive":true}), 5000).is_null());
}

#[cfg(windows)]
#[test]
fn claude_wsl_command_uses_shared_instance_validation() {
    let valid = WslConfig {
        distribution: "claude-us".into(),
        user: "fixture-user".into(),
        executable: "/fixture/bin/claude".into(),
    };
    let cmd = Claude::wsl(&valid).expect("合法 WSL 配置必须构造成功");
    assert_eq!(
        cmd.as_std().get_program(),
        crate::wsl_gateway::resolve_wsl_executable().as_os_str(),
        "1-b1：Claude::wsl 必须经 wsl_gateway 去垫片寻址，不再裸用 \"wsl.exe\""
    );

    let invalid = WslConfig {
        distribution: "../Ubuntu".into(),
        ..valid
    };
    assert!(Claude::wsl(&invalid).is_err());
}

#[test]
fn wsl_claude_commands_load_login_environment_before_exec() {
    let mut command = crate::wsl_gateway::hidden_tokio_wsl_supervised_command();
    Claude::wsl_login_exec(&mut command, "/fixture/bin/claude");
    let args: Vec<_> = command
        .as_std()
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        vec![
            "--exec",
            "/bin/bash",
            "-lc",
            "exec \"$@\"",
            "--",
            "/fixture/bin/claude"
        ]
    );
}

#[test]
fn claude_parent_session_env_stripping_covers_local_and_wsl_and_preserves_effort() {
    assert_eq!(CLAUDE_PARENT_SESSION_ENV_VARS.len(), 13);
    assert!(
        !CLAUDE_PARENT_SESSION_ENV_VARS
            .iter()
            .any(|key| key.eq_ignore_ascii_case("CLAUDE_EFFORT")),
        "按用户要求保留 CLAUDE_EFFORT"
    );
    assert!(is_claude_parent_session_env_var("claudecode"));
    assert!(is_claude_parent_session_env_var(
        "CLAUDE_CODE_BRIDGE_SESSION_ID"
    ));
    assert!(is_claude_parent_session_env_var("claude_code_entrypoint"));
    assert!(!is_claude_parent_session_env_var("CLAUDE_EFFORT"));

    let assert_stripped = |cmd: &tokio::process::Command| {
        let envs: Vec<(String, Option<String>)> = cmd
            .as_std()
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        for key in CLAUDE_PARENT_SESSION_ENV_VARS {
            assert!(
                envs.iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case(key) && v.is_none()),
                "命令缺少对父会话变量 {key} 的剥离"
            );
        }
        assert!(
            !envs
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("CLAUDE_EFFORT") && v.is_none()),
            "不得移除 CLAUDE_EFFORT"
        );
        assert!(
            !envs
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("CLAUDE_CODE_ENTRYPOINT") && v.is_some()),
            "不得把 CLAUDE_CODE_ENTRYPOINT 覆写为自定义值"
        );
    };

    let local_cfg = WslConfig {
        distribution: String::new(),
        user: String::new(),
        executable: if cfg!(windows) {
            r"C:\fixture\bin\claude.exe".into()
        } else {
            "/fixture/bin/claude".into()
        },
    };
    let local_cli = Claude::cli_command(&local_cfg, None).unwrap();
    assert_stripped(&local_cli);
    let local_probe = Claude::home_probe_command(&local_cfg).unwrap();
    assert_stripped(&local_probe);
    let local_logout = Claude::build_logout_command(&local_cfg).unwrap();
    assert_stripped(&local_logout);

    let unset_prefix = claude_wsl_unset_env_prefix();
    assert!(unset_prefix.starts_with("unset "));
    assert!(unset_prefix.ends_with("; "));
    for key in CLAUDE_PARENT_SESSION_ENV_VARS {
        assert!(unset_prefix.contains(key));
    }
    assert!(!unset_prefix.contains("CLAUDE_EFFORT"));

    #[cfg(windows)]
    {
        let wsl_cfg = WslConfig {
            distribution: "claude-us".into(),
            user: "fixture-user".into(),
            executable: "/fixture/bin/claude".into(),
        };
        for wsl_cmd in [
            Claude::cli_command(&wsl_cfg, Some("/workspace")).unwrap(),
            Claude::home_probe_command(&wsl_cfg).unwrap(),
            Claude::build_logout_command(&wsl_cfg).unwrap(),
        ] {
            assert_stripped(&wsl_cmd);
            let args: Vec<String> = wsl_cmd
                .as_std()
                .get_args()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            let lc_idx = args.iter().position(|a| a == "-lc").expect("缺少 -lc");
            assert!(
                args[lc_idx + 1].starts_with(&unset_prefix),
                "WSL bash 脚本必须先 unset 父会话环境变量：{}",
                args[lc_idx + 1]
            );
        }
    }
}

#[tokio::test]
async fn image_payload_at_http_limit_keeps_room_for_the_internal_json_envelope() {
    let content = json!([{"type":"image","source":{"type":"base64","media_type":"image/png",
        "data":"A".repeat(16 * 1024 * 1024)}}]);
    let frame = json!({"type":"control_request","request_id":"limit","request":{
        "subtype":"shared_send","client_id":"images","content":content}});
    let expected = serde_json::to_vec(&frame).unwrap().len() + 1;
    assert!(expected > MAX_FRAME_BYTES && expected < super::super::MAX_ACTION_BODY_BYTES);
    for shared in [false, true] {
        let (input, output) = tokio::io::duplex(64 * 1024);
        let (writer, _) = spawn_writer(input, WRITE_TIMEOUT);
        let process = Process {
            _child: Mutex::new(None),
            writer,
            shared,
            stateless_reader: false,
            catalog_epoch: 0,
            initialization: Value::Null,
            channel: Arc::new(Channel {
                live: AtomicBool::new(true),
                generation: "frame-limit".into(),
                pending: Mutex::new(HashMap::new()),
            }),
        };
        let reader = tokio::spawn(async move {
            let mut line = Vec::new();
            BufReader::new(output)
                .read_until(b'\n', &mut line)
                .await
                .unwrap();
            line.len()
        });
        process.write(frame.clone(), None).await.unwrap();
        assert_eq!(reader.await.unwrap(), expected);
        process.channel.live.store(false, Ordering::Release);
        let failure = process.write(json!({}), None).await.unwrap_err();
        assert!(!failure.downcast_ref::<ApiError>().unwrap().outcome_unknown);
    }
}

pub(super) fn mock_duplex_process(
    generation: &str,
    initialization: Value,
    catalog_epoch: u64,
) -> (Arc<Process>, Arc<Channel>, tokio::io::DuplexStream) {
    let channel = Arc::new(Channel {
        live: AtomicBool::new(true),
        generation: generation.into(),
        pending: Mutex::new(HashMap::new()),
    });
    let (input, output) = tokio::io::duplex(64 * 1024);
    let (writer, _) = spawn_writer(input, WRITE_TIMEOUT);
    let process = Arc::new(Process {
        _child: Mutex::new(None),
        writer,
        channel: channel.clone(),
        shared: true,
        initialization,
        stateless_reader: false,
        catalog_epoch,
    });
    (process, channel, output)
}

pub(super) fn mock_passive_process(generation: &str) -> Arc<Process> {
    let (writer, _) = mpsc::channel(1);
    Arc::new(Process {
        _child: Mutex::new(None),
        writer,
        channel: Arc::new(Channel {
            live: AtomicBool::new(true),
            generation: generation.into(),
            pending: Mutex::new(HashMap::new()),
        }),
        shared: true,
        initialization: json!({}),
        stateless_reader: false,
        catalog_epoch: 0,
    })
}

pub(super) async fn reply_pending(
    channel: &Channel,
    frame: &Value,
    response: anyhow::Result<Value>,
) {
    if let Some(sender) = channel
        .pending
        .lock()
        .await
        .remove(frame["request_id"].as_str().unwrap())
    {
        let _ = sender.send(response);
    }
}

pub(super) async fn insert_conversation(service: &Claude, c: &Conversation) {
    service
        .change(|saved| {
            saved.conversations.insert(c.id.clone(), c.clone());
            Ok(())
        })
        .await
        .unwrap();
}

pub(super) async fn put_saved_conversation(service: &Claude, c: &Conversation) {
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(c.id.clone(), c.clone());
}

pub(super) async fn mutate_conversation(
    service: &Claude,
    id: &str,
    mutate: impl FnOnce(&mut Conversation),
) {
    service
        .change(|saved| {
            mutate(saved.conversations.get_mut(id).unwrap());
            Ok(())
        })
        .await
        .unwrap();
}

async fn shared_discovery_fixture(
    native_status: Option<Value>,
) -> (
    tempfile::TempDir,
    Arc<Claude>,
    Conversation,
    Arc<Mutex<Vec<Value>>>,
) {
    let (directory, service, mut c) = fixture();
    c.shared = true;
    if let Some(status) = native_status {
        c.native_status = status;
    }
    put_saved_conversation(&service, &c).await;
    let calls = discovery_fixture(&service, json!([]), json!({})).await;
    (directory, service, c, calls)
}

async fn shared_empty_fixture() -> (tempfile::TempDir, Arc<Claude>, Conversation) {
    let (directory, service, mut c) = fixture();
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;
    (directory, service, c)
}

async fn subscribed_fixture() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Arc<Claude>,
    Conversation,
    HarnessAuthorization,
    tokio::sync::broadcast::Receiver<Arc<Value>>,
) {
    let (directory, service, c) = fixture();
    let (auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    let _ = service.controller.set(Arc::downgrade(&auth.controller));
    let events = auth.controller.tunnel.subscribe_events();
    (directory, auth_directory, service, c, auth, events)
}

async fn apply_and_assert_unread(
    service: &Arc<Claude>,
    id: &str,
    frame: &Value,
    auth: &HarnessAuthorization,
    msg: &str,
) {
    service
        .apply_shared_snapshot(id, "reconnected", frame, json!({}), true)
        .await
        .unwrap();
    assert!(service.conversation(id).await.unwrap().unread, "{msg}");
    service
        .command("markRead", &json!({"threadId": id}), auth)
        .await
        .unwrap();
}

async fn first_turn_items(service: &Arc<Claude>, id: &str) -> Vec<Value> {
    service.history(&json!({"threadId": id})).await.unwrap()["data"][0]["items"]
        .as_array()
        .unwrap()
        .clone()
}

async fn merged_sidebar_first_recent(service: &Arc<Claude>) -> Value {
    let mut sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
    service.merge_sidebar(&mut sidebar).await;
    sidebar["recent"][0].clone()
}

use crate::preferences::test_environment;

pub(super) fn fixture() -> (tempfile::TempDir, Arc<Claude>, Conversation) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&root).unwrap();
    let directory = tempfile::tempdir_in(root).unwrap();
    let service = Claude::open_for_test(directory.path()).unwrap();
    let c = Conversation {
        backend: claude_backend(),
        id: format!("claude-{}", uuid::Uuid::new_v4()),
        native_id: uuid::Uuid::new_v4().to_string(),
        project_id: json!("shared-project"),
        cwd: "E:\\fixture".into(),
        linux_cwd: "/mnt/e/fixture".into(),
        config: WslConfig::default(),
        title: "测试会话".into(),
        model: "test-model".into(),
        effort: "low".into(),
        permission_mode: None,
        permission_revision: 0,
        created_at: now_ms(),
        updated_at: now_ms(),
        pinned: false,
        unread: false,
        deleted: false,
        resumed: true,
        shared: false,
        native_status: Value::Null,
        token_usage: Value::Null,
        native_control: Value::Null,
        native_clients: BTreeMap::new(),
        queued_messages: vec![],
        remote_queue: RemoteQueue::default(),
        live_preview: None,
        compaction_anchor: None,
        discovered: false,
        native_title: String::new(),
        native_history_head: String::new(),
        spent_requests: BTreeMap::new(),
        compaction_model_restore: None,
        staged_batches: Vec::new(),
        last_turn_outcome: Value::Null,
        external_transcript_dirty: false,
        transcript_mtime_ms: 0,
        transcript_size: 0,
        projected_turns_digest: 0,
        turns: vec![
            json!({"id":"turn-1","_process":"new-process","status":"inProgress","items":[]}),
        ]
        .into(),
        last_turn_status: String::new(),
    };
    (directory, service, c)
}

#[tokio::test]
async fn claude_history_returns_session_plan_outside_page_and_after_revert() {
    let (_directory, service, mut c) = fixture();
    c.turns = (0..25)
        .map(|index| {
            json!({"id":format!("turn-{index}"),
        "_nativeUserId":format!("native-{index}"),"status":"completed","items":[]})
        })
        .collect::<Vec<_>>()
        .into();
    c.turns[0]["plan"] = json!([{"step":"跨页任务","status":"pending"}]);
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(c.id.clone(), c.clone());
    for cursor in [Value::Null, json!("10")] {
        let history = service
            .history(&json!({"threadId":c.id,"cursor":cursor}))
            .await
            .unwrap();
        assert_eq!(history["sessionPlan"], c.turns[0]["plan"]);
        assert!(history["data"].as_array().unwrap().len() <= 10);
    }
    c.turns[24]["plan"] = json!([]);
    put_saved_conversation(&service, &c).await;
    assert_eq!(
        service.history(&json!({"threadId":c.id})).await.unwrap()["sessionPlan"],
        json!([])
    );
    c.turns.truncate(1);
    put_saved_conversation(&service, &c).await;
    assert_eq!(
        service.history(&json!({"threadId":c.id})).await.unwrap()["sessionPlan"],
        c.turns[0]["plan"]
    );
}

fn spawn_duplex_request_handler(
    channel: Arc<Channel>,
    output: tokio::io::DuplexStream,
    record: Option<Arc<Mutex<Vec<Value>>>>,
    mut handler: impl FnMut(&Value) -> anyhow::Result<Value> + Send + 'static,
) {
    tokio::spawn(async move {
        let mut lines = BufReader::new(output).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let request = &frame["request"];
            if let Some(calls) = &record
                && request["subtype"] != "holders"
            {
                calls.lock().await.push(request.clone());
            }
            let response = handler(request);
            reply_pending(&channel, &frame, response).await;
        }
    });
}

/// 假的在线进程：记录收到的控制请求，按子类型返回预设答复；用来验证“只读描述”不会停止任何进程。
async fn scripted_process(
    service: &Arc<Claude>,
    id: &str,
    answers: Value,
) -> Arc<Mutex<Vec<Value>>> {
    let (process, channel, output) = mock_duplex_process("scripted-process", json!({}), 0);
    let calls = Arc::new(Mutex::new(Vec::new()));
    spawn_duplex_request_handler(channel, output, Some(calls.clone()), move |request| {
        let answer = request["subtype"]
            .as_str()
            .and_then(|subtype| answers.get(subtype))
            .cloned()
            .unwrap_or_else(|| panic!("测试进程收到未预期的请求：{request}"));
        Ok(answer)
    });
    service.processes.lock().await.insert(id.into(), process);
    calls
}

#[tokio::test]
async fn open_in_claude_uses_current_mode_and_target_cli_capabilities() {
    let (_directory, service, mut c) = fixture();
    *service.test_configured_claude_mode.lock().unwrap() = Some("default".into());
    c.config.executable = format!("/tmp/{}/claude", c.native_id);
    crate::permissions::cache_test_claude_modes(
        &c.config,
        &[
            "manual",
            "plan",
            "bypassPermissions",
            "acceptEdits",
            "auto",
            "dontAsk",
        ],
    )
    .await;
    for (mode, expected) in [
        ("default", vec!["--permission-mode", "manual"]),
        ("manual", vec!["--permission-mode", "manual"]),
        ("acceptEdits", vec!["--permission-mode", "acceptEdits"]),
        ("auto", vec!["--permission-mode", "auto"]),
        ("dontAsk", vec!["--permission-mode", "dontAsk"]),
        (
            "bypassPermissions",
            vec![
                "--permission-mode",
                "bypassPermissions",
                "--allow-dangerously-skip-permissions",
            ],
        ),
        ("plan", vec!["--permission-mode", "plan"]),
        ("configured", vec![]),
    ] {
        c.permission_mode = Some(mode.into());
        put_saved_conversation(&service, &c).await;
        let (selected, _) = service.open_in_session(&c.id, true).await.unwrap().unwrap();
        assert_eq!(&selected.arguments[..2], ["--resume", c.native_id.as_str()]);
        assert_eq!(&selected.arguments[2..], expected, "{mode}");
    }

    crate::permissions::cache_test_claude_modes(&c.config, &["default"]).await;
    c.permission_mode = Some("manual".into());
    put_saved_conversation(&service, &c).await;
    let (selected, _) = service.open_in_session(&c.id, true).await.unwrap().unwrap();
    assert_eq!(&selected.arguments[2..], ["--permission-mode", "default"]);
    c.permission_mode = Some("bypassPermissions".into());
    put_saved_conversation(&service, &c).await;
    assert!(
        service
            .open_in_session(&c.id, false)
            .await
            .unwrap()
            .is_some()
    );
    assert!(service.open_in_session(&c.id, true).await.is_err());
}

#[tokio::test]
async fn open_in_wsl_session_resumes_exact_history_and_reports_who_holds_it() {
    use super::super::open_in::Occupancy;
    let (_directory, service, mut c, _calls) = shared_discovery_fixture(None).await;
    *service.test_configured_claude_mode.lock().unwrap() = Some("default".into());

    // 没有任何进程持有：直接可打开；Claude 会话不再有可 attach 的后台任务，一律按原生会话 ID resume。
    let (session, occupancy) = service.open_in_session(&c.id, true).await.unwrap().unwrap();
    assert_eq!(session.backend, "claude");
    assert_eq!(session.instance_id, c.config.instance_id());
    match &session.launch {
        super::super::open_in::CliSessionLaunch::Wsl {
            distribution,
            user,
            linux_cwd,
            executable,
        } => {
            assert_eq!(distribution, &c.config.distribution);
            assert_eq!(user, &c.config.user);
            assert_eq!(executable, &c.config.executable);
            assert_eq!(linux_cwd, &c.linux_cwd);
        }
        other => panic!("期望 Wsl 启动上下文，实际为 {other:?}"),
    }
    assert_eq!(session.arguments, ["--resume", c.native_id.as_str()]);
    assert!(session.window_title.contains(&c.native_id[..8]));
    assert_eq!(occupancy, Occupancy::Free);

    // Elves 自己的 CLI 持有（原生登记里有 Elves 自己的进程）：空闲可经确认后关闭，
    // 执行中、等待审批问答和有后台任务都不能关闭；以登记为准，不只看内存里的连接。
    let process_calls = scripted_process(&service, &c.id, json!({})).await;
    let mine = vec![json!({"pid":7,"mine":true})];
    let states = [
        (
            json!({"tempo":"idle","sessionAlive":true,"sessionStatus":"idle"}),
            &mine,
            Occupancy::HarnessIdle,
        ),
        (
            json!({"tempo":"active","sessionAlive":true,"sessionStatus":"busy"}),
            &mine,
            Occupancy::HarnessBusy,
        ),
        (
            json!({"tempo":"blocked","sessionAlive":true,"sessionStatus":"waiting","needs":"permission prompt"}),
            &mine,
            Occupancy::HarnessBusy,
        ),
        (
            json!({"tempo":"idle","sessionAlive":true,"sessionStatus":"idle","background":"1 shell"}),
            &mine,
            Occupancy::HarnessBusy,
        ),
        // CLI 刚退出、原生登记还没清除：不能当作无人持有，也不能让用户确认关闭一个不存在的占用。
        (
            json!({"tempo":"idle","sessionAlive":false}),
            &mine,
            Occupancy::HarnessBusy,
        ),
        // CLI 已因空闲回收退出且登记已清除：没有可关闭的占用。
        (
            json!({"tempo":"idle","sessionAlive":false}),
            &vec![],
            Occupancy::Free,
        ),
    ];
    for (status, holders, expected) in states {
        c.native_status = status.clone();
        service
            .saved
            .lock()
            .await
            .conversations
            .insert(c.id.clone(), c.clone());
        *service.test_holders.lock().unwrap() = holders.clone();
        let (_, occupancy) = service
            .open_in_session(&c.id, false)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(occupancy, expected, "{status}");
    }
    assert!(
        process_calls.lock().await.is_empty(),
        "准备打开入口只读核对，不能停止或控制 Elves 自己的进程"
    );

    // Harness 刚重启、还没接回宿主：宿主里的 CLI 仍在执行（原生登记里还有 Elves 自己的进程），
    // 不能当作无人持有，也不能由这里关闭。
    service.processes.lock().await.remove(&c.id);
    *service.test_holders.lock().unwrap() = mine.clone();
    c.native_status = json!({"tempo":"idle"});
    service
        .saved
        .lock()
        .await
        .conversations
        .insert(c.id.clone(), c.clone());
    let (_, occupancy) = service
        .open_in_session(&c.id, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(occupancy, Occupancy::HarnessBusy);
    let process_calls = scripted_process(&service, &c.id, json!({})).await;

    // 别的应用持有时优先报告，即使 Elves 的 CLI 也在。
    c.native_status = json!({"tempo":"idle","sessionAlive":true,"sessionStatus":"idle"});
    put_saved_conversation(&service, &c).await;
    *service.test_holders.lock().unwrap() = vec![json!({"pid":4242,"mine":false})];
    let (_, occupancy) = service
        .open_in_session(&c.id, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(occupancy, Occupancy::External);
    assert!(process_calls.lock().await.is_empty());
}

#[tokio::test]
async fn thread_read_marks_a_session_held_by_another_app_read_only_and_send_is_refused() {
    let (_directory, service, mut c, calls, _auth_dir, remote) =
        shared_idle_discovery_with_remote_auth().await;
    let queued_id = "held-queued-1";
    c.remote_queue = serde_json::from_value(json!({
        "messages": [{
            "id": queued_id,
            "payload": {"prompt": "待发队列消息", "clientUserMessageId": queued_id},
            "createdAt": 1,
            "deviceId": remote.device.id,
            "keyId": remote.device.key_id,
            "state": "queued"
        }],
        "revision": 1
    }))
    .unwrap();
    put_saved_conversation(&service, &c).await;

    let free = service.detail(&c.id).await.unwrap();
    assert_eq!(free["thread"]["externalWriter"], false);
    assert_ne!(free["thread"]["readOnly"], true);

    // 本程序自己的宿主/CLI（mine）不算外部持有；终端里的 claude 才算。
    *service.test_holders.lock().unwrap() = vec![json!({"pid":7,"mine":true})];
    assert_eq!(
        service.detail(&c.id).await.unwrap()["thread"]["externalWriter"],
        false
    );
    *service.test_holders.lock().unwrap() = vec![json!({"pid":4242,"mine":false})];
    let held = service.detail(&c.id).await.unwrap();
    assert_eq!(held["thread"]["externalWriter"], true);
    assert_eq!(held["thread"]["readOnly"], true);
    assert_eq!(
        held["thread"]["readOnlyReason"],
        "请先在那边关闭会话，才能在这里继续。"
    );

    // 服务端同样拒绝写入：不能只靠网页隐藏输入框。先验证守卫本身，再经公开写入口 `command("send", ...)` 核实拦截。
    let guard_failure = service
        .ensure_not_held_elsewhere(&service.conversation(&c.id).await.unwrap())
        .await
        .unwrap_err();
    assert_eq!(
        guard_failure
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    assert_eq!(
        guard_failure.downcast_ref::<ApiError>().unwrap().message,
        "已在另一个应用中打开"
    );
    let send_failure = service
        .command(
            "send",
            &json!({
                "threadId": c.id,
                "prompt": "外部持有期间禁止发送",
                "clientUserMessageId": "held-send-refused"
            }),
            &remote,
        )
        .await
        .unwrap_err();
    let send_api_err = send_failure.downcast_ref::<ApiError>().unwrap();
    assert_eq!(send_api_err.status_code(), 409);
    assert_eq!(send_api_err.message, "已在另一个应用中打开");
    assert!(
        calls
            .lock()
            .await
            .iter()
            .all(|call| call["subtype"] == "holders"),
        "外部占用拦截后不得向读取器发出发送或写入控制请求"
    );
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .remote_queue
            .messages
            .len(),
        1,
        "外部占用拒绝写入后不得清空既有队列"
    );

    // 终端关闭后，重新读取即恢复可写，草稿和队列没有被清理。
    service.test_holders.lock().unwrap().clear();
    let released = service.detail(&c.id).await.unwrap();
    assert_eq!(released["thread"]["externalWriter"], false);
    assert_ne!(released["thread"]["readOnly"], true);
    let after = service.conversation(&c.id).await.unwrap();
    assert_eq!(after.remote_queue.revision, 1);
    assert_eq!(after.remote_queue.messages.len(), 1);
    assert_eq!(
        released["thread"]["queuedMessages"]
            .as_array()
            .map(Vec::len),
        Some(1),
        "恢复可写后队列消息仍完整保留"
    );
}

#[tokio::test]
async fn thread_read_lists_who_holds_the_session_without_leaking_process_details() {
    let (_directory, service, c, _calls) =
        shared_discovery_fixture(Some(json!({"tempo":"idle"}))).await;

    assert!(
        service.detail(&c.id).await.unwrap()["thread"]
            .get("externalHolders")
            .is_none(),
        "没有外部持有者时不带该字段，网页据此不显示“关闭其他占用”"
    );
    // 用户要求让人知道是什么在占用：只给进程类型和 PID，命令行、目录、环境等不外传；最多列八项。
    *service.test_holders.lock().unwrap() = (0..10)
        .map(|index| {
            json!({"pid":4000 + index,"mine":false,"kind":"bg","entrypoint":"cli",
            "started":"123","job":"c729d632","cwd":"/secret/project"})
        })
        .collect();
    let held = service.detail(&c.id).await.unwrap();
    let listed = held["thread"]["externalHolders"].as_array().unwrap();
    assert_eq!(listed.len(), 8);
    assert_eq!(
        listed[0],
        json!({"pid":4000,"kind":"bg","entrypoint":"cli"}),
        "只暴露 pid、kind、entrypoint"
    );
}

async fn shared_idle_discovery_with_remote_auth() -> (
    tempfile::TempDir,
    Arc<Claude>,
    Conversation,
    Arc<Mutex<Vec<Value>>>,
    tempfile::TempDir,
    HarnessAuthorization,
) {
    let (directory, service, c, calls) =
        shared_discovery_fixture(Some(json!({"tempo":"idle"}))).await;
    let (authorization_directory, remote) = crate::tests::service_dispatch_fixture().await;
    (
        directory,
        service,
        c,
        calls,
        authorization_directory,
        remote,
    )
}

#[tokio::test]
async fn release_external_holders_stops_only_foreign_processes_for_every_device_kind() {
    let (_directory, service, c, calls, _authorization_directory, remote) =
        shared_idle_discovery_with_remote_auth().await;

    // 本程序自己的宿主/CLI（mine）不受影响，终端里的 claude 被结束。
    // 用户要求网页、手机和 Android 与本机客户端一样可用：先用远程设备授权执行，不能被设备类型拒绝。
    *service.test_holders.lock().unwrap() = vec![
        json!({"pid":7,"mine":true}),
        json!({"pid":4242,"mine":false,"kind":"interactive","entrypoint":"cli"}),
    ];
    let released = service
        .command("releaseExternalHolders", &json!({"threadId":c.id}), &remote)
        .await
        .unwrap();
    assert_eq!(released["ok"], true);
    assert_eq!(released["released"], 1);
    {
        let calls = calls.lock().await;
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["subtype"], "release_holders");
        assert_eq!(calls[0]["native_id"], c.native_id);
        // 读取器用本程序宿主脚本路径识别并跳过 Elves 自己的宿主进程（独立 claude-shared.py 进程已收编至 WslSidecar 并物理删除）。
        assert_eq!(calls[0]["own"], json!(["/fixture/claude-sdk-host.py"]));
    }
    assert_eq!(
        *service.test_holders.lock().unwrap(),
        vec![json!({"pid":7,"mine":true})]
    );
    assert_eq!(
        service.detail(&c.id).await.unwrap()["thread"]["externalWriter"],
        false,
        "关闭后重新读取即恢复可写"
    );

    // 没有外部持有者时重复点击也没有副作用；本机客户端同样可以执行。
    // desktop_authorization 会清空设备表，所以必须在远程授权用完之后再创建。
    let desktop = crate::tests::desktop_authorization(remote.clone()).await;
    let again = service
        .command(
            "releaseExternalHolders",
            &json!({"threadId":c.id}),
            &desktop,
        )
        .await
        .unwrap();
    assert_eq!(again["released"], 0);
    assert_eq!(service.test_holders.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn release_external_holders_reports_stubborn_processes_to_remote_and_local_devices() {
    let (_directory, service, c, calls, _authorization_directory, remote) =
        shared_idle_discovery_with_remote_auth().await;

    // 进程不肯退出：不报告成功，说明还剩几个，网页保留占用提示；远程设备和本机客户端得到同样的结果，
    // 读取器都收到了请求（不再按设备类型拒绝）。desktop_authorization 会清空设备表使远程授权失效，
    // 所以先用远程授权，再创建本机授权。
    *service.test_holders.lock().unwrap() = vec![json!({"pid":4242,"mine":false,"stubborn":true})];
    let failure = service
        .command("releaseExternalHolders", &json!({"threadId":c.id}), &remote)
        .await
        .unwrap_err();
    let failure = failure.downcast_ref::<ApiError>().unwrap();
    assert_eq!(failure.status_code(), 409);
    assert_eq!(failure.message, "仍有 1 个进程没有退出，未能关闭其他占用");
    assert_eq!(
        service.detail(&c.id).await.unwrap()["thread"]["externalWriter"],
        true
    );
    let desktop = crate::tests::desktop_authorization(remote.clone()).await;
    let failure = service
        .command(
            "releaseExternalHolders",
            &json!({"threadId":c.id}),
            &desktop,
        )
        .await
        .unwrap_err();
    let failure = failure.downcast_ref::<ApiError>().unwrap();
    assert_eq!(failure.status_code(), 409);
    assert_eq!(failure.message, "仍有 1 个进程没有退出，未能关闭其他占用");
    assert_eq!(calls.lock().await.len(), 2);
}

#[tokio::test]
async fn release_for_terminal_stops_only_an_idle_cli_and_waits_for_the_registration_to_clear() {
    let (_directory, service, c, _calls) = shared_discovery_fixture(Some(
        json!({"tempo":"idle","sessionAlive":true,"sessionStatus":"idle"}),
    ))
    .await;

    // 执行中：拒绝关闭，不中断任务，也不等待登记。
    let busy = scripted_process(
        &service,
        &c.id,
        json!({"shared_shutdown":{"stopped":false,"reason":"active"}}),
    )
    .await;
    let failure = service.release_for_terminal(&c.id).await.unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    assert!(failure.to_string().contains("无法关闭占用"));
    assert_eq!(busy.lock().await.len(), 1);

    // 别的应用持有：不抢占，也不停止 Elves 自己的进程。
    let idle = scripted_process(&service, &c.id, json!({"shared_shutdown":{"stopped":true}})).await;
    *service.test_holders.lock().unwrap() = vec![json!({"pid":4242,"mine":false})];
    let failure = service.release_for_terminal(&c.id).await.unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().message,
        "已在另一个应用中打开"
    );
    assert!(idle.lock().await.is_empty());

    // 空闲：停止自己的 CLI；原生登记在进程退出后才清除，必须等它清除才算关闭完成。
    *service.test_holders.lock().unwrap() = vec![json!({"pid":7,"mine":true})];
    let clear = service.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        clear.test_holders.lock().unwrap().clear();
    });
    let started = Instant::now();
    service.release_for_terminal(&c.id).await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(400),
        "登记仍在时不能提前返回，否则终端会和即将退出的 CLI 同时持有会话"
    );
    assert_eq!(idle.lock().await.len(), 1);
    assert_eq!(idle.lock().await[0]["subtype"], "shared_shutdown");
    assert!(
        !service.processes.lock().await.contains_key(&c.id),
        "1-b5：release_for_terminal 成功后必须从 self.processes 摘除会话"
    );
}

async fn discovery_fixture(
    service: &Arc<Claude>,
    rows: Value,
    snapshot: Value,
) -> Arc<Mutex<Vec<Value>>> {
    discovery_fixture_response(service, rows, Ok(snapshot)).await
}

async fn discovery_fixture_response(
    service: &Arc<Claude>,
    rows: Value,
    snapshot: Result<Value, (u16, String)>,
) -> Arc<Mutex<Vec<Value>>> {
    let (process, channel, output) = mock_duplex_process("discovery-fixture", json!({}), 0);
    let calls = Arc::new(Mutex::new(Vec::new()));
    let weak = Arc::downgrade(service);
    service.test_skip_holders.store(false, Ordering::Relaxed);
    service.sdk_scripts.lock().await.insert(
        WslConfig::default().instance_id(),
        sdk::Scripts {
            host: "/fixture/claude-sdk-host.py".into(),
        },
    );
    spawn_duplex_request_handler(channel, output, Some(calls.clone()), move |request| {
        match request["subtype"].as_str() {
            Some("holders") => {
                let own = request["own"].as_array().is_some_and(|own| !own.is_empty());
                let holders: Vec<Value> = weak
                    .upgrade()
                    .map(|service| service.test_holders.lock().unwrap().clone())
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|holder| !(own && holder["mine"] == true))
                    .collect();
                if let Some(ids) = request["native_ids"].as_array() {
                    Ok(
                        json!({"externalWriters":ids.iter().filter_map(Value::as_str)
                        .map(|id| (id.to_owned(), json!(!holders.is_empty()))).collect::<serde_json::Map<_, _>>()}),
                    )
                } else {
                    Ok(json!({"holders":holders}))
                }
            }
            Some("release_holders") => {
                // 假读取器的“关闭其他占用”：结束所有不属于本程序的持有者；标记 stubborn 的不肯退出，留在 remaining 里。
                let service = weak.upgrade().unwrap();
                let mut holders = service.test_holders.lock().unwrap();
                let (kept, released): (Vec<Value>, Vec<Value>) = holders
                    .drain(..)
                    .partition(|holder| holder["mine"] == true || holder["stubborn"] == true);
                let remaining: Vec<Value> = kept
                    .iter()
                    .filter(|holder| holder["mine"] != true)
                    .cloned()
                    .collect();
                *holders = kept;
                Ok(json!({
                    "released": released.iter().map(|holder| holder["pid"].clone()).collect::<Vec<_>>(),
                    "remaining": remaining,
                    "stopFailed": []
                }))
            }
            Some("discover") => Ok(json!({"sessions":rows})),
            Some("read_history") => snapshot
                .clone()
                .map_err(|(code, message)| error(code, message)),
            _ => panic!("只读测试不能启动模型、恢复任务或发送消息"),
        }
    });
    *service
        .discovery_state(&WslConfig::default())
        .await
        .unwrap()
        .lock()
        .await = DiscoveryState {
        config: Some(WslConfig::default()),
        process: Some(process),
        ..Default::default()
    };
    calls
}

#[tokio::test]
async fn missing_native_history_clears_only_its_unread_and_preserves_the_read_failure() {
    const MISSING: &str = "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史";
    for action in ["thread", "history"] {
        for (code, message, clears) in [
            (503, MISSING, true),
            (503, "Claude 控制请求已派发，回执等待超时", false),
            (503, "Claude 控制请求已派发，连接已关闭", false),
            (403, MISSING, false),
            (503, "其他历史读取错误", false),
        ] {
            let (directory, service, mut c) = fixture();
            c.shared = true;
            c.discovered = true;
            c.unread = true;
            c.pinned = true;
            let mut other = c.clone();
            other.id = format!("claude-{}", uuid::Uuid::new_v4());
            other.native_id = uuid::Uuid::new_v4().to_string();
            service
                .change(|saved| {
                    saved.conversations.insert(c.id.clone(), c.clone());
                    saved.conversations.insert(other.id.clone(), other.clone());
                    Ok(())
                })
                .await
                .unwrap();
            let calls =
                discovery_fixture_response(&service, json!([]), Err((code, message.into()))).await;
            let failure = match action {
                "thread" => service.detail(&c.id).await.unwrap_err(),
                _ => service
                    .history(&json!({"threadId":c.id,"cursor":null}))
                    .await
                    .unwrap_err(),
            };
            let api_err = failure.downcast_ref::<ApiError>().unwrap();
            assert_eq!(api_err.status_code(), code, "{action}: {code} {message}");
            assert_eq!(api_err.message, message, "{action}: {code} {message}");
            assert_eq!(calls.lock().await.len(), 1, "失败不重读或重发任务");
            let restored = Claude::open_for_test(directory.path()).unwrap();
            let current = restored.conversation(&c.id).await.unwrap();
            assert_eq!(current.unread, !clears, "{action}: {code} {message}");
            assert_eq!(current.turns, c.turns, "清除未读不能删除保留历史");
            assert!(restored.conversation(&other.id).await.unwrap().unread);
            let mut sidebar = json!({"recent":[],"pinnedThreads":[],
                "projects":[{"id":c.project_id,"threads":[]}]});
            restored.merge_sidebar(&mut sidebar).await;
            let matched: Vec<&Value> = sidebar["recent"]
                .as_array()
                .unwrap()
                .iter()
                .chain(sidebar["pinnedThreads"].as_array().unwrap())
                .chain(sidebar["projects"][0]["threads"].as_array().unwrap())
                .filter(|row| row["id"] == c.id)
                .collect();
            assert_eq!(
                matched.len(),
                3,
                "{action}: recent/pinnedThreads/projects 均须命中目标会话 ({code} {message})"
            );
            for row in matched {
                assert_eq!(row["hasUnreadTurn"], !clears);
            }
        }
    }
}

#[tokio::test]
async fn missing_native_history_uses_desktop_permission_and_keeps_remote_read_only() {
    const MISSING: &str = "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史";
    for desktop in [false, true] {
        for action in ["thread", "history"] {
            let (_directory, service, mut c) = fixture();
            let (_auth_directory, mut authorization) =
                crate::tests::service_dispatch_fixture().await;
            if desktop {
                authorization = crate::tests::desktop_authorization(authorization).await;
            } else {
                authorization
                    .controller
                    .publish_access_policy(&crate::RemoteAccessSettings {
                        enabled: true,
                        read_only: true,
                        ..Default::default()
                    });
            }
            c.shared = true;
            c.discovered = true;
            c.unread = true;
            service
                .change(|saved| {
                    saved.conversations.insert(c.id.clone(), c.clone());
                    Ok(())
                })
                .await
                .unwrap();
            discovery_fixture_response(&service, json!([]), Err((503, MISSING.into()))).await;
            let failure = if action == "thread" {
                service.detail_authorized(&c.id, Some(&authorization)).await
            } else {
                service
                    .history_authorized(&json!({"threadId":c.id}), Some(&authorization))
                    .await
            }
            .unwrap_err();
            assert_eq!(failure.downcast_ref::<ApiError>().unwrap().message, MISSING);
            assert_eq!(
                service.conversation(&c.id).await.unwrap().unread,
                !desktop,
                "{action}: 远程只读不能阻止本机清理未读，也不能被远程读取绕过"
            );
        }
    }
}

#[tokio::test]
async fn missing_native_history_does_not_acknowledge_newer_replies_or_other_instances() {
    let (_directory, service, mut observed) = fixture();
    observed.unread = true;
    for change in ["reply", "instance", "native-id", "deleted"] {
        let mut current = observed.clone();
        match change {
            "reply" => {
                current.turns[0]["items"] = json!([
                    {"id":"new-reply","type":"agentMessage","text":"读取期间新增回复"}
                ])
            }
            "instance" => current.config.distribution = "other-instance".into(),
            "native-id" => current.native_id = uuid::Uuid::new_v4().to_string(),
            _ => current.deleted = true,
        }
        service
            .change(|saved| {
                saved.conversations.insert(current.id.clone(), current);
                Ok(())
            })
            .await
            .unwrap();
        service
            .clear_missing_history_unread(
                &observed,
                &error(
                    503,
                    "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史",
                ),
                None,
            )
            .await
            .unwrap();
        assert!(
            service.saved.lock().await.conversations[&observed.id].unread,
            "{change}: 旧读取失败不能清除变化后的未读"
        );
    }
}

#[tokio::test]
async fn native_discovery_from_empty_saved_state_reuses_projects_ids_and_deleted_tombstones() {
    let (directory, service, _) = fixture();
    assert!(
        crate::storage::read_only(directory.path(), crate::storage::Domain::Claude)
            .unwrap()
            .is_none()
    );
    let config = WslConfig::default();
    let native = "38515c78-cbe6-4961-b5b0-6ee76e81876c";
    let cli = "00000000-0000-4000-8000-000000000001";
    // 跨 WSL/Windows 的项目归属夹具沿用 Elves 命名，根目录与子目录保持一致。
    let rows = vec![
        json!({"nativeId":native,"cwd":"/mnt/e/workspace/Elves","title":"原生标题",
        "createdAt":1000,"updatedAt":2000,"model":"gpt-6.1-sol","effort":"max","jobId":"38515c78","nativeStatus":{"tempo":"idle"}}),
        json!({"nativeId":cli,"cwd":"/home/cli-only","title":"CLI历史","createdAt":1000,"updatedAt":1500,"jobId":""}),
    ];
    let mut sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[{"id":"registered-codex-project","roots":["E:\\workspace\\Elves"],"threads":[]}]});
    service
        .register_native_sessions(&config, &rows, &sidebar)
        .await
        .unwrap();
    service
        .register_native_sessions(&config, &rows, &sidebar)
        .await
        .unwrap();
    assert_eq!(service.saved.lock().await.conversations.len(), 2);
    service.merge_sidebar(&mut sidebar).await;
    assert_eq!(sidebar["recent"].as_array().unwrap().len(), 2);
    assert_eq!(sidebar["projects"].as_array().unwrap().len(), 1);
    assert_eq!(sidebar["projects"][0]["threads"][0]["nativeId"], native);
    let id = sidebar["projects"][0]["threads"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!service.conversation(&id).await.unwrap().unread);
    service
        .change(|saved| {
            for c in saved.conversations.values_mut() {
                if c.native_id == native {
                    c.title = "网页自定义标题".into();
                    c.pinned = true;
                    c.unread = true;
                } else {
                    c.deleted = true;
                }
            }
            Ok(())
        })
        .await
        .unwrap();
    let restored = Claude::open_for_test(directory.path()).unwrap();
    restored
        .register_native_sessions(&config, &rows, &sidebar)
        .await
        .unwrap();
    let c = restored.conversation(&id).await.unwrap();
    assert_eq!(c.id, id);
    assert_eq!(c.title, "网页自定义标题");
    assert!(c.pinned && c.unread);
    assert_eq!(c.project_id, "registered-codex-project");
    assert!(
        restored
            .saved
            .lock()
            .await
            .conversations
            .values()
            .any(|c| c.native_id == cli && c.deleted)
    );
    assert_eq!(restored.saved.lock().await.conversations.len(), 2);
    assert!(
        restored.processes.lock().await.is_empty(),
        "重启及注册不能启动原生任务"
    );
    let unknown = native_project(&sidebar, &config, "/home/no-project");
    assert!(unknown.0.is_null());
    let nested = native_project(&sidebar, &config, "/mnt/e/workspace/Elves/crates");
    assert_eq!(nested.0, "registered-codex-project");
    let (_legacy_directory, legacy_service, mut legacy) = fixture();
    legacy.native_id = native.into();
    legacy.title = "旧网页自定义标题".into();
    legacy.project_id = Value::Null;
    legacy.turns[0]["status"] = json!("completed");
    let legacy_id = legacy.id.clone();
    legacy_service
        .change(|saved| {
            saved.conversations.insert(legacy.id.clone(), legacy);
            Ok(())
        })
        .await
        .unwrap();
    for _ in 0..2 {
        legacy_service
            .register_native_sessions(&config, &rows, &sidebar)
            .await
            .unwrap();
        let migrated = legacy_service.conversation(&legacy_id).await.unwrap();
        assert!(migrated.shared && migrated.discovered);
        assert_eq!(migrated.title, "旧网页自定义标题");
        assert!(
            migrated.project_id.is_null(),
            "旧网页选择无项目不能被扫描改写"
        );
        assert!(!migrated.unread);
    }
}

#[tokio::test]
async fn session_instances_keep_native_ids_readers_models_and_sidebar_independent() {
    let (_directory, service, _) = fixture();
    let a = WslConfig::default();
    let b = WslConfig {
        distribution: "fixture-second-wsl".into(),
        ..a.clone()
    };
    let rows = vec![json!({"nativeId":"38515c78-cbe6-4961-b5b0-6ee76e81876c",
        "cwd":"/home/user/project","title":"same native UUID","createdAt":1000,"updatedAt":2000})];
    let empty = json!({"recent":[],"pinnedThreads":[],"projects":[]});
    for config in [&a, &b] {
        service
            .register_native_sessions(config, &rows, &empty)
            .await
            .unwrap();
    }
    assert_eq!(service.saved.lock().await.conversations.len(), 2);
    let reader_a = service.discovery_state(&a).await.unwrap();
    let reader_b = service.discovery_state(&b).await.unwrap();
    assert!(!Arc::ptr_eq(&reader_a, &reader_b));
    assert!(Arc::ptr_eq(
        &reader_a,
        &service.discovery_state(&a).await.unwrap()
    ));
    for (config, model) in [(&a, "model-a"), (&b, "model-b")] {
        let key = config.instance_id();
        service
            .catalog_store
            .seed_for_test(
                key,
                json!({"data":[{"model":model}]}),
                Instant::now() + MODEL_CATALOG_TTL,
            )
            .await;
        let catalog = service
            .models_in(config.clone(), "/same/project", false)
            .await
            .unwrap();
        assert_eq!(catalog["data"][0]["model"], model);
        let mut sidebar = empty.clone();
        service
            .merge_sidebar_instances(&mut sidebar, Some(&[config.instance_id()]))
            .await;
        assert_eq!(sidebar["recent"].as_array().unwrap().len(), 1);
        assert_eq!(sidebar["recent"][0]["instanceId"], config.instance_id());
        let id = sidebar["recent"][0]["id"].as_str().unwrap();
        assert_eq!(service.instance_id(id).await.unwrap(), config.instance_id());
    }
    let mut old_client = empty;
    service.merge_sidebar(&mut old_client).await;
    assert_eq!(
        old_client["recent"].as_array().unwrap().len(),
        1,
        "旧类型开关只包括原默认实例"
    );
}

#[tokio::test]
async fn discovered_model_choices_use_the_bound_instance_catalog_without_resuming() {
    let (_directory, service, mut c) = fixture();
    c.discovered = true;
    c.shared = true;
    c.config = WslConfig {
        distribution: "fixture-history-wsl".into(),
        user: "fixture-history-user".into(),
        executable: "/fixture/bin/claude".into(),
    };
    c.model = "history-haiku".into();
    c.effort = "high".into();
    c.turns[0]["status"] = json!("completed");
    insert_conversation(&service, &c).await;
    let unrelated = json!({"data":[{"model":"another-instance-model"}]});
    service
        .catalog_store
        .seed_for_test(
            WslConfig::default().instance_id(),
            unrelated,
            Instant::now() + MODEL_CATALOG_TTL,
        )
        .await;
    let history = service.session_models(&c.id, false, true).await.unwrap();
    assert_eq!(history["catalogComplete"], false);
    assert_eq!(history["data"].as_array().unwrap().len(), 1);
    assert_eq!(history["data"][0]["model"], "history-haiku");
    let catalog = normalize_models(&json!({"models":[
        {"value":"fixture-opus","supportedEffortLevels":["high","max"]},
        {"value":"history-haiku","supportedEffortLevels":["low","high"]},
        {"value":"fixture-sonnet","supportedEffortLevels":["medium","high"]}
    ]}));
    let key = c.config.instance_id();
    service
        .catalog_store
        .seed_for_test(
            key.clone(),
            catalog.clone(),
            Instant::now() + MODEL_CATALOG_TTL,
        )
        .await;
    let available = service.session_models(&c.id, true, false).await.unwrap();
    // 返回视图按实例偏好叠加 hiddenByInstance（50af590d），原始目录缓存不带该字段；未隐藏的模型为 false。
    let mut shown = catalog["data"].clone();
    for row in shown.as_array_mut().unwrap() {
        row["hiddenByInstance"] = json!(false);
    }
    assert_eq!(available["data"], shown);
    assert_eq!(available["defaultModel"], "fixture-opus");
    assert_eq!(available["defaultReasoningEffort"], "");
    let another_project = service
        .models_in(c.config.clone(), "/another/project", false)
        .await
        .unwrap();
    assert_eq!(another_project, available, "新建与历史会话必须共用实例目录");
    service
        .catalog_store
        .seed_for_test(key, catalog.clone(), Instant::now())
        .await;
    let refreshed_history = service.session_models(&c.id, false, true).await.unwrap();
    assert_eq!(refreshed_history["data"], shown);
    let saved = service.conversation(&c.id).await.unwrap();
    assert_eq!(saved.native_id, c.native_id);
    assert!(saved.config == c.config);
    assert_eq!(saved.model, c.model);
    assert_eq!(saved.effort, c.effort);
    assert_eq!(saved.turns, c.turns);
    assert!(service.processes.lock().await.is_empty());
    assert!(service.discovery.lock().await.is_empty());
}

#[tokio::test]
async fn native_discovered_history_without_job_is_read_only_paginated_and_keeps_uuid_usage() {
    let (directory, service, _) = fixture();
    let native = "38515c78-cbe6-4961-b5b0-6ee76e81876c";
    let rows = json!([{"nativeId":native,"cwd":"/mnt/e/shared","title":"原生历史","createdAt":1000,"updatedAt":2000,
        "model":"gpt-6.1-sol","effort":"max","jobId":"","nativeStatus":{"tempo":"idle"}}]);
    let mut messages = Vec::new();
    for i in 0..29 {
        messages.push(json!({"type":"user","uuid":format!("user-{i}"),"message":{"content":format!("问题-{i}")}}));
        if i == 10 {
            messages.push(json!({"type":"user","uuid":"compact","isCompactSummary":true,"message":{"content":"内部摘要"}}));
        }
        messages.push(json!({"type":"assistant","message":{"id":format!("reply-{i}"),"model":"gpt-6.1-sol",
            "content":[{"type":"text","text":"原生回复"}],"usage":{"input_tokens":181,"cache_read_input_tokens":108032,"cache_creation_input_tokens":0,"output_tokens":545}}}));
        messages.push(json!({"type":"system","subtype":"turn_duration"}));
    }
    let frame = json!({"type":"shared_snapshot","native_id":native,"job_id":"","native_status":{"tempo":"idle"},
        "messages":messages,"clients":{},"pending":[],"requests":{},"updated_at":2000,
        "context_configuration":{"maxContextTokens":600000,"model":"gpt-6.1-sol","source":{
            "kind":"configuration","key":"CLAUDE_CODE_MAX_CONTEXT_TOKENS","scope":"user-settings.env","model":"gpt-6.1-sol"},
            "native":{"model":"gpt-6.1-sol","context_window_size":1000000}}});
    let calls = discovery_fixture(&service, rows.clone(), frame.clone()).await;
    let mut sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[{"id":"same-project","roots":["E:\\shared"],"threads":[]}]});
    service.discover(&sidebar).await.unwrap();
    service.discover(&sidebar).await.unwrap();
    service.merge_sidebar(&mut sidebar).await;
    let id = sidebar["recent"][0]["id"].as_str().unwrap();
    let detail = service.detail(id).await.unwrap();
    assert_eq!(detail["thread"]["nativeId"], native);
    assert_eq!(detail["thread"]["historyFingerprint"]["turnCount"], 29);
    assert_eq!(
        detail["thread"]["historyFingerprint"]["latestTurnStatus"],
        "completed"
    );
    assert!(
        detail["thread"]["historyFingerprint"]["latestTurnId"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "detail 应返回最新轮次 ID 指纹供前端静默校验"
    );
    assert!(
        detail["thread"]["historyFingerprint"]["latestItemCount"]
            .as_u64()
            .unwrap_or(0)
            >= 2
    );
    // 支持前端首屏按 limit=4 轻量分页且游标准确衔接，非法 limit=0 返回 400
    let light_page = service
        .history(&json!({"threadId":id,"cursor":Value::Null,"limit":4}))
        .await
        .unwrap();
    assert_eq!(light_page["data"].as_array().unwrap().len(), 4);
    assert_eq!(light_page["nextCursor"], "25");
    assert!(
        service
            .history(&json!({"threadId":id,"cursor":Value::Null,"limit":0}))
            .await
            .is_err(),
        "Claude 历史分页 limit=0 应返回 400"
    );
    assert_eq!(
        detail["thread"]["historyFingerprint"]["latestItemCount"],
        light_page["data"][0]["items"].as_array().unwrap().len(),
        "detail 指纹可见条目数须与 history_authorized displayed_turn 完全一致"
    );
    assert!(
        detail["thread"].get("nativeJobId").is_none(),
        "没有可 attach 的后台任务，不再向网页提供后台任务 ID"
    );
    assert_eq!(
        detail["thread"]["tokenUsage"]["modelContextWindow"],
        1000000
    );
    assert_eq!(
        detail["thread"]["tokenUsage"]["last"]["totalTokens"],
        108213
    );
    let mut cursor = Value::Null;
    let mut ids = std::collections::HashSet::new();
    for count in [10, 10, 9] {
        let page = service
            .history(&json!({"threadId":id,"cursor":cursor}))
            .await
            .unwrap();
        assert_eq!(page["data"].as_array().unwrap().len(), count);
        for turn in page["data"].as_array().unwrap() {
            assert!(ids.insert(turn["id"].as_str().unwrap().to_owned()));
        }
        cursor = page["nextCursor"].clone();
    }
    assert!(cursor.is_null());
    assert_eq!(ids.len(), 29);
    assert!(!service.conversation(id).await.unwrap().unread);
    assert!(service.processes.lock().await.is_empty());
    assert_eq!(
        service.session_models(id, false, false).await.unwrap()["defaultModel"],
        "gpt-6.1-sol"
    );
    assert_eq!(
        calls
            .lock()
            .await
            .iter()
            .filter(|call| call["subtype"] == "discover")
            .count(),
        1,
        "高频列表刷新复用发现缓存"
    );
    let restored = Claude::open_for_test(directory.path()).unwrap();
    discovery_fixture(&restored, rows, frame.clone()).await;
    assert_eq!(
        restored.detail(id).await.unwrap()["thread"]["nativeId"],
        native
    );
    assert!(!restored.conversation(id).await.unwrap().unread);
    let mut wrong = frame.clone();
    wrong["native_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert!(
        restored
            .apply_shared_snapshot(id, "native-history-check", &wrong, json!({}), false)
            .await
            .is_err()
    );
    assert_eq!(restored.conversation(id).await.unwrap().native_id, native);
    assert_eq!(restored.conversation(id).await.unwrap().turns.len(), 29);
}

#[tokio::test]
async fn claude_restart_preserves_native_identity_project_and_wsl_without_replaying() {
    let (directory, service, c) = fixture();
    insert_conversation(&service, &c).await;
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let identity = restored.conversation(&c.id).await.unwrap();
    assert_eq!(identity.native_id, c.native_id);
    assert_eq!(identity.project_id, "shared-project");
    assert_eq!(identity.config.distribution, "wsl-elves-us");
    assert_eq!(identity.turns[0]["status"], "interrupted");
    assert!(restored.processes.lock().await.is_empty());
}

#[tokio::test]
async fn claude_old_process_result_cannot_complete_the_current_turn() {
    let (_directory, service, c) = fixture();
    insert_conversation(&service, &c).await;
    service
        .ingest(
            &c.id,
            "old-process",
            json!({"type":"result","is_error":false}),
        )
        .await
        .unwrap();
    assert!(service.conversation(&c.id).await.unwrap().active());
    service
        .ingest(
            &c.id,
            "new-process",
            json!({"type":"result","is_error":false}),
        )
        .await
        .unwrap();
    assert!(!service.conversation(&c.id).await.unwrap().active());
}

#[tokio::test]
async fn claude_sidebar_uses_the_existing_project_in_recent_and_project_views() {
    let (_directory, service, mut c) = fixture();
    c.pinned = true;
    insert_conversation(&service, &c).await;
    let mut sidebar = json!({"recent":[{"id":"codex-existing"}],"pinnedThreads":[],
        "projects":[{"id":"shared-project","name":"原项目","threads":[{"id":"codex-existing"}]}]});
    service.merge_sidebar(&mut sidebar).await;
    assert_eq!(sidebar["projects"].as_array().unwrap().len(), 1);
    assert_eq!(sidebar["recent"][1]["id"], c.id);
    assert_eq!(sidebar["projects"][0]["threads"][1]["id"], c.id);
    assert_eq!(sidebar["pinnedThreads"][0]["id"], c.id);
    assert_eq!(sidebar["projects"][0]["name"], "原项目");
}

#[tokio::test]
async fn claude_sidebar_projects_external_ownership_and_release_without_opening_history() {
    let (_directory, service, mut c) = fixture();
    c.resumed = true;
    c.pinned = true;
    put_saved_conversation(&service, &c).await;
    let calls = discovery_fixture(&service, json!([]), json!({})).await;
    for (holders, expected) in [
        (vec![json!({"pid":7,"mine":true})], false),
        (
            vec![
                json!({"pid":7,"mine":true}),
                json!({"pid":4242,"mine":false}),
            ],
            true,
        ),
        (vec![], false),
    ] {
        *service.test_holders.lock().unwrap() = holders;
        let mut sidebar = json!({"recent":[],"pinnedThreads":[],
            "projects":[{"id":c.project_id,"threads":[]}]});
        service.merge_sidebar(&mut sidebar).await;
        for row in [
            &sidebar["recent"][0],
            &sidebar["pinnedThreads"][0],
            &sidebar["projects"][0]["threads"][0],
        ] {
            assert_eq!(row["externalWriter"], expected);
            assert_eq!(row["id"], c.id);
        }
    }
    assert!(
        calls.lock().await.is_empty(),
        "列表占用检查不读历史、不启动或控制 CLI"
    );
}

#[test]
fn claude_frames_merge_stream_and_complete_message_without_duplicates() {
    let mut turn = json!({"items":[]});
    project_frame(
        &mut turn,
        &json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1"}}}),
    );
    project_frame(
        &mut turn,
        &json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"你好"}}}),
    );
    project_frame(
        &mut turn,
        &json!({"type":"assistant","message":{"id":"msg-1","content":[{"type":"text","text":"你好 Claude"}]}}),
    );
    assert_eq!(turn["items"].as_array().unwrap().len(), 1);
    assert_eq!(turn["items"][0]["text"], "你好 Claude");
    project_frame(
        &mut turn,
        &json!({"type":"assistant","message":{"id":"msg-1",
        "content":[{"type":"text","text":"你好 Claude"},{"type":"text","text":"第二个独立正文块"}]}}),
    );
    assert_eq!(turn["items"].as_array().unwrap().len(), 2);
    assert_eq!(turn["items"][0]["text"], "你好 Claude");
    assert_eq!(turn["items"][1]["text"], "第二个独立正文块");
}

#[test]
fn claude_frames_measure_tool_call_and_first_native_result_by_id() {
    let mut turn = json!({"items":[]});
    project_frame(
        &mut turn,
        &json!({"type":"assistant","timestampMs":1000,"message":{"id":"msg-1","content":[
            {"id":"tool-a","type":"tool_use","name":"Bash","input":{"command":"echo ok"}},
            {"id":"tool-b","type":"tool_use","name":"Bash","input":{"command":"echo later"}}
        ]}}),
    );
    for time in [1500, 4000] {
        project_frame(
            &mut turn,
            &json!({"type":"user","timestampMs":time,"message":{"content":[
                {"type":"tool_result","tool_use_id":"tool-a","content":"ok"}
            ]}}),
        );
    }
    assert_eq!(turn["items"][0]["toolCallAtMs"], 1000);
    assert_eq!(turn["items"][0]["toolResultAtMs"], 1500);
    assert_eq!(turn["items"][1]["toolCallAtMs"], 1000);
    assert!(turn["items"][1]["toolResultAtMs"].is_null());
}

#[test]
fn claude_project_frame_marks_commentary_and_wave_completed_final_answer() {
    let mut turn = json!({"items": []});
    project_frame(
        &mut turn,
        &json!({
            "type": "assistant",
            "timestampMs": 1_000,
            "message": {
                "id": "msg-tool",
                "stop_reason": "tool_use",
                "content": [
                    { "type": "text", "text": "先运行校验脚本" },
                    { "id": "tu-1", "type": "tool_use", "name": "Bash", "input": { "command": "echo hi" } }
                ]
            }
        }),
    );
    project_frame(
        &mut turn,
        &json!({
            "type": "assistant",
            "timestampMs": 3_000,
            "message": {
                "id": "msg-wave-1",
                "stop_reason": "end_turn",
                "content": [
                    { "type": "text", "text": "首波辅助说明" },
                    { "type": "text", "text": "首波最终结论" }
                ]
            }
        }),
    );
    let items = turn["items"].as_array().unwrap();
    assert_eq!(items[0]["type"], "agentMessage");
    assert_eq!(items[0]["phase"], "commentary");
    assert!(items[0]["waveCompleted"].is_null());
    assert_eq!(items[1]["type"], "commandExecution");
    assert_eq!(items[2]["text"], "首波辅助说明");
    assert!(items[2]["phase"].is_null());
    assert!(items[2]["waveCompleted"].is_null());
    assert_eq!(items[3]["text"], "首波最终结论");
    assert_eq!(items[3]["phase"], "final_answer");
    assert_eq!(items[3]["waveCompleted"], true);
}

#[test]
fn claude_message_timestamps_project_for_user_and_assistant() {
    let turns = project_shared_history(
        &json!({"native_status":{"tempo":"idle"},"messages":[
            {"type":"user","uuid":"user-1","timestampMs":1000,
                "message":{"content":"问题"}},
            {"type":"assistant","uuid":"assistant-1","timestampMs":2000,
                "message":{"id":"reply-1","content":[{"type":"text","text":"回复"}]}},
            {"type":"system","subtype":"turn_duration","timestampMs":3000}
        ]}),
        "timestamps",
    );
    assert_eq!(turns[0]["items"][0]["sentAtMs"], 1000);
    assert_eq!(turns[0]["items"][1]["sentAtMs"], 2000);

    let mut legacy = json!({
        "id":"legacy","turnStartedAtMs":1000,"turnCompletedAtMs":3000,
        "items":[
            {"id":"user","type":"userMessage","content":[]},
            {"id":"reply","type":"agentMessage","text":"回复"}
        ]
    });
    project_claude_message_timestamps(&mut legacy);
    assert_eq!(legacy["items"][0]["sentAtMs"], 1000);
    assert_eq!(legacy["items"][1]["sentAtMs"], 3000);
}

#[test]
fn absorbed_guidance_keeps_the_native_position_and_its_web_identity() {
    // 用户要求引导消息停在发送时执行到的位置，不能在整轮结束后落到末尾（claude_shared.py queued_human_prompt）：
    // 读取器把执行中被吸收的引导附件转成用户行，位置在工具结果之后、下一段回复之前，并经 source_uuid 关联网页消息 ID。
    // 行时间是发送时间（早于它前面那条工具结果），投影按文件顺序而不是时间排序。
    let turns = project_shared_history(
        &json!({"native_status":{"tempo":"idle"},
            "clients":{"first":"web-first","absorbed":"web-guide"},
            "messages":[
            {"type":"user","uuid":"first","timestampMs":1000,"nativeEditable":true,
                "message":{"content":"开始"}},
            {"type":"assistant","uuid":"call","timestampMs":2000,"message":{"id":"call-1",
                "content":[{"type":"tool_use","id":"tool-1","name":"Bash",
                    "input":{"command":"sleep 300"}}]}},
            {"type":"user","uuid":"result","timestampMs":3000,"message":{"content":[
                {"type":"tool_result","tool_use_id":"tool-1","content":"done"}]}},
            {"type":"user","uuid":"absorbed","timestampMs":2500,"nativeEditable":false,
                "attachment":{"type":"queued_command","source_uuid":"sent"},
                "message":{"role":"user","content":[{"type":"text","text":"后台任务进展如何"}]}},
            {"type":"assistant","uuid":"reply","timestampMs":3100,"message":{"id":"reply-1",
                "content":[{"type":"text","text":"收到"}]}},
            {"type":"system","subtype":"turn_duration","timestampMs":4000}
        ]}),
        "guidance",
    );
    assert_eq!(
        turns.len(),
        2,
        "吸收点之前的执行留在原轮次，引导消息开启之后的显示轮次"
    );
    assert_eq!(turns[0]["id"], "web-first");
    assert_eq!(turns[0]["items"].as_array().unwrap().len(), 2);
    assert!(
        turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["type"] != "agentMessage"),
        "引导之后的回复不能回到引导之前的轮次"
    );
    let guided = &turns[1];
    assert_eq!(
        guided["id"], "web-guide",
        "沿用网页发送时的消息 ID，客户端按它接替本地回执"
    );
    assert_eq!(guided["_nativeUserId"], "absorbed");
    assert_eq!(
        guided["_nativeEditable"], false,
        "吸收在工具轮次中的引导不是原生回退点"
    );
    assert_eq!(guided["items"][0]["type"], "userMessage");
    assert_eq!(guided["items"][0]["clientId"], "web-guide");
    assert_eq!(guided["items"][0]["content"][0]["text"], "后台任务进展如何");
    assert_eq!(guided["items"][1]["type"], "agentMessage");
    assert_eq!(guided["items"][1]["text"], "收到");
}

#[test]
fn native_block_identity_keeps_distinct_text_and_reasoning_with_equal_prefixes() {
    for (kind, field) in [("text", "text"), ("thinking", "thinking")] {
        let mut turn = json!({"items":[]});
        for (index, text) in [(0, "已完成"), (1, "已完成更多内容"), (2, "已完成")] {
            project_frame(
                &mut turn,
                &json!({"type":"assistant","apiBlockIndex":index,
                "message":{"id":"same-response","content":[{"type":kind,field:text}]}}),
            );
        }
        assert_eq!(
            turn["items"].as_array().unwrap().len(),
            3,
            "相同前缀不代表同一原生块"
        );
        assert_eq!(turn["items"][0]["id"], "same-response-0");
        assert_eq!(turn["items"][1]["id"], "same-response-1");
        assert_eq!(turn["items"][2]["id"], "same-response-2");
        let before = turn.clone();
        project_frame(
            &mut turn,
            &json!({"type":"assistant","apiBlockIndex":1,
            "message":{"id":"same-response","content":[{"type":kind,field:"已完成更多内容"}]}}),
        );
        assert_eq!(turn, before, "同块重读仍幂等");
    }
}

#[test]
fn claude_models_use_reported_capabilities_and_do_not_invent_effort() {
    let catalog = normalize_models(&json!({"models":[
        {"value":"opus","displayName":"Opus","supportedEffortLevels":["low","high","max"]},
        {"value":"haiku","displayName":"Haiku"}]}));
    assert_eq!(
        catalog["data"][0]["supportedReasoningEfforts"][2]["reasoningEffort"],
        "max"
    );
    assert_eq!(catalog["data"][1]["supportedReasoningEfforts"], json!([]));
    let single = normalize_models(&json!({"models":[
        {"value":"default","resolvedModel":"model-a"},
        {"value":"model-a","resolvedModel":"model-a","supportedEffortLevels":["low"]}]}));
    assert_eq!(single["data"].as_array().unwrap().len(), 1);
    assert_eq!(single["defaultModel"], "model-a");
}

#[test]
fn claude_new_session_defaults_respect_explicit_effort_model_and_capabilities() {
    let catalog = json!({"defaultModel":"sol","defaultReasoningEffort":"max","data":[
        {"model":"sol","resolvedModel":"gpt-6.1-sol","supportedReasoningEfforts":[{"reasoningEffort":"high"},{"reasoningEffort":"max"}]},
        {"model":"other","supportedReasoningEfforts":[{"reasoningEffort":"high"}]}]});
    assert_eq!(
        new_session_model_defaults(&json!({"prompt":"test"}), &catalog)["reasoningEffort"],
        "max"
    );
    assert_eq!(
        new_session_model_defaults(&json!({"model":"gpt-6.1-sol"}), &catalog)["reasoningEffort"],
        "max"
    );
    assert_eq!(
        new_session_model_defaults(&json!({"reasoningEffort":"high"}), &catalog)["reasoningEffort"],
        "high"
    );
    assert_eq!(
        new_session_model_defaults(&json!({"reasoningEffort":""}), &catalog)["reasoningEffort"],
        ""
    );
    assert!(
        new_session_model_defaults(&json!({"model":"other"}), &catalog)["reasoningEffort"]
            .is_null()
    );
    let mut unsupported = catalog.clone();
    unsupported["defaultReasoningEffort"] = json!("ultra");
    assert!(new_session_model_defaults(&json!({}), &unsupported)["reasoningEffort"].is_null());
    let (_directory, _service, mut c) = fixture();
    c.model.clear();
    c.effort.clear();
    let initial = new_session_model_defaults(&json!({}), &catalog);
    assert_eq!(
        model_selection(&c, &initial, &catalog).unwrap(),
        ("sol", "max")
    );
}

#[test]
fn claude_followup_preserves_effort_but_explicit_reset_and_model_switch_do_not_inherit_it() {
    let (_directory, _service, mut c) = fixture();
    c.model = "gpt-6.1-sol".into();
    c.effort = "max".into();
    let catalog = normalize_models(&json!({"models":[
        {"value":"gpt-6.1-sol","supportedEffortLevels":["medium","high","max"]},
        {"value":"haiku","supportedEffortLevels":["low","high"]}]}));
    for payload in [json!({"prompt":"排队补充"}), json!({"model":"gpt-6.1-sol"})] {
        assert_eq!(
            model_selection(&c, &payload, &catalog).unwrap(),
            ("gpt-6.1-sol", "max")
        );
    }
    assert_eq!(
        model_selection(&c, &json!({"reasoningEffort":""}), &catalog).unwrap(),
        ("gpt-6.1-sol", "")
    );
    assert_eq!(
        model_selection(&c, &json!({"model":"haiku"}), &catalog).unwrap(),
        ("haiku", "")
    );
    assert!(
        model_selection(
            &c,
            &json!({"model":"haiku","reasoningEffort":"max"}),
            &catalog
        )
        .is_err()
    );
}

#[test]
fn claude_model_aliases_accept_reported_effort_and_preserve_same_model_selection() {
    let (_directory, _service, mut c) = fixture();
    c.model = "claude-opus-5-5".into();
    c.effort = "max".into();
    let catalog = normalize_models(&json!({"models":[
        {"value":"opus","resolvedModel":"claude-opus-5-5","supportedEffortLevels":["low","medium","high","xhigh","max"]},
        {"value":"sonnet","resolvedModel":"claude-sonnet-5-5","supportedEffortLevels":["medium","high"]},
        {"value":"haiku","resolvedModel":"claude-haiku-4-5","supportedEffortLevels":[]}
    ]}));
    assert_eq!(
        model_selection(&c, &json!({}), &catalog).unwrap(),
        ("claude-opus-5-5", "max")
    );
    assert_eq!(
        model_selection(&c, &json!({"model":"opus"}), &catalog).unwrap(),
        ("opus", "max")
    );
    assert_eq!(
        model_selection(&c, &json!({"reasoningEffort":"high"}), &catalog).unwrap(),
        ("claude-opus-5-5", "high")
    );
    assert_eq!(
        model_selection(&c, &json!({"reasoningEffort":""}), &catalog).unwrap(),
        ("claude-opus-5-5", "")
    );
    assert_eq!(
        model_selection(&c, &json!({"model":"sonnet"}), &catalog).unwrap(),
        ("sonnet", "")
    );
    for payload in [
        json!({"model":"claude-sonnet-5-5","reasoningEffort":"max"}),
        json!({"model":"haiku","reasoningEffort":"high"}),
        json!({"model":"claude-opus-unreported","reasoningEffort":"max"}),
    ] {
        assert!(model_selection(&c, &payload, &catalog).is_err());
    }
    c.model = "opus".into();
    assert_eq!(
        model_selection(&c, &json!({"model":"claude-opus-5-5"}), &catalog).unwrap(),
        ("claude-opus-5-5", "max")
    );
}

#[test]
fn claude_model_exact_identity_precedes_an_alias_with_different_capabilities() {
    let (_directory, _service, mut c) = fixture();
    c.model = "claude-opus-5-5".into();
    c.effort = "low".into();
    let catalog = normalize_models(&json!({"models":[
        {"value":"opus","resolvedModel":"claude-opus-5-5","supportedEffortLevels":["high","max"]},
        {"value":"claude-opus-5-5","supportedEffortLevels":["low"]}
    ]}));
    assert_eq!(
        model_selection(&c, &json!({}), &catalog).unwrap(),
        ("claude-opus-5-5", "low")
    );
    assert!(model_selection(&c, &json!({"reasoningEffort":"max"}), &catalog).is_err());
}

#[test]
fn claude_native_dialogs_preserve_waiting_and_require_explicit_decisions() {
    let (_, _, mut c) = fixture();
    c.shared = true;
    c.model = "sonnet".into();
    c.native_status = json!({"tempo":"blocked","sessionStatus":"waiting","needs":"dialog open"});
    c.apply_native_settings(&json!({"model":"sonnet","changes":{"model":{
        "id":"change","requested":"opus","previous":"sonnet","state":"confirmation"
    }}}));
    assert_eq!(c.view()["status"]["type"], "waiting");
    assert!(!c.running_for_send(), "等待确认不能触发普通消息入网页队列");
    assert_eq!(c.view()["model"], "sonnet");
    assert_eq!(
        c.view()["nativeSettings"]["changes"]["model"]["requested"],
        "opus"
    );
    c.apply_native_settings(&json!({"model":"sonnet","changes":{"model":{
        "id":"change","requested":"opus","state":"rejected"
    }}}));
    assert_eq!(c.model, "sonnet");
    c.apply_native_settings(&json!({"model":"opus","changes":{"model":{"state":"applied"}}}));
    assert_eq!(c.model, "opus");

    for (kind, state, supported, decisions) in [
        ("model", "waiting", true, json!(["accept", "decline"])),
        ("effort", "waiting", true, json!(["accept", "decline"])),
        ("model", "submitted", true, json!([])),
        ("unknown", "waiting", false, json!([])),
        // 终端回退菜单只允许网页关闭（取消），不提供确认回退。
        ("rewind", "waiting", true, json!(["decline"])),
    ] {
        let request = permission_request(
            "thread",
            "dialog",
            &json!({
                "subtype":"native_dialog", "dialog":{"kind":kind,"state":state,
                    "remoteSupported":supported,"target":"Opus 5.5","description":"原生提示"}
            }),
        )
        .unwrap();
        assert_eq!(request["method"], "item/commandExecution/requestApproval");
        assert_eq!(request["params"]["nativeDialog"]["description"], "原生提示");
        assert_eq!(request["params"]["availableDecisions"], decisions);
    }
}

#[test]
fn claude_live_questions_share_question_cards_and_keep_all_questions() {
    let (_directory, _service, mut c) = fixture();
    c.shared = true;
    c.native_status = json!({"tempo":"blocked","sessionStatus":"waiting","needs":"input needed"});
    assert_eq!(
        c.view()["status"],
        json!({"type":"waiting","activeFlags":["waitingOnUserInput"]})
    );
    assert!(!c.running_for_send());
    let raw = json!({"subtype":"can_use_tool","tool_name":"AskUserQuestion",
    "nativeQuestion":{"id":"live-question","state":"waiting"},
    "input":{"questions":[
        {"question":"选择分支？","options":[{"label":"test"},{"label":"pre-production"}]},
        {"question":"只有主分支怎么办？","options":[{"label":"master"},{"label":"跳过"}]}
    ]}});
    let request = permission_request("thread", "live-question", &raw).unwrap();
    assert_eq!(request["method"], "item/tool/requestUserInput");
    assert_eq!(request["params"]["questions"].as_array().unwrap().len(), 2);
    assert_eq!(
        request["params"]["questions"][1]["id"],
        "只有主分支怎么办？"
    );
    assert_eq!(request["params"]["nativeQuestion"]["state"], "waiting");
    assert_eq!(request["_claude"], raw);
}

#[test]
fn claude_permission_requests_preserve_native_questions_and_only_offer_once() {
    let q = permission_request(
        "thread",
        "req",
        &json!({"subtype":"can_use_tool","tool_name":"AskUserQuestion",
        "input":{"questions":[{"question":"选择目录","options":[{"label":"项目"}]}]}}),
    )
    .unwrap();
    assert_eq!(q["params"]["questions"][0]["id"], "选择目录");
    let p = permission_request(
        "thread",
        "req",
        &json!({"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"pwd"}}),
    )
    .unwrap();
    assert!(
        !p["params"]["availableDecisions"]
            .as_array()
            .unwrap()
            .contains(&json!("acceptForSession"))
    );
    assert!(input_content(&json!({"prompt":"test","goalMode":true})).is_err());
}

async fn attach_mock_passive_process(service: &Claude, id: &str, generation: &str) {
    service
        .processes
        .lock()
        .await
        .insert(id.to_owned(), mock_passive_process(generation));
}

#[tokio::test]
async fn shared_unread_tracks_new_content_not_previews_status_or_reconnections() {
    let (directory, service, c) = shared_empty_fixture().await;
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    attach_mock_passive_process(&service, &c.id, "first").await;
    let mut frame = json!({"type":"shared_snapshot","native_id":c.native_id,
    "job_id":&c.native_id[..8],"native_status":{"tempo":"active"},
    "clients":{"native-user":"web-client"},"pending":[],"requests":{},
    "messages":[
        {"type":"user","uuid":"native-user","message":{"content":"问题"}},
        {"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"回复"}]}}
    ]});
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    assert_eq!(
        service.conversation(&c.id).await.unwrap().updated_at,
        c.updated_at,
        "重启恢复快照缺少原生时间戳时不能把会话更新时间改成当前时间"
    );
    assert!(service.conversation(&c.id).await.unwrap().unread);
    service
        .command("markRead", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    assert!(!service.conversation(&c.id).await.unwrap().unread);
    service
        .ingest_shared_preview(
            &c.id,
            "first",
            &json!({
                "native_user_id": "native-user",
                "message_id": "reply",
                "items": [{ "index": 0, "text": "临时预览" }]
            }),
        )
        .await
        .unwrap();
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    assert!(
        !service.conversation(&c.id).await.unwrap().unread,
        "移除临时预览不是新消息"
    );
    frame["native_status"]["tempo"] = json!("idle");
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    assert!(
        !service.conversation(&c.id).await.unwrap().unread,
        "仅执行状态变化不能恢复蓝点"
    );
    attach_mock_passive_process(&service, &c.id, "reconnected").await;
    service
        .ingest_shared(&c.id, "reconnected", &frame)
        .await
        .unwrap();
    assert!(
        !service.conversation(&c.id).await.unwrap().unread,
        "连接代次变化不是新消息"
    );
    let restored = Claude::open_for_test(directory.path()).unwrap();
    attach_mock_passive_process(&restored, &c.id, "restored").await;
    frame["clients"]["native-user"] = json!("reconciled-client");
    restored
        .ingest_shared(&c.id, "restored", &frame)
        .await
        .unwrap();
    let read = restored.conversation(&c.id).await.unwrap();
    assert!(!read.unread, "重启及客户端身份补齐后仍保持已读");
    let mut sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[]});
    restored.merge_sidebar(&mut sidebar).await;
    assert_eq!(sidebar["recent"][0]["hasUnreadTurn"], false);
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"assistant","message":{"id":"new-reply","content":[{"type":"text","text":"新增回复"}]}}));
    restored
        .ingest_shared(&c.id, "restored", &frame)
        .await
        .unwrap();
    assert!(
        restored.conversation(&c.id).await.unwrap().unread,
        "真正新增回复仍提示未读"
    );
    restored
        .command("markRead", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();
    frame["messages"][2]["message"]["content"][0]["text"] = json!("新增回复的后续正文");
    restored
        .ingest_shared(&c.id, "restored", &frame)
        .await
        .unwrap();
    assert!(
        restored.conversation(&c.id).await.unwrap().unread,
        "同一消息新增正文也不能漏报"
    );
}

#[tokio::test]
async fn shared_unread_background_state_changes_remain_read_after_restart() {
    let (directory, service, c) = shared_empty_fixture().await;
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    let mut frame = json!({"native_id":c.native_id,"job_id":&c.native_id[..8],
    "native_status":{"tempo":"idle","sessionAlive":true},
    "clients":{"native-user":"web-client"},"pending":[],"requests":{},
    "messages":[
        {"type":"user","uuid":"native-user","timestampMs":1,
            "message":{"content":"执行后台构建"}},
        {"type":"assistant","message":{"id":"reply","content":[
            {"type":"tool_use","id":"background-command","name":"Bash",
                "input":{"command":"make","run_in_background":true}}]}},
        {"type":"user","uuid":"tool-result",
            "nativeToolResult":{"toolUseId":"background-command","backgroundTaskId":"bg1"},
            "message":{"content":[{"type":"tool_result","tool_use_id":"background-command",
                "content":"后台构建已启动"}]}},
        {"type":"system","uuid":"turn-done","subtype":"turn_duration","timestampMs":10}
    ]});
    service
        .apply_shared_snapshot(&c.id, "connected", &frame, json!({}), true)
        .await
        .unwrap();
    service
        .command("markRead", &json!({"threadId":c.id}), &auth)
        .await
        .unwrap();

    frame["native_status"]["sessionAlive"] = json!(false);
    service
        .apply_shared_snapshot(&c.id, "disconnected", &frame, json!({}), true)
        .await
        .unwrap();
    let offline = service.conversation(&c.id).await.unwrap();
    assert_eq!(offline.turns[0]["items"][1]["backgroundStatus"], "unknown");
    assert!(
        !offline.unread,
        "离线补齐后台状态不能将已读历史重新标成未读"
    );

    let restored = Claude::open_for_test(directory.path()).unwrap();
    assert!(!restored.conversation(&c.id).await.unwrap().unread);
    frame["native_status"]["sessionAlive"] = json!(true);
    restored
        .apply_shared_snapshot(&c.id, "reconnected", &frame, json!({}), true)
        .await
        .unwrap();
    let online = restored.conversation(&c.id).await.unwrap();
    assert_eq!(online.turns[0]["items"][1]["backgroundStatus"], "running");
    assert!(!online.unread, "重启后恢复后台运行状态仍须保持已读");

    frame["messages"][2]["message"]["content"][0]["content"] = json!("后台构建新增输出");
    apply_and_assert_unread(
        &restored,
        &c.id,
        &frame,
        &auth,
        "真正新增工具输出仍须提示未读",
    )
    .await;
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"user","uuid":"task-notification","timestampMs":20,
        "nativeTaskNotification":{"taskId":"bg1","toolUseId":"background-command",
            "status":"completed","summary":"后台构建完成"}
    }));
    apply_and_assert_unread(
        &restored,
        &c.id,
        &frame,
        &auth,
        "新的后台任务完成通知仍须提示未读",
    )
    .await;
    restored
        .change(|saved| {
            let c = saved.conversations.get_mut(&c.id).unwrap();
            for item in (&mut c.turns)
                .into_iter()
                .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
            {
                for field in ["statusOnly", "ambient", "backgroundSummary"] {
                    item.as_object_mut().unwrap().remove(field);
                }
            }
            Ok(())
        })
        .await
        .unwrap();
    let upgraded = Claude::open_for_test(directory.path()).unwrap();
    upgraded
        .apply_shared_snapshot(&c.id, "upgraded", &frame, json!({}), true)
        .await
        .unwrap();
    let read = upgraded.conversation(&c.id).await.unwrap();
    assert!(
        !read.unread,
        "升级补齐已读任务通知的展示字段与原命令摘要不能回弹未读"
    );
    let mut continuation = read.turns.to_vec();
    for item in continuation
        .iter_mut()
        .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
        .filter(|item| item["type"] == "claudeTaskNotification")
    {
        item["type"] = json!("backgroundTaskContinuation");
    }
    assert!(
        !shared_history_has_new_content(read.turns.as_arcs(), &continuation),
        "同一已读通知改为续跑行不能变成新消息"
    );
    continuation
        .iter_mut()
        .flat_map(|turn| turn["items"].as_array_mut().into_iter().flatten())
        .find(|item| item["type"] == "backgroundTaskContinuation")
        .unwrap()["summary"] = json!("新的后台结果");
    assert!(
        shared_history_has_new_content(read.turns.as_arcs(), &continuation),
        "真实新增摘要仍须提示未读"
    );
}

#[tokio::test]
async fn shared_preview_survives_metadata_snapshots_without_persisting_or_reviving_after_canonical_text()
 {
    let (directory, _auth_dir, service, mut c, _auth, mut rx) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), mock_passive_process("preview-fixture"));
    let mut frame = json!({"type":"shared_snapshot","native_id":c.native_id,
        "job_id":&c.native_id[..8],"native_status":{"tempo":"active"},
        "clients":{"native-user":"client"},"pending":[],"requests":{},
        "messages":[{"type":"user","uuid":"native-user","message":{"content":"question"}}]});
    service
        .ingest_shared(&c.id, "preview-fixture", &frame)
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}
    let preview = json!({
        "native_user_id": "native-user",
        "message_id": "reply",
        "items": [{ "index": 0, "text": "partial response" }]
    });
    service
        .ingest_shared_preview(&c.id, "preview-fixture", &preview)
        .await
        .unwrap();
    let streamed_events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    assert!(
        streamed_events
            .iter()
            .all(|ev| ev["method"] != "claude/history/updated"),
        "流式出字不再推送整轮 claude/history/updated：{streamed_events:?}"
    );
    let updated = streamed_events
        .iter()
        .find(|ev| ev["method"] == "item/updated")
        .expect("流式出字必须推送单条 item/updated");
    assert_eq!(updated["params"]["threadId"], c.id);
    assert_eq!(updated["params"]["turnId"], "client");
    assert_eq!(updated["params"]["item"]["id"], "reply-0");
    assert_eq!(updated["params"]["item"]["type"], "agentMessage");
    assert_eq!(updated["params"]["item"]["text"], "partial response");
    assert_eq!(updated["params"]["item"]["status"], "inProgress");
    let assert_reply0 = async |expected_text: &str, reason: &str| {
        let items = first_turn_items(&service, &c.id).await;
        assert_eq!(items.len(), 2, "{reason}");
        assert_eq!(items[1]["id"], "reply-0", "{reason}");
        assert_eq!(items[1]["text"], expected_text, "{reason}");
    };
    assert_reply0("partial response", "首次预览应展示 reply-0 正文").await;
    let assert_preview_ignored = async |rx: &mut tokio::sync::broadcast::Receiver<Arc<Value>>,
                                        frames: &[Value],
                                        reason: &str| {
        for frame in frames {
            service
                .ingest_shared_preview(&c.id, "preview-fixture", frame)
                .await
                .unwrap();
        }
        assert!(rx.try_recv().is_err(), "{reason}");
    };
    // 变短或内容不同的迟到帧必须忽略，不产生倒退推送。
    assert_preview_ignored(
        &mut rx,
        &[
            json!({"native_user_id":"native-user","message_id":"reply","items":[{"index":0,"text":"partial"}]}),
            json!({"native_user_id":"native-user","message_id":"reply","items":[{"index":0,"text":"divergent text"}]}),
        ],
        "变短或内容不同的迟到预览帧不得推送 item/updated",
    )
    .await;
    assert_eq!(
        first_turn_items(&service, &c.id).await[1]["text"],
        "partial response"
    );
    frame["native_status"]["detail"] = json!("metadata changed");
    service
        .ingest_shared(&c.id, "preview-fixture", &frame)
        .await
        .unwrap();
    let items = first_turn_items(&service, &c.id).await;
    assert_eq!(
        items.len(),
        2,
        "正式正文尚未变化时，状态快照不能反复删除预览"
    );
    assert_eq!(items[1]["id"], "reply-0");
    frame["native_status"]["tempo"] = json!("idle");
    service
        .ingest_shared(&c.id, "preview-fixture", &frame)
        .await
        .unwrap();
    let items = first_turn_items(&service, &c.id).await;
    assert_eq!(
        items.len(),
        2,
        "短暂空闲且没有结束证据时，已经展示的预览也不能消失"
    );
    assert_eq!(items[1]["id"], "reply-0");
    frame["native_status"]["tempo"] = json!("active");
    mutate_conversation(&service, &c.id, |conv| conv.pinned = true).await;
    let stored: Value = serde_json::from_slice(
        &crate::storage::test_read(directory.path(), crate::storage::Domain::Claude).unwrap(),
    )
    .unwrap();
    // 共享会话的正文在 SQLite 中，主存档只留空数组，且不再创建旧侧文件。
    assert_eq!(stored["conversations"][&c.id]["turns"], json!([]));
    assert!(
        !directory
            .path()
            .join("claude-session-turns")
            .join(format!("{}.json", c.id))
            .exists(),
        "SQLite 主存储下不得新建旧 claude-session-turns/{{id}}.json"
    );
    let turns: Value = Value::Array(
        service
            .session_store
            .load_session_turns_hydrated_blocking(&c.id)
            .unwrap()
            .expect("SQLite 应已持久化该共享会话正文"),
    );
    assert_eq!(
        turns[0]["items"].as_array().unwrap().len(),
        1,
        "其他设置落盘也不能把实时预览保存为正式历史"
    );
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"assistant","uuid":"reply-row","message":{
            "id":"reply","content":[{"type":"text","text":"partial **response** complete"}]}}));
    service
        .ingest_shared(&c.id, "preview-fixture", &frame)
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}
    assert_preview_ignored(
        &mut rx,
        &[
            preview.clone(),
            json!({
                "native_user_id": "native-user",
                "message_id": "reply",
                "items": [{ "index": 0, "text": "partial **response** complete extra" }]
            }),
        ],
        "同编号正式条目已完成时，迟到流式预览必须被忽略",
    )
    .await;
    assert_reply0(
        "partial **response** complete",
        "正式 Markdown 接替后，迟到流式预览不能覆盖正式正文",
    )
    .await;
    let next_preview = json!({
        "native_user_id": "native-user",
        "message_id": "reply-2",
        "items": [{ "index": 0, "text": "next response fragment" }]
    });
    service
        .ingest_shared_preview(&c.id, "retired-generation", &next_preview)
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_none()
    );
    service
        .ingest_shared_preview(&c.id, "preview-fixture", &next_preview)
        .await
        .unwrap();
    let items = first_turn_items(&service, &c.id).await;
    assert_eq!(items.len(), 3);
    assert_eq!(items[2]["id"], "reply-2-0");
    frame["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"system","subtype":"turn_duration"}));
    service
        .ingest_shared(&c.id, "preview-fixture", &frame)
        .await
        .unwrap();
    service
        .ingest_shared_preview(&c.id, "preview-fixture", &next_preview)
        .await
        .unwrap();
    let ended = service.history(&json!({"threadId":c.id})).await.unwrap();
    assert_eq!(ended["data"][0]["status"], "completed");
    assert_eq!(
        ended["data"][0]["items"].as_array().unwrap().len(),
        2,
        "已结束轮次只保留正式正文，不恢复残留或迟到预览"
    );
}

#[tokio::test]
async fn compaction_start_reaches_the_client_without_the_large_history_or_a_pending_replay() {
    let (_dir, _auth_dir, service, mut c, _auth, mut rx) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    put_saved_conversation(&service, &c).await;
    scripted_process(&service, &c.id, json!({})).await;
    let generation = "scripted-process";
    let mut rows = vec![];
    for i in 0..20 {
        rows.push(json!({"type":"user","uuid":format!("u{i}"),"message":{"content":"问"}}));
        rows.push(
            json!({"type":"assistant","uuid":format!("a{i}"),"message":{"id":format!("m{i}"),
            "content":[{"type":"text","text":"x".repeat(84_000)}]}}),
        );
        rows.push(json!({"type":"system","subtype":"turn_duration","uuid":format!("done{i}")}));
    }
    let mut frame = json!({"type":"shared_snapshot","native_id":c.native_id,"native_status":{"tempo":"idle"},
        "messages":rows,"compaction_anchor":"done19","clients":{},"pending":[],"requests":{},
        "native_control":{"compaction":{"state":"idle"},"commands":[],"compactionEvents":[]}});
    let drain = |receiver: &mut tokio::sync::broadcast::Receiver<Arc<Value>>| {
        std::iter::from_fn(|| receiver.try_recv().ok().map(Arc::unwrap_or_clone))
            .collect::<Vec<_>>()
    };
    service
        .ingest_shared(&c.id, generation, &frame)
        .await
        .unwrap();
    let initial = drain(&mut rx)
        .into_iter()
        .find(|f| f["method"] == "claude/history/updated")
        .unwrap();
    let history_bytes = serde_json::to_vec(&initial).unwrap().len();
    assert!(history_bytes > 1_600_000);
    frame["native_control"] = json!({"compaction":{"state":"pending","itemId":"cmd"},"commands":[
        {"id":"cmd","name":"compact","state":"pending"}],"compactionEvents":[]});
    service
        .ingest_shared(&c.id, generation, &frame)
        .await
        .unwrap();
    let pending = drain(&mut rx)
        .into_iter()
        .find(|f| f["method"] == "claude/history/updated")
        .unwrap();
    assert_eq!(pending["params"]["metadataOnly"], true);
    assert_eq!(pending["params"]["turns"], json!([]));
    assert!(pending["params"]["turnIds"].is_null());
    let start = json!({"type":"shared_compaction_started","native_id":c.native_id,"event":{
        "id":"cmd","source":"manual","afterUuid":"done19","status":"inProgress","startedAtMs":123456}});
    service
        .ingest(&c.id, "obsolete", start.clone())
        .await
        .unwrap();
    let mut other = start.clone();
    other["event"]["id"] = json!("other-command");
    service.ingest(&c.id, generation, other).await.unwrap();
    let mut missing = start.clone();
    missing["event"]["afterUuid"] = json!("not-in-projection");
    service.ingest(&c.id, generation, missing).await.unwrap();
    assert!(drain(&mut rx).is_empty());
    service
        .ingest(&c.id, generation, start.clone())
        .await
        .unwrap();
    service
        .ingest(&c.id, generation, start.clone())
        .await
        .unwrap();
    let frames = drain(&mut rx);
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0]["method"], "item/started");
    assert_eq!(frames[0]["params"]["turnId"], "u19");
    let start_anchor = frames[0]["params"]["item"]["compactionAnchor"].clone();
    assert_eq!(start_anchor["afterTurn"], true);
    assert_eq!(
        start_anchor["afterItemId"],
        frames[0]["params"]["afterItemId"]
    );
    let start_bytes = serde_json::to_vec(&frames[0]).unwrap().len();
    assert!(start_bytes < 1024);
    eprintln!("compaction frame bytes: history={history_bytes}, start={start_bytes}");
    assert!(native_controls::accept_live_start(
        &mut frame["native_control"],
        &start["event"]
    ));
    service
        .ingest_shared(&c.id, generation, &frame)
        .await
        .unwrap();
    assert!(
        drain(&mut rx)
            .iter()
            .all(|f| f["params"]["turns"].as_array().is_none_or(Vec::is_empty))
    );
    let history = service.history(&json!({"threadId":c.id})).await.unwrap();
    assert_eq!(
        history["data"][0]["items"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["id"],
        "cmd"
    );
    frame["native_control"]["commands"][0]["state"] = json!("completed");
    frame["native_control"]["compactionEvents"][0]["status"] = json!("completed");
    frame["native_control"]["compaction"]["state"] = json!("idle");
    service
        .ingest_shared(&c.id, generation, &frame)
        .await
        .unwrap();
    let end = drain(&mut rx)
        .into_iter()
        .find(|f| f["method"] == "claude/history/updated")
        .unwrap();
    assert_eq!(end["params"]["turns"].as_array().unwrap().len(), 1);
    assert_eq!(
        end["params"]["turns"][0]["items"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["compactionAnchor"],
        start_anchor
    );
    service.ingest(&c.id, generation, start).await.unwrap();
    assert!(drain(&mut rx).is_empty());
}

#[tokio::test]
async fn shared_usage_persists_notifies_and_updates_after_compaction_without_native_commands() {
    let (directory, _auth_directory, service, mut c, _auth, mut events) =
        subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;
    attach_mock_passive_process(&service, &c.id, "first").await;
    let mut frame = json!({"type":"shared_snapshot","native_id":c.native_id,"job_id":&c.native_id[..8],
    "native_status":{"tempo":"active"},"clients":{},"pending":[],"requests":{},"messages":[
        {"type":"user","uuid":"user","message":{"content":"问题"}},
        {"type":"assistant","message":{"id":"reply","model":"native-model","content":[{"type":"text","text":"回复"}],
            "usage":{"input_tokens":100,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200,"output_tokens":50}}}
    ]});
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    let mut usage = service.conversation(&c.id).await.unwrap().view()["tokenUsage"].clone();
    assert_eq!(usage["last"]["totalTokens"], 1300);
    assert!(usage["modelContextWindow"].is_null());
    let notifications: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter(|event| event["method"] == "thread/tokenUsage/updated")
        .collect();
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0]["params"]["tokenUsage"], usage);
    frame["context_configuration"] = json!({"maxContextTokens":600000,"model":"native-model",
        "source":{"kind":"configuration","key":"CLAUDE_CODE_MAX_CONTEXT_TOKENS","scope":"user-settings.env","model":"native-model"},
        "compaction":{"windowTokens":600000,"triggerPercent":90},
        "native":{"model":"native-model","context_window_size":1000000,"used_percentage":0.13,
            "current_usage":{"input_tokens":100,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200}}});
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    usage = service.conversation(&c.id).await.unwrap().view()["tokenUsage"].clone();
    assert_eq!(usage["modelContextWindow"], 1000000);
    assert_eq!(usage["usedPercentage"], 0.13);
    assert_eq!(usage["compaction"]["windowTokens"], 600000);
    assert_eq!(usage["last"]["totalTokens"], 1300);
    let notifications: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter(|event| event["method"] == "thread/tokenUsage/updated")
        .collect();
    assert_eq!(notifications.len(), 1, "仅容量补齐也通过原有用量通知更新");
    assert_eq!(notifications[0]["params"]["tokenUsage"], usage);
    service.ingest_shared(&c.id, "first", &frame).await.unwrap();
    assert!(
        !std::iter::from_fn(|| events.try_recv().ok())
            .any(|event| event["method"] == "thread/tokenUsage/updated")
    );
    // 快照内容合并落盘；服务正常退出时 `release` 会先写完，这里用 flush 代表同一步。
    service.flush().await.unwrap();
    let restored = Claude::open_for_test(directory.path()).unwrap();
    assert_eq!(
        restored.conversation(&c.id).await.unwrap().view()["tokenUsage"],
        usage
    );
    attach_mock_passive_process(&restored, &c.id, "reconnected").await;
    frame["messages"].as_array_mut().unwrap().extend([
        json!({"type":"user","uuid":"summary","isCompactSummary":true,"message":{"content":"内部摘要"}}),
        json!({"type":"assistant","message":{"id":"after","model":"native-model","content":[],
            "usage":{"input_tokens":11,"cache_read_input_tokens":22,"cache_creation_input_tokens":3,"output_tokens":4}}})]);
    restored
        .ingest_shared(&c.id, "reconnected", &frame)
        .await
        .unwrap();
    let reconnected = restored.conversation(&c.id).await.unwrap().token_usage;
    assert_eq!(reconnected["modelContextWindow"], 1000000);
    assert!(
        reconnected["usedPercentage"].is_null(),
        "旧请求的原生百分比不能覆盖新请求"
    );
    assert_eq!(
        reconnected["modelContextWindowSource"],
        usage["modelContextWindowSource"]
    );
    assert_eq!(reconnected["last"]["totalTokens"], 36);
    frame["context_configuration"] = json!({});
    restored
        .ingest_shared(&c.id, "reconnected", &frame)
        .await
        .unwrap();
    assert!(
        restored.conversation(&c.id).await.unwrap().token_usage["modelContextWindow"].is_null(),
        "明确清除配置后不能继续复用旧容量"
    );
    frame["native_status"]["tempo"] = json!("idle");
    frame["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"system","subtype":"turn_duration"}));
    restored
        .ingest_shared(&c.id, "reconnected", &frame)
        .await
        .unwrap();
    assert_eq!(
        restored.conversation(&c.id).await.unwrap().token_usage["last"]["totalTokens"],
        36
    );
}

async fn fixture_with_token_usage(token_usage: Value) -> (tempfile::TempDir, Arc<Claude>, String) {
    let (directory, service, mut c) = fixture();
    c.token_usage = token_usage;
    let id = c.id.clone();
    insert_conversation(&service, &c).await;
    (directory, service, id)
}

#[tokio::test]
async fn sdk_compaction_usage_accepts_native_boundaries_without_waiting_for_history() {
    let (_directory, service, id) = fixture_with_token_usage(json!({
        "modelContextWindow": 200_000,
        "last": {"totalTokens": 18_420},
        "usedPercentage": 9
    }))
    .await;
    for (uuid, metadata, expected) in [
        ("one", json!({"post_tokens":4_000}), json!(4_000)),
        ("two", json!({"pre_tokens":4_000}), Value::Null),
        ("three", json!({"post_tokens":0}), json!(0)),
    ] {
        service.ingest(&id, "new-process", json!({"type":"system","subtype":"compact_boundary","uuid":uuid,"compact_metadata":metadata})).await.unwrap();
        let usage = service.conversation(&id).await.unwrap().token_usage;
        assert_eq!(usage["last"]["totalTokens"], expected);
        assert_eq!(usage["modelContextWindow"], 200_000);
        assert!(usage["usedPercentage"].is_null());
    }

    // 回归：非共享路径无 inProgress 轮次时收到 compact_boundary 仍须更新用量并广播，不得静默丢弃。
    service
        .ingest(
            &id,
            "new-process",
            json!({"type":"system","subtype":"compact_boundary","uuid":"idle-boundary","compact_metadata":{"post_tokens":2_500}}),
        )
        .await
        .unwrap();
    let idle_usage = service.conversation(&id).await.unwrap().token_usage;
    assert_eq!(idle_usage["last"]["totalTokens"], 2_500);
}

#[tokio::test]
async fn sdk_result_reports_only_the_last_models_capacity_without_replacing_request_usage() {
    for matching in [true, false] {
        let (_directory, service, id) = fixture_with_token_usage(json!({
            "model": "native-model",
            "modelContextWindow": null,
            "last": {"totalTokens": 1300}
        }))
        .await;
        let model = if matching {
            "native-model"
        } else {
            "other-model"
        };
        let mut frame = json!({"type":"result","is_error":false,"modelUsage":{}});
        frame["modelUsage"][model] = json!({"contextWindow":1000000,"inputTokens":999999});
        service.ingest(&id, "new-process", frame).await.unwrap();
        let usage = service.conversation(&id).await.unwrap().token_usage;
        assert_eq!(
            usage["last"]["totalTokens"], 1300,
            "SDK 累计量不能覆盖最后请求"
        );
        assert_eq!(
            usage["modelContextWindow"],
            if matching {
                json!(1000000)
            } else {
                Value::Null
            }
        );
    }
}

#[test]
fn context_capacity_prefers_model_reports_then_the_configured_compaction_window() {
    let mut messages = vec![
        json!({"type":"assistant","message":{"id":"request","model":"gpt-6.1-sol",
        "usage":{"input_tokens":181,"cache_read_input_tokens":108032,"cache_creation_input_tokens":0,"output_tokens":545}}}),
    ];
    let mut initialization = json!({"models":[{"value":"gpt-6.1-sol"}],"contextConfiguration":{
        "maxContextTokens":600000,"model":"gpt-6.1-sol",
        "compaction":{"windowTokens":600000,"triggerPercent":90},
        "source":{"kind":"configuration","key":"CLAUDE_CODE_MAX_CONTEXT_TOKENS","scope":"user-settings.env","model":"gpt-6.1-sol"}}});
    let usage = native_token_usage(&messages, &initialization);
    assert_eq!(usage["modelContextWindow"], 600000);
    assert_eq!(usage["modelContextWindowSource"]["kind"], "configuration");
    assert_eq!(
        usage["modelContextWindowSource"]["key"],
        "compaction.windowTokens"
    );
    assert!(usage["usedPercentage"].is_null());
    assert_eq!(usage["compaction"]["windowTokens"], 600000);
    assert_eq!(usage["compaction"]["triggerPercent"], 90);
    assert_eq!(
        usage["last"]["totalTokens"], 108213,
        "真实原生输入与缓存口径保持不变"
    );
    initialization["models"][0]["contextWindow"] = json!(700000);
    let reported = native_token_usage(&messages, &initialization);
    assert_eq!(
        reported["modelContextWindow"], 700000,
        "模型目录报告优先于配置压缩窗口"
    );
    assert_eq!(reported["modelContextWindowSource"]["kind"], "native");
    initialization["modelUsage"] = json!({"gpt-6.1-sol":{"contextWindow":800000}});
    assert_eq!(
        native_token_usage(&messages, &initialization)["modelContextWindow"],
        800000
    );
    initialization["contextConfiguration"]["native"] = json!({"model":"gpt-6.1-sol","context_window_size":1000000,"used_percentage":10.8,
            "current_usage":{"input_tokens":181,"cache_read_input_tokens":108032,"cache_creation_input_tokens":0}});
    let statusline = native_token_usage(&messages, &initialization);
    assert_eq!(statusline["modelContextWindow"], 1000000);
    assert_eq!(statusline["usedPercentage"], 10.8);
    initialization["contextConfiguration"]["native"]["context_window_size"] = json!(0);
    let fallback = native_token_usage(&messages, &initialization);
    assert_eq!(fallback["modelContextWindow"], 800000);
    assert!(
        fallback["usedPercentage"].is_null(),
        "无效原生窗口的百分比不能配到其他容量来源"
    );
    messages[0]["message"]["model"] = json!("other-model");
    assert!(
        native_token_usage(&messages, &initialization)["modelContextWindow"].is_null(),
        "模型切换不得套旧模型的原生能力或配置缓存"
    );
    initialization["contextConfiguration"]["model"] = json!("other-model");
    initialization["contextConfiguration"]["source"]["model"] = json!("other-model");
    initialization["contextConfiguration"]["maxContextTokens"] = json!(400000);
    assert_eq!(
        native_token_usage(&messages, &initialization)["modelContextWindow"],
        600000,
        "模型绑定更新后使用该模型的配置窗口，不改用其他配置字段"
    );
    for invalid in [
        json!(0),
        json!(-1),
        json!(false),
        json!("600000"),
        json!(9007199254740992_u64),
    ] {
        initialization["contextConfiguration"]["compaction"]["windowTokens"] = invalid;
        assert!(native_token_usage(&messages, &initialization)["modelContextWindow"].is_null());
    }
    initialization["contextConfiguration"] = json!({"autoCompactWindow":600000,"percentage":95});
    assert!(native_token_usage(&messages, &initialization)["modelContextWindow"].is_null());
}

#[test]
fn native_usage_uses_the_last_request_cache_and_iteration_without_inventing_capacity() {
    let mut messages = vec![
        json!({"type":"assistant","message":{"id":"same-request","model":"native-model",
        "usage":{"input_tokens":100,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200,"output_tokens":50}}}),
    ];
    messages.push(messages[0].clone());
    let usage = native_token_usage(&messages, &json!({}));
    assert_eq!(
        usage["last"]["totalTokens"], 1300,
        "缓存计入，输出及重复分块不相加"
    );
    assert!(usage["modelContextWindow"].is_null());
    let capacity = native_token_usage(
        &messages,
        &json!({"models":[{"value":"alias","resolvedModel":"native-model","contextWindow":4096}]}),
    );
    assert_eq!(capacity["modelContextWindow"], 4096);
    assert!(
        native_token_usage(
            &messages,
            &json!({"models":[{"value":"other","contextWindow":8192}]})
        )["modelContextWindow"]
            .is_null()
    );
    messages[1]["message"]["usage"]["iterations"] = json!([
        {"type":"message","input_tokens":25,"cache_read_input_tokens":300,"cache_creation_input_tokens":5,"output_tokens":10},
        {"type":"compaction","input_tokens":99999}]);
    assert_eq!(
        native_token_usage(&messages, &json!({}))["last"]["totalTokens"],
        330
    );
    messages.push(json!({"type":"user","isCompactSummary":true,"message":{"content":"内部摘要"}}));
    assert_eq!(
        native_token_usage(&messages, &json!({}))["last"]["totalTokens"],
        330
    );
    messages.push(json!({"type":"assistant","message":{"id":"after-compact","model":"native-model",
        "usage":{"input_tokens":11,"cache_read_input_tokens":22,"cache_creation_input_tokens":3,"output_tokens":4}}}));
    assert_eq!(
        native_token_usage(&messages, &json!({}))["last"]["totalTokens"],
        36
    );
}

#[test]
fn shared_web_images_remain_complete_deduplicated_and_hidden_paths_survive_reconnect() {
    let paths: Vec<_> = (0..8)
        .map(|i| format!("/native/remote-attachments/client/{i}.png"))
        .collect();
    let urls: Vec<_> = (0..8)
        .map(|i| format!("data:image/png;base64,{i}AAA"))
        .collect();
    let prompt = format!("八张图片\n@{}", paths.join("\n@"));
    let images: Vec<_> = paths
        .iter()
        .zip(&urls)
        .map(|(path, url)| json!({"filename":path,"url":url}))
        .collect();
    let frame = json!({"clients":{"native-user":"client"},"native_status":{"tempo":"idle"},"messages":[
        {"type":"user","uuid":"native-user","message":{"content":prompt},"web_images":images,"remote_upload_paths":paths},
        {"type":"attachment","filename":paths[7],"remote_upload":true,"message":{"content":[{"type":"image","url":urls[7]}]}}
    ]});
    let turns = project_shared_history(&frame, "first");
    let parts = turns[0]["items"][0]["content"].as_array().unwrap();
    assert_eq!(
        parts.iter().filter(|part| part["type"] == "image").count(),
        8
    );
    assert_eq!(parts[0]["text"], "八张图片");
    let mut missing = frame.clone();
    missing["messages"][0]["web_images"] = json!([]);
    let mut restored = project_shared_history(&missing, "reconnected");
    restore_shared_images(&turns, &mut restored);
    assert_eq!(
        restored[0]["items"][0]["content"],
        turns[0]["items"][0]["content"]
    );
    assert!(!shared_history_has_new_content(&turns, &restored));
    let mut legacy = frame.clone();
    legacy["messages"][0]
        .as_object_mut()
        .unwrap()
        .remove("web_images");
    legacy["messages"][0]
        .as_object_mut()
        .unwrap()
        .remove("remote_upload_paths");
    let previous = project_shared_history(&legacy, "old");
    assert!(
        !shared_history_has_new_content(&previous, &turns),
        "补回已受理原图及隐藏路径不是新消息"
    );
    let mut extended = turns.clone();
    extended[0]["items"][0]["content"][0]["text"] = json!("八张图片，新增正文");
    assert!(shared_history_has_new_content(&turns, &extended));
}

#[test]
fn shared_settings_history_anchors_effective_change_and_hides_only_native_controls() {
    let response = |id: &str, effort: &str| {
        json!({"type":"assistant","uuid":id,"requestedModel":"claude-opus-5-5","effort":effort,
            "message":{"id":id,"model":"claude-opus-5-5","content":[{"type":"text","text":"回复"}]}})
    };
    let literal = "<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>xhigh</command-args>";
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"old-user","message":{"content":"之前的问题"}},
        response("old-response", "max"),
        {"type":"user","uuid":"changed-user","timestampMs":100,"message":{"content":"这条消息开始使用新等级"}},
        response("changed-response", "xhigh"), response("same-turn-response", "xhigh"),
        {"type":"user","uuid":"model-command","nativeSettingCommand":{"name":"model","value":"claude-opus-5-5"},
            "message":{"content":"<command-name>/model</command-name>"}},
        {"type":"user","uuid":"model-output","nativeSettingOutput":{"name":"model","value":"claude-opus-5-5","commandId":"model-command"},
            "message":{"content":"<local-command-stdout>Set model</local-command-stdout>"}},
        {"type":"user","uuid":"effort-command","nativeSettingCommand":{"name":"effort","value":"xhigh"},
            "message":{"content":literal}},
        {"type":"user","uuid":"effort-output","nativeSettingOutput":{"name":"effort","value":"xhigh","commandId":"effort-command"},
            "message":{"content":"<local-command-stdout>Set effort level</local-command-stdout>"}},
        {"type":"user","uuid":"next-user","message":{"content":"恢复后继续"}},
        response("next-response", "xhigh"),
        {"type":"user","uuid":"literal-user","message":{"content":literal}}
    ]});
    let turns = project_shared_history(&frame, "first");
    assert_eq!(turns.len(), 4, "命令与成对回显不能形成聊天轮次");
    let event = &turns[1]["items"][0];
    assert_eq!(event["type"], "modelChanged");
    assert_eq!(event["fromEffort"], "max");
    assert_eq!(event["toEffort"], "xhigh");
    assert_eq!(event["beforeItemId"], "changed-user");
    assert_eq!(event["remoteInlineEvent"], false);
    assert_eq!(turns[1]["items"][1]["type"], "userMessage");
    assert_eq!(turns[3]["items"][0]["content"][0]["text"], literal);
    assert_eq!(
        turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .filter(|item| item["type"] == "modelChanged")
            .count(),
        1,
        "同一轮多次请求及恢复时同配置重设只保留首次实际变更"
    );
    let restored = project_shared_history(&frame, "reconnected");
    assert_eq!(
        restored[1]["items"][0], *event,
        "重连保留事件身份与原生位置"
    );
    let mut old_frame = frame.clone();
    for row in old_frame["messages"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("nativeSettingCommand");
        row.as_object_mut().unwrap().remove("nativeSettingOutput");
    }
    let mut legacy = project_shared_history(&old_frame, "old");
    for turn in &mut legacy {
        turn["items"]
            .as_array_mut()
            .unwrap()
            .retain(|item| item["type"] != "modelChanged");
    }
    assert!(
        !shared_history_has_new_content(&legacy, &turns),
        "清理旧命令和补回变更提示不重置未读"
    );
}

#[tokio::test]
async fn project_trust_confirmation_requires_authorization_before_any_side_effects() {
    let directory = tempfile::tempdir().unwrap();
    let service = Claude::open_for_test(directory.path()).unwrap();
    let failure = service
        .project_trust(
            WslConfig::default(),
            "unused",
            Some("/confirmed-project"),
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(
        failure.downcast_ref::<ApiError>().unwrap().status_code(),
        403
    );
    assert!(!directory.path().join("claude-project-trust.py").exists());
    assert!(service.saved.lock().await.conversations.is_empty());
}

#[tokio::test]
async fn project_trust_invalid_create_confirmation_does_not_spawn_or_register_a_session() {
    let directory = tempfile::tempdir().unwrap();
    let service = Claude::open_for_test(directory.path()).unwrap();
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    for trust in [
        json!({"trustProject":"yes"}),
        json!({"trustProject":true}),
        json!({"trustProject":true,"expectedProjectPath":""}),
        json!({"trustProject":true,"expectedProjectPath":"x".repeat(4097)}),
    ] {
        let mut payload = trust;
        payload["prompt"] = json!("不应派发的首条消息");
        let failure = service
            .create_in(WslConfig::default(), &payload, "unused", &auth)
            .await
            .unwrap_err();
        assert_eq!(
            failure.downcast_ref::<ApiError>().unwrap().status_code(),
            400
        );
    }
    assert!(!directory.path().join("claude-project-trust.py").exists());
    assert!(service.processes.lock().await.is_empty());
    assert!(service.saved.lock().await.conversations.is_empty());
}

#[tokio::test]
async fn untrusted_create_returns_structured_409_challenge_without_spawning_or_saving() {
    let directory = tempfile::tempdir().unwrap();
    let project_dir = directory.path().join("untrusted-repo");
    std::fs::create_dir_all(&project_dir).unwrap();
    let service = Claude::open_for_test(directory.path()).unwrap();
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    // 注入假快通道读取器应答 project_trust 为未信任，验证 WSL 单点信任准入网关与结构化 409 载荷。
    let cfg = WslConfig {
        distribution: "Ubuntu".into(),
        user: "dev".into(),
        executable: "/usr/bin/claude".into(),
    };
    service.wsl_paths.lock().await.insert(
        (
            cfg.instance_id(),
            elves_core::normalize_path_key(&project_dir.to_string_lossy()),
        ),
        "/work/untrusted-repo".into(),
    );
    let (fake_reader, channel, output) = mock_duplex_process("fast-trust-fixture", json!({}), 0);
    spawn_duplex_request_handler(channel, output, None, |request| {
        assert_eq!(request["subtype"], "project_trust");
        assert_eq!(request["cwd"], "/work/untrusted-repo");
        assert_eq!(request["confirm"], false);
        Ok(json!({
            "ok": true,
            "trusted": false,
            "projectPath": "/work/untrusted-repo",
            "trustPath": "/work/untrusted-repo",
        }))
    });
    {
        let disc_slot = service.discovery_state(&cfg).await.unwrap();
        let mut disc = disc_slot.lock().await;
        disc.config = Some(cfg.clone());
        disc.process = Some(fake_reader);
    }

    let err = service
        .create_in(
            cfg.clone(),
            &json!({"prompt": "测试未信任拦截"}),
            &project_dir.to_string_lossy(),
            &auth,
        )
        .await
        .unwrap_err();
    let api_err = err
        .downcast_ref::<ApiError>()
        .expect("应返回结构化 ApiError");
    assert_eq!(api_err.status_code(), 409);
    assert_eq!(api_err.error_code(), Some("CLAUDE_PROJECT_UNTRUSTED"));
    let payload = api_err.error_payload(true);
    assert_eq!(payload["notSent"], true);
    assert_eq!(payload["errorCode"], "CLAUDE_PROJECT_UNTRUSTED");
    assert_eq!(payload["instanceId"], cfg.instance_id());
    assert_eq!(payload["trustPath"], "/work/untrusted-repo");
    assert!(service.processes.lock().await.is_empty());
    assert!(service.saved.lock().await.conversations.is_empty());
}

#[test]
fn shared_settings_history_keeps_mid_turn_model_change_at_the_effective_request() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"first-user","message":{"content":"初始问题"}},
        {"type":"assistant","uuid":"first-response","requestedModel":"model-a","effort":"high",
            "message":{"id":"first-response","model":"proxy-alias","content":[{"type":"text","text":"首轮"}]}},
        {"type":"user","uuid":"next-user","message":{"content":"下一轮"}},
        {"type":"assistant","uuid":"second-response","requestedModel":"model-b","effort":"high",
            "message":{"id":"second-response","model":"proxy-alias","content":[{"type":"text","text":"前半轮"}]}},
        {"type":"assistant","uuid":"synthetic","requestedModel":"wrong-model","effort":"low",
            "isApiErrorMessage":true,"message":{"id":"error","model":"<synthetic>","content":[{"type":"text","text":"错误"}]}},
        {"type":"assistant","uuid":"third-response","requestedModel":"model-b","effort":"max",
            "message":{"id":"third-response","model":"proxy-alias","content":[{"type":"text","text":"后半轮"}]}}
    ]});
    let turns = project_shared_history(&frame, "first");
    let items = turns[1]["items"].as_array().unwrap();
    assert_eq!(items[0]["type"], "modelChanged");
    assert_eq!(items[0]["fromModel"], "model-a");
    assert_eq!(
        items[0]["toModel"], "model-b",
        "以实际请求型号为准，不能用代理回复别名"
    );
    let inline = items
        .iter()
        .position(|item| item["type"] == "modelChanged" && item["remoteInlineEvent"] == true)
        .unwrap();
    let before = items
        .iter()
        .position(|item| item["id"] == "second-response-0")
        .unwrap();
    let after = items
        .iter()
        .position(|item| item["id"] == "third-response-0")
        .unwrap();
    assert!(
        before < inline && inline < after,
        "本轮中途生效的等级变化不能提前到问题之前"
    );
    assert_eq!(items[inline]["fromEffort"], "high");
    assert_eq!(
        items[inline]["toEffort"], "max",
        "错误合成回复不能覆盖已确认配置"
    );
}

#[test]
fn shared_settings_history_does_not_invent_a_change_from_missing_request_metadata() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"first-user","message":{"content":"旧历史"}},
        {"type":"assistant","message":{"id":"old","content":[{"type":"text","text":"旧回复"}]}},
        {"type":"user","uuid":"next-user","message":{"content":"新请求"}},
        {"type":"assistant","requestedModel":"model-a","effort":"max",
            "message":{"id":"new","content":[{"type":"text","text":"新回复"}]}}
    ]});
    let turns = project_shared_history(&frame, "first");
    assert!(
        turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .all(|item| item["type"] != "modelChanged"),
        "缺失旧配置时只建立基线，不猜造切换"
    );
}

#[test]
fn native_controls_preserve_goal_text_and_compaction_without_command_echo_duplicates() {
    let frame = json!({"native_status":{"tempo":"idle"},"messages":[
        {"type":"attachment","uuid":"goal-state","attachment":{"type":"goal_status","condition":"完成验收","met":false,"sentinel":true}},
        {"type":"user","uuid":"goal-input","timestampMs":1000,
            "nativeControlCommand":{"name":"goal","value":"完成验收"},"message":{"content":"原生控制 XML"}},
        {"type":"user","uuid":"goal-output","nativeControlOutput":{"name":"goal","value":"完成验收"},"message":{"content":"Goal set"}},
        {"type":"assistant","uuid":"reply","message":{"id":"reply","content":[{"type":"text","text":"开始执行"}]}},
        {"type":"system","uuid":"compact-done","subtype":"compact_boundary","timestampMs":2000,
            "compactMetadata":{"trigger":"manual","preTokens":10000,"postTokens":2000,"model":"actual-compression-model"}},
        {"type":"user","uuid":"next","message":{"content":"下一条"}}
    ]});
    let turns = project_shared_history(&frame, "generation");
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["items"][0]["content"][0]["text"], "完成验收");
    let events: Vec<_> = turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "contextCompaction")
        .collect();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["postTokens"], 2000);
    assert_eq!(events[0]["compactionModel"], "actual-compression-model");
    assert_eq!(turns[1]["items"][0]["content"][0]["text"], "下一条");
}

#[test]
fn native_controls_validate_goal_limits_and_preserve_native_state_across_serialization() {
    for prompt in ["", "CLEAR", "stop"] {
        assert!(native_controls::goal_argument(&json!({"prompt":prompt})).is_err());
    }
    assert!(native_controls::goal_argument(&json!({"prompt":"😀".repeat(2000)})).is_ok());
    assert!(native_controls::goal_argument(&json!({"prompt":"😀".repeat(2001)})).is_err());
    assert!(native_controls::goal_argument(&json!({"prompt":"目标","images":[{}]})).is_err());
    let (_directory, _service, mut c) = fixture();
    c.shared = true;
    c.native_control = json!({"goal":{"objective":"目标","status":"active","createdAt":100},
        "capabilities":{"goal":true,"compact":true},"compaction":{"state":"unknown","itemId":"operation"},
        "commands":[{"id":"operation","name":"compact","state":"unknown"}]});
    let reopened: Conversation = serde_json::from_value(serde_json::to_value(&c).unwrap()).unwrap();
    assert_eq!(reopened.view()["goal"], c.view()["goal"]);
    assert_eq!(reopened.view()["compaction"]["state"], "unknown");
    assert_eq!(reopened.view()["capabilities"]["goalComposer"], true);
    assert_eq!(reopened.view()["capabilities"]["goalPause"], false);
}

#[test]
fn native_controls_compaction_lifecycle_reuses_one_row_at_the_original_position() {
    let mut frame = json!({"messages":[
        {"type":"user","uuid":"question","message":{"content":"问题"}},
        {"type":"assistant","uuid":"before-row","message":{"id":"before","content":[{"type":"text","text":"先前回复"}]}},
        {"type":"system","uuid":"turn-end","subtype":"turn_duration"},
        {"type":"assistant","uuid":"after-row","message":{"id":"after","content":[{"type":"text","text":"继续回复"}]}}
    ],"native_control":{"compactionEvents":[
        {"id":"operation","status":"inProgress","afterUuid":"turn-end","startedAtMs":1000}
    ]}});
    let running = project_shared_history(&frame, "generation");
    let items = running[0]["items"].as_array().unwrap();
    assert_eq!(items[2]["id"], "operation");
    assert_eq!(items[2]["status"], "inProgress");
    assert_eq!(items[2]["remoteCompactionLifecycle"], true);
    let anchor = items[2]["compactionAnchor"].clone();
    assert_eq!(anchor["afterItemId"], items[1]["id"]);
    assert_eq!(anchor["afterTurn"], true);
    assert_eq!(items[3]["text"], "继续回复");
    frame["native_control"]["compactionEvents"][0]["status"] = json!("interrupted");
    let stopped = project_shared_history(&frame, "reconnect");
    assert_eq!(stopped[0]["items"][2]["status"], "interrupted");
    assert!(!shared_history_has_new_content(&running, &stopped));
    frame["native_control"]["compactionEvents"][0] = json!({
        "id":"operation","status":"completed","nativeId":"boundary","afterUuid":"turn-end","startedAtMs":1000});
    frame["messages"].as_array_mut().unwrap().insert(
        3,
        json!({
        "type":"system","uuid":"boundary","subtype":"compact_boundary","timestampMs":2000,
        "compactMetadata":{"trigger":"auto","preTokens":2000,"postTokens":500,"durationMs":1000}}),
    );
    let completed = project_shared_history(&frame, "completed");
    let items = completed[0]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .filter(|item| item["type"] == "contextCompaction")
            .count(),
        1
    );
    assert_eq!(items[2]["id"], "operation");
    assert_eq!(items[2]["source"], "automatic");
    assert_eq!(items[2]["durationMs"], 1000);
    assert_eq!(items[2]["compactionAnchor"], anchor);
    assert_eq!(items[3]["text"], "继续回复");
}

#[test]
fn manual_compaction_boundary_before_summary_stays_after_the_completed_reply() {
    // Claude 2.1.325 实际日志把 compact_boundary 写在 compact summary 前；
    // 压缩是在上一轮已返回后手动触发时，状态行必须仍落在该回复之后。
    let messages = vec![
        json!({"type":"user","uuid":"question","timestamp":"2026-11-14T05:40:00Z",
            "message":{"content":"问题"}}),
        json!({"type":"assistant","uuid":"reply","timestamp":"2026-11-14T05:40:10Z",
            "message":{"id":"reply","content":[{"type":"text","text":"已完成回复"}]}}),
        json!({"type":"system","uuid":"turn-end","subtype":"turn_duration",
            "timestamp":"2026-11-14T05:40:11Z"}),
        json!({"type":"system","uuid":"boundary","subtype":"compact_boundary",
            "timestamp":"2026-11-14T05:46:27Z",
            "compactMetadata":{"trigger":"manual","preTokens":1000,"postTokens":100}}),
        json!({"type":"user","uuid":"summary","parentUuid":"boundary","isCompactSummary":true,
            "isVisibleInTranscriptOnly":true,
            "message":{"content":"This session is being continued from a previous conversation."}}),
        json!({"type":"user","uuid":"compact-command","parentUuid":"summary","nativeControlCommand":{"name":"compact","value":""},
            "message":{"content":"<command-name>/compact</command-name><command-message>compact</command-message><command-args></command-args>"}}),
        json!({"type":"user","uuid":"compact-output","parentUuid":"compact-command",
            "nativeControlOutput":{"name":"compact","value":""},
            "message":{"content":"<local-command-stdout>Compacted</local-command-stdout>"}}),
    ];
    let frame = json!({
        "messages": messages,
        "native_control": {
            "compactionEvents": [{
                "id": "operation",
                "status": "completed",
                "nativeId": "boundary",
                "source": "manual",
                "afterUuid": "turn-end",
                "completedAtMs": 2000
            }]
        }
    });
    let turns = project_shared_history(&frame, "manual-after-reply");
    assert_eq!(turns.len(), 1);
    let items = turns[0]["items"].as_array().unwrap();
    let reply = items
        .iter()
        .position(|item| item["type"] == "agentMessage" && item["text"] == "已完成回复")
        .unwrap_or_else(|| panic!("reply missing: {items:?}"));
    let compact = items
        .iter()
        .position(|item| item["type"] == "contextCompaction")
        .unwrap();
    assert!(
        reply < compact,
        "手动压缩状态行必须在已完成回复之后：{items:?}"
    );
    assert_eq!(
        items[compact]["compactionAnchor"],
        json!({"afterItemId":items[reply]["id"],"afterTurn":true})
    );
    let mut historical = frame.clone();
    historical["native_control"] = json!({});
    let restored = project_shared_history(&historical, "history-without-start");
    let restored = restored[0]["items"].as_array().unwrap();
    assert_eq!(
        restored
            .iter()
            .find(|item| item["type"] == "contextCompaction")
            .unwrap()["compactionAnchor"],
        items[compact]["compactionAnchor"],
        "没有开始记录仍按边界前的原生结束标记定位"
    );
}

#[test]
fn compaction_completed_boundary_keeps_the_start_anchor_across_later_messages_and_turns() {
    let mut frame = json!({"messages":[
        {"type":"user","uuid":"question","message":{"content":"问题"}},
        {"type":"assistant","uuid":"before-row","message":{"id":"before","content":[{"type":"text","text":"前半段"}]}},
        {"type":"assistant","uuid":"after-row","message":{"id":"after","content":[{"type":"text","text":"后半段"}]}}
    ],"native_control":{"compactionEvents":[
        {"id":"operation","source":"manual","status":"inProgress","afterUuid":"before-row","startedAtMs":1000}
    ]}});
    let started = project_shared_history(&frame, "started");
    let anchor = started[0]["items"][2]["compactionAnchor"].clone();
    assert_eq!(anchor["afterTurn"], false);
    frame["native_control"]["compactionEvents"][0]["status"] = json!("completed");
    frame["native_control"]["compactionEvents"][0]["nativeId"] = json!("boundary");
    frame["messages"].as_array_mut().unwrap().extend([
        json!({"type":"user","uuid":"next","message":{"content":"下一轮"}}),
        json!({"type":"system","uuid":"boundary","subtype":"compact_boundary","timestampMs":2000,
            "compactMetadata":{"trigger":"manual","preTokens":1000,"postTokens":100}}),
    ]);
    let finished = project_shared_history(&frame, "reconnected");
    assert_eq!(finished.len(), 2);
    assert_eq!(finished[0]["items"][2]["id"], "operation");
    assert_eq!(finished[0]["items"][2]["status"], "completed");
    assert_eq!(finished[0]["items"][2]["compactionAnchor"], anchor);
    assert_eq!(finished[0]["items"][3]["text"], "后半段");
    assert_eq!(finished[1]["items"].as_array().unwrap().len(), 1);
}

#[test]
fn compaction_history_without_a_start_keeps_manual_and_automatic_boundaries_before_the_reply() {
    for source in ["manual", "auto"] {
        let frame = json!({"messages":[
            {"type":"user","uuid":"question","message":{"content":"问题"}},
            {"type":"system","uuid":"boundary","subtype":"compact_boundary","timestampMs":2000,
                "compactMetadata":{"trigger":source}},
            {"type":"assistant","uuid":"reply","message":{"id":"reply","content":[{"type":"text","text":"压缩后回复"}]}},
            {"type":"system","uuid":"end","subtype":"turn_duration"}
        ]});
        let restored = project_shared_history(&frame, "history-only");
        assert_eq!(restored[0]["items"][1]["type"], "contextCompaction");
        assert_eq!(
            restored[0]["items"][1]["compactionAnchor"],
            json!({"afterItemId":"question","afterTurn":false})
        );
        assert_eq!(restored[0]["items"][2]["text"], "压缩后回复");
    }
}

#[test]
fn compaction_after_api_error_or_native_interruption_resolves_after_turn_true_live_and_historical()
{
    // 1) 无正常回复直接报 API 错误结束的轮次：实时 compactionEvents 与无开始记录冷读 compact_boundary 均须标为 afterTurn = true
    let api_error_messages = vec![
        json!({"type":"user","uuid":"u-err","timestamp":"2026-12-24T03:00:00Z",
            "message":{"content":"触发 500 报错"}}),
        json!({"type":"assistant","uuid":"api-err-row","isApiErrorMessage":true,
            "timestamp":"2026-12-24T03:00:02Z",
            "message":{"id":"err-msg","content":[{"type":"text","text":"API Error: 500 Internal Server Error"}]}}),
        json!({"type":"system","uuid":"boundary-err","subtype":"compact_boundary",
            "timestamp":"2026-12-24T03:01:00Z",
            "compactMetadata":{"trigger":"manual","preTokens":1200,"postTokens":300}}),
    ];
    let live_err_frame = json!({
        "messages": api_error_messages,
        "native_control": {
            "compactionEvents": [{
                "id": "cmp-after-err",
                "status": "inProgress",
                "source": "manual",
                "afterUuid": "api-err-row",
                "startedAtMs": 1000
            }]
        }
    });
    let live_err_turns = project_shared_history(&live_err_frame, "live-after-api-error");
    assert_eq!(live_err_turns[0]["status"], "failed");
    let live_err_cmp = live_err_turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == "cmp-after-err")
        .unwrap();
    assert_eq!(
        live_err_cmp["compactionAnchor"],
        json!({"afterItemId": "u-err", "afterTurn": true})
    );
    let cold_err_turns = project_shared_history(
        &json!({"messages": api_error_messages, "native_control": {}}),
        "cold-after-api-error",
    );
    let cold_err_cmp = cold_err_turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "contextCompaction")
        .unwrap();
    assert_eq!(
        cold_err_cmp["compactionAnchor"],
        json!({"afterItemId": "u-err", "afterTurn": true})
    );

    // 2) 用户主动停止（native_interruption）结束的轮次：实时与冷读均须锚定到中断结束边界（afterTurn = true）
    let interrupted_messages = vec![
        json!({"type":"user","uuid":"u-int","timestamp":"2026-12-24T03:05:00Z",
            "message":{"content":"执行扫描"}}),
        json!({"type":"user","uuid":"int-row","parentUuid":"u-int","interruptedMessageId":"u-int",
            "timestamp":"2026-12-24T03:05:03Z",
            "message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}),
        json!({"type":"system","uuid":"boundary-int","subtype":"compact_boundary",
            "timestamp":"2026-12-24T03:06:00Z",
            "compactMetadata":{"trigger":"manual","preTokens":900,"postTokens":200}}),
    ];
    let live_int_frame = json!({
        "messages": interrupted_messages,
        "native_control": {
            "compactionEvents": [{
                "id": "cmp-after-int",
                "status": "inProgress",
                "source": "manual",
                "afterUuid": "int-row",
                "startedAtMs": 2000
            }]
        }
    });
    let live_int_turns = project_shared_history(&live_int_frame, "live-after-interruption");
    assert_eq!(live_int_turns[0]["status"], "interrupted");
    let live_int_cmp = live_int_turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == "cmp-after-int")
        .unwrap();
    assert_eq!(
        live_int_cmp["compactionAnchor"],
        json!({"afterItemId": "u-int", "afterTurn": true})
    );
    let cold_int_turns = project_shared_history(
        &json!({"messages": interrupted_messages, "native_control": {}}),
        "cold-after-interruption",
    );
    let cold_int_cmp = cold_int_turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "contextCompaction")
        .unwrap();
    assert_eq!(
        cold_int_cmp["compactionAnchor"],
        json!({"afterItemId": "u-int", "afterTurn": true})
    );
}

#[test]
fn native_controls_compaction_usage_is_replaced_only_by_a_later_real_request() {
    let request = json!({"type":"assistant","message":{"id":"before","model":"fixture",
        "usage":{"input_tokens":10000,"output_tokens":12}}});
    let boundary = json!({"type":"system","subtype":"compact_boundary","uuid":"boundary",
        "compactMetadata":{"postTokens":2200}});
    let mut rows = vec![request.clone(), boundary];
    let compacted = native_token_usage(&rows, &json!({}));
    assert_eq!(compacted["last"]["totalTokens"], 2200);
    assert!(compacted["last"]["inputTokens"].is_null());
    let missing = json!({"type":"system","subtype":"compact_boundary","uuid":"second"});
    rows.push(missing.clone());
    let unknown = native_token_usage(&rows, &json!({}));
    assert!(unknown["last"]["totalTokens"].is_null());
    assert!(unknown["usedPercentage"].is_null());
    let zero = json!({"type":"system","subtype":"compact_boundary","uuid":"third",
        "compactMetadata":{"postTokens":0}});
    rows.push(zero.clone());
    assert_eq!(
        native_token_usage(&rows, &json!({}))["last"]["totalTokens"],
        0
    );
    assert_eq!(
        native_token_usage(&[zero], &json!({}))["last"]["totalTokens"],
        0
    );
    rows.push(
        json!({"type":"assistant","message":{"id":"after","model":"fixture",
        "usage":{"input_tokens":2300,"output_tokens":10}}}),
    );
    assert_eq!(
        native_token_usage(&rows, &json!({}))["last"]["totalTokens"],
        2300
    );
}

#[test]
fn shared_compact_summary_is_not_a_user_but_literal_quotes_and_restored_items_survive() {
    let text = "This session is being continued from a previous conversation.";
    let mut frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"real-user","message":{"content":"真实问题"}},
        {"type":"user","uuid":"compact","isCompactSummary":true,
            "isVisibleInTranscriptOnly":true,"message":{"content":text}},
        {"type":"assistant","message":{"id":"reply","content":[
            {"type":"text","text":"压缩后回复"},
            {"type":"tool_use","id":"tool-after","name":"Read","input":{}}]}},
        {"type":"user","uuid":"tool-result","message":{"content":[
            {"type":"tool_result","tool_use_id":"tool-after","content":"工具结果"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":42},
        {"type":"user","uuid":"quoted-user","message":{"content":text}}
    ]});
    let mut legacy = frame.clone();
    legacy["messages"][1]
        .as_object_mut()
        .unwrap()
        .remove("isCompactSummary");
    legacy["messages"][1]
        .as_object_mut()
        .unwrap()
        .remove("isVisibleInTranscriptOnly");
    let previous = project_shared_history(&legacy, "old");
    let current = project_shared_history(&frame, "reconnected");
    assert_eq!(previous.len(), 3);
    assert_eq!(current.len(), 2, "仅原生内部摘要被过滤");
    assert_eq!(current[0]["_nativeUserId"], "real-user");
    assert_eq!(
        current[0]["_nativeDone"], true,
        "完成标记归真实用户，不再挂在内部摘要轮次"
    );
    assert_eq!(current[0]["items"][1]["text"], "压缩后回复");
    assert_eq!(
        current[0]["items"][2]["contentItems"][0]["text"],
        "工具结果"
    );
    assert_eq!(current[1]["items"][0]["content"][0]["text"], text);
    assert!(
        !shared_history_has_new_content(&previous, &current),
        "摘要移除及同一回复、工具恢复归属不能重新置未读"
    );
    frame["messages"][2]["message"]["content"][0]["text"] = json!("压缩后回复新增正文");
    assert!(shared_history_has_new_content(
        &current,
        &project_shared_history(&frame, "next")
    ));
    let cross = json!({"clients":{},"native_status":{"tempo":"idle"},"messages":[
        {"type":"user","uuid":"real","message":{"content":"真实问题"}},
        {"type":"assistant","message":{"id":"tool-call","content":[{"type":"tool_use","id":"cross-tool","name":"Read","input":{}}]}},
        {"type":"user","uuid":"compact","isCompactSummary":true,"message":{"content":text}},
        {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"cross-tool","content":"原有结果"}]}},
        {"type":"assistant","message":{"id":"after-tool","content":[{"type":"text","text":"已有回复"}]}}
    ]});
    let mut legacy = cross.clone();
    legacy["messages"][2]
        .as_object_mut()
        .unwrap()
        .remove("isCompactSummary");
    let previous = project_shared_history(&legacy, "old");
    let repaired = repaired_history_baseline(&previous, &cross).unwrap();
    let current = project_shared_history(&cross, "new");
    assert_eq!(
        current[0]["items"][1]["contentItems"][0]["text"],
        "原有结果"
    );
    assert!(
        !shared_history_has_new_content(&repaired, &current),
        "工具调用在摘要前、结果在摘要后时也保持已读"
    );
    let mut updated = cross.clone();
    updated["messages"][4]["message"]["content"][0]["text"] = json!("已有回复新增正文");
    assert!(shared_history_has_new_content(
        &repaired,
        &project_shared_history(&updated, "new")
    ));
}

#[test]
fn shared_native_interruption_keeps_original_question_tools_and_real_quotes() {
    let frame = interruption_fixture();
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 2, "中断不能制造第三条用户消息");
    assert_eq!(turns[0]["id"], "real-user");
    assert_eq!(turns[0]["status"], "interrupted");
    assert_eq!(turns[0]["nativeInterruption"]["id"], "control");
    assert_eq!(turns[0]["nativeInterruption"]["responseId"], "response-one");
    let items = turns[0]["items"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .filter(|item| item["type"] == "userMessage")
            .count(),
        1
    );
    assert!(
        items
            .iter()
            .any(|item| item["type"] == "reasoning" && item["summary"][0] == "保留思考")
    );
    let tool = items.iter().find(|item| item["id"] == "tool-one").unwrap();
    assert_eq!(tool["status"], "completed");
    assert_eq!(tool["contentItems"][0]["text"], "原生工具记录");
    assert_eq!(
        turns[1]["items"][0]["content"][0]["text"],
        "请解释 [Request interrupted by user]"
    );
    assert_eq!(
        turns[1]["items"][1]["text"], "No response requested.",
        "真实模型正文保留"
    );
    assert!(!items.iter().any(|item| item["id"] == "synthetic-0"));
    assert_eq!(turns, project_shared_history(&frame, "connection"));
}

#[test]
fn shared_starting_turn_never_invents_a_stop_from_idle_metadata() {
    let mut frame = json!({"clients":{"native-new":"web-new"},
    "native_status":{"tempo":"idle"},"messages":[
        {"type":"user","uuid":"native-new","message":{"content":"new input"}}
    ]});
    let pending = project_shared_history(&frame, "connection");
    assert_eq!(pending[0]["status"], "pending");
    assert_ne!(pending[0]["_nativeDone"], true);
    frame["native_status"]["tempo"] = json!("active");
    assert_eq!(
        project_shared_history(&frame, "connection")[0]["status"],
        "inProgress"
    );
    frame["native_status"]["tempo"] = json!("idle");
    assert_eq!(
        project_shared_history(&frame, "connection")[0]["status"],
        "pending"
    );
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"system","subtype":"turn_duration","timestampMs":123}));
    let completed = project_shared_history(&frame, "connection");
    assert_eq!(completed[0]["status"], "completed");
    assert_eq!(completed[0]["_nativeDone"], true);
}

#[test]
fn shared_terminal_evidence_ends_only_the_matching_accepted_input_without_reply() {
    let mut frame = json!({"clients":{"native-new":"web-new"},
    "native_status":{"tempo":"idle","state":"done","endedAtMs":900},"messages":[
        {"type":"user","uuid":"native-new","timestampMs":1000,"message":{"content":"new input"}}
    ]});
    assert_eq!(
        project_shared_history(&frame, "connection")[0]["status"],
        "pending"
    );
    frame["native_status"]["endedAtMs"] = json!(1100);
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns[0]["status"], "completed");
    assert_eq!(turns[0]["_nativeDone"], true);
    assert_eq!(turns[0]["_nativeEndedWithoutReply"], true);
    assert_eq!(turns[0]["turnCompletedAtMs"], 1100);
    assert_eq!(turns[0]["items"][0]["content"][0]["text"], "new input");
    frame["native_status"]["tempo"] = json!("active");
    let running = project_shared_history(&frame, "connection");
    assert_eq!(running[0]["status"], "inProgress");
    assert!(running[0]["_nativeEndedWithoutReply"].is_null());
}

#[tokio::test]
async fn shared_snapshot_repairs_false_stop_and_preserves_confirmed_empty_end() {
    let (_directory, service, mut c) = fixture();
    c.shared = true;
    let mut frame = json!({"native_id":c.native_id,"job_id":&c.native_id[..8],
    "native_status":{"tempo":"idle"},"clients":{"native-old":"web-old"},
    "pending":[],"requests":{},"messages":[
        {"type":"user","uuid":"native-old","timestampMs":1000,"message":{"content":"first"}},
        {"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"done"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":2000}
    ]});
    c.turns = project_shared_history(&frame, "connection").into();
    c.turns[0]["_stopRequested"] = json!(true);
    c.turns[0]["status"] = json!("interrupted");
    service
        .change(|saved| {
            saved.conversations.insert(c.id.clone(), c.clone());
            Ok(())
        })
        .await
        .unwrap();
    service
        .apply_shared_snapshot(&c.id, "connection", &frame, json!({}), false)
        .await
        .unwrap();
    let repaired = service.conversation(&c.id).await.unwrap();
    assert_eq!(repaired.turns[0]["status"], "completed");
    assert_ne!(repaired.turns[0]["_stopRequested"], true);
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"user","uuid":"native-next","timestampMs":3000,"message":{"content":"second"}}));
    frame["clients"]["native-next"] = json!("web-next");
    frame["native_status"] = json!({"tempo":"idle","state":"done","endedAtMs":3100});
    service
        .apply_shared_snapshot(&c.id, "connection", &frame, json!({}), false)
        .await
        .unwrap();
    assert_eq!(
        service.conversation(&c.id).await.unwrap().turns[1]["_nativeEndedWithoutReply"],
        true
    );
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type":"user","uuid":"native-latest","timestampMs":4000,"message":{"content":"third"}}));
    frame["native_status"] = json!({"tempo":"active"});
    service
        .apply_shared_snapshot(&c.id, "connection", &frame, json!({}), false)
        .await
        .unwrap();
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.turns[1]["_nativeEndedWithoutReply"], true);
    assert_eq!(current.turns[1]["turnCompletedAtMs"], 3100);
    assert_eq!(current.turns[2]["status"], "inProgress");
}

#[test]
fn shared_idle_state_does_not_reuse_old_running_history() {
    let (_directory, _service, mut c) = fixture();
    c.shared = true;
    for tempo in ["idle", "unknown"] {
        c.native_status = json!({"tempo":tempo});
        assert!(!c.running_for_send());
        assert!(!c.active());
    }
    c.native_status = json!({"tempo":"blocked","needs":"permission"});
    assert!(c.active(), "真实审批等待仍保留执行展示");
}

#[test]
fn shared_error_is_not_overwritten_by_stale_activity_metadata() {
    for tempo in ["active", "idle", "blocked"] {
        let frame = json!({"clients":{},"native_status":{"tempo":tempo},"messages":[
            {"type":"user","uuid":"native-error","message":{"content":"input"}},
            {"type":"assistant","isApiErrorMessage":true,"message":{
                "id":"failure","content":[{"type":"text","text":"request failed"}]}}
        ]});
        assert_eq!(
            project_shared_history(&frame, "connection")[0]["status"],
            "failed",
            "{tempo}"
        );
    }
}

fn interruption_fixture() -> Value {
    json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"real-user","timestampMs":10,"message":{"content":"原来的问题"}},
        {"type":"assistant","uuid":"assistant-one","message":{"id":"response-one","model":"real-model",
            "content":[{"type":"thinking","thinking":"保留思考"},
                {"type":"tool_use","id":"tool-one","name":"Read","input":{"file_path":"README.md"}},
                {"type":"text","text":"尚未完成的正文"}]}},
        {"type":"user","uuid":"control","parentUuid":"assistant-one","interruptedMessageId":"response-one",
            "timestampMs":20,"message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}},
        {"type":"user","uuid":"result","message":{"content":[
            {"type":"tool_result","tool_use_id":"tool-one","content":"原生工具记录"}]}},
        {"type":"assistant","uuid":"placeholder","isApiErrorMessage":false,
            "message":{"id":"synthetic","model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}},
        {"type":"user","uuid":"quoted-user","timestampMs":30,"message":{"content":"请解释 [Request interrupted by user]"}},
        {"type":"assistant","message":{"id":"real-response","model":"real-model",
            "content":[{"type":"text","text":"No response requested."}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":40}
    ]})
}

#[test]
fn shared_native_interruption_preserves_unmarked_literal_and_synthetic_errors() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"literal","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}},
        {"type":"assistant","isApiErrorMessage":true,"message":{"id":"error","model":"<synthetic>",
            "content":[{"type":"text","text":"No response requested."}]}},
        {"type":"system","subtype":"turn_duration"}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 1);
    assert_eq!(
        turns[0]["items"][0]["content"][0]["text"],
        "[Request interrupted by user]"
    );
    assert_eq!(turns[0]["status"], "failed");
    assert_eq!(turns[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(turns[0]["error"]["source"], "claude");
    assert_eq!(turns[0]["error"]["message"], "No response requested.");
    assert!(turns[0]["nativeInterruption"].is_null());
}

#[test]
fn sdk_interrupt_marker_ends_the_turn_instead_of_starting_a_new_one() {
    // SDK 传输用 interrupt 中止回复后，CLI 写入的标记行经读取器核对原生元数据后带 nativeSdkInterruption。
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"prompt","timestampMs":10,"message":{"content":"SLOW"}},
        {"type":"assistant","uuid":"partial","message":{"id":"response-one","model":"real-model",
            "content":[{"type":"text","text":"slow-0"}]}},
        {"type":"user","uuid":"marker","parentUuid":"partial","timestampMs":20,
            "nativeSdkInterruption":{"responseId":"response-one","source":"sdk-interrupt"},
            "message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":30}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 1, "中断标记不能变成新的一轮");
    assert_eq!(turns[0]["status"], "interrupted");
    assert_eq!(turns[0]["nativeInterruption"]["source"], "claude");
    // 没有读取器证据的同样文字仍是普通用户消息。
    let literal = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"prompt","message":{"content":"SLOW"}},
        {"type":"user","uuid":"typed","message":{"content":[{"type":"text","text":"[Request interrupted by user]"}]}}
    ]});
    assert_eq!(project_shared_history(&literal, "connection").len(), 2);
}

#[test]
fn shared_native_interruption_targets_response_without_stopping_a_new_question() {
    let frame = json!({"native_status":{"tempo":"active"},"clients":{},"messages":[
        {"type":"user","uuid":"first","message":{"content":"旧问题"}},
        {"type":"assistant","message":{"id":"response-one","content":[{"type":"text","text":"旧回复"}]}},
        {"type":"system","subtype":"turn_duration"},
        {"type":"user","uuid":"current","message":{"content":"新问题"}},
        {"type":"user","uuid":"late-control","interruptedMessageId":"response-one",
            "message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["status"], "interrupted");
    assert_eq!(turns[1]["status"], "inProgress");
    assert!(turns[1]["nativeInterruption"].is_null());
}

#[test]
fn shared_native_interruption_uses_verified_tool_ancestry_and_retires_the_old_bubble() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"question","message":{"content":"原问题"}},
        {"type":"assistant","uuid":"tool-call","message":{"id":"tool-response","content":[
            {"type":"tool_use","id":"denied-tool","name":"Bash","input":{}}]}},
        {"type":"user","uuid":"denial","parentUuid":"tool-call","message":{"content":[
            {"type":"tool_result","tool_use_id":"denied-tool","is_error":true,"content":"原生拒绝结果"}]}},
        {"type":"user","uuid":"tool-control","parentUuid":"denial","timestampMs":20,
            "nativeToolInterruption":{"responseId":"tool-response","toolUseId":"denied-tool","toolResultId":"denial"},
            "message":{"content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":30}
    ]});
    let mut legacy = frame.clone();
    legacy["messages"][3]
        .as_object_mut()
        .unwrap()
        .remove("nativeToolInterruption");
    let previous = project_shared_history(&legacy, "old");
    assert_eq!(previous.len(), 2);
    let current = project_shared_history(&frame, "new");
    assert_eq!(current.len(), 1);
    assert_eq!(current[0]["status"], "interrupted");
    assert_eq!(current[0]["nativeInterruption"]["id"], "tool-control");
    assert_eq!(
        current[0]["nativeInterruption"]["responseId"],
        "tool-response"
    );
    assert_eq!(
        current[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["type"] == "userMessage")
            .count(),
        1
    );
    let baseline = repaired_history_baseline(&previous, &frame).unwrap();
    assert!(!shared_history_has_new_content(&baseline, &current));
}

#[test]
fn shared_native_interruption_repair_keeps_read_state_but_real_new_content_is_unread() {
    let frame = interruption_fixture();
    let mut legacy = frame.clone();
    legacy["messages"][2]
        .as_object_mut()
        .unwrap()
        .remove("interruptedMessageId");
    legacy["messages"][2]
        .as_object_mut()
        .unwrap()
        .remove("parentUuid");
    let previous = project_shared_history(&legacy, "old");
    assert_eq!(previous.len(), 3);
    let current = project_shared_history(&frame, "new");
    let baseline = repaired_history_baseline(&previous, &frame).unwrap();
    assert!(!shared_history_has_new_content(&baseline, &current));
    let mut updated = frame.clone();
    updated["messages"].as_array_mut().unwrap().extend([
        json!({"type":"user","uuid":"new-user","message":{"content":"真正新问题"}}),
        json!({"type":"assistant","message":{"id":"new-response","content":[{"type":"text","text":"真正新回复"}]}}),
    ]);
    let baseline = repaired_history_baseline(&previous, &updated).unwrap();
    assert!(shared_history_has_new_content(
        &baseline,
        &project_shared_history(&updated, "new")
    ));
}

#[test]
fn shared_native_history_keeps_cli_messages_and_separate_blocks_without_duplicates() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{"user-web":"web-client"},
    "messages":[
        {"type":"user","uuid":"user-web","message":{"content":"网页消息"}},
        {"type":"assistant","apiBlockIndex":0,"message":{"id":"msg-web",
            "content":[{"type":"thinking","thinking":"思考"}]}},
        {"type":"assistant","apiBlockIndex":1,"message":{"id":"msg-web",
            "content":[{"type":"text","text":"网页回复"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":20},
        {"type":"user","uuid":"user-cli","message":{"content":"CLI 消息"}},
        {"type":"assistant","message":{"id":"msg-cli",
            "content":[{"type":"tool_use","id":"tool-one","name":"Write","input":{"file_path":"a.txt"}}]}},
        {"type":"user","uuid":"result","message":{"content":[
            {"type":"tool_result","tool_use_id":"tool-one","content":"完成"}]}},
        {"type":"assistant","message":{"id":"msg-cli-reply",
            "content":[{"type":"text","text":"CLI 回复"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":40}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["id"], "web-client");
    assert_eq!(turns[0]["items"].as_array().unwrap().len(), 3);
    assert_eq!(turns[0]["items"][1]["type"], "reasoning");
    assert_eq!(turns[0]["items"][2]["text"], "网页回复");
    assert_eq!(turns[1]["id"], "user-cli");
    assert_eq!(turns[1]["items"][1]["status"], "completed");
    assert_eq!(turns, project_shared_history(&frame, "connection"));
}

#[test]
fn shared_task_notification_opens_an_auto_turn_instead_of_a_user_message() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"u1","nativeEditable":true,"timestampMs":10,"message":{"content":"跑测试"}},
        {"type":"assistant","uuid":"a1","message":{"id":"m1","content":[
            {"type":"tool_use","id":"b1","name":"Bash","input":{"command":"cargo test","run_in_background":true}},
            {"type":"tool_use","id":"t1","name":"TaskCreate","input":{"subject":"等待测试"}}]}},
        {"type":"user","uuid":"r1","nativeToolResult":{"toolUseId":"b1","backgroundTaskId":"bg1"},
            "message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":"Command running in background with ID: bg1."}]}},
        {"type":"user","uuid":"r2","nativeToolResult":{"toolUseId":"t1","createdTaskId":"1"},
            "message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Task #1 created"}]}},
        {"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"已在后台运行"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":20,"durationMs":10},
        {"type":"user","uuid":"n1","timestampMs":30,"nativeTaskNotification":{"taskId":"bg1","toolUseId":"b1",
            "status":"completed","summary":"Background command \"cargo test\" completed (exit code 0)"},
            "message":{"content":"<task-notification><task-id>bg1</task-id></task-notification>"}},
        {"type":"assistant","uuid":"a3","parentUuid":"n1","message":{"id":"m3","model":"fixture-model","content":[
            {"type":"tool_use","id":"t2","name":"TaskUpdate","input":{"taskId":"1","status":"completed"}},
            {"type":"text","text":"测试全部通过"}]}},
        {"type":"system","subtype":"turn_duration","timestampMs":40,"durationMs":7}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 2);
    let first: Vec<_> = turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].clone())
        .collect();
    assert_eq!(
        first,
        [
            json!("userMessage"),
            json!("commandExecution"),
            json!("agentMessage")
        ]
    );
    assert_eq!(turns[0]["items"][1]["backgroundStatus"], "completed");
    assert_eq!(turns[0]["items"][1]["exitCode"], 0);
    assert_eq!(
        turns[0]["plan"],
        json!([{"step":"等待测试","status":"pending"}])
    );
    // 自动续跑轮次：不是用户气泡、不可编辑，随后的回复与耗时归入新轮次，任务清单从上一轮延续。
    assert_eq!(turns[1]["id"], "n1");
    assert_eq!(turns[1]["_nativeEditable"], false);
    assert_eq!(turns[1]["items"][0]["type"], "backgroundTaskContinuation");
    assert_eq!(turns[1]["items"][1]["text"], "测试全部通过");
    assert_eq!(turns[1]["durationMs"], 7);
    assert_eq!(
        turns[1]["plan"],
        json!([{"step":"等待测试","status":"completed"}])
    );
    assert!(
        !turns
            .iter()
            .flat_map(|turn| turn["items"].as_array().unwrap())
            .any(|item| item["type"] == "userMessage"
                && item["content"].to_string().contains("task-notification"))
    );
    assert_eq!(turns, project_shared_history(&frame, "connection"));
}

#[tokio::test]
async fn background_task_notice_requires_success_and_related_native_output() {
    let (_dir, _service, c) = fixture();
    let receipt = json!({"uuid":"n","type":"user","nativeTaskNotification":{
        "taskId":"bg","toolUseId":"tool","status":"completed","summary":"原生结果"}});
    let reply = json!({"uuid":"answer","parentUuid":"n","type":"assistant","message":{
        "id":"msg","model":"fixture-model","content":[{"type":"text","text":"原生回复"}]}});
    let project = |notice: Value, after: Vec<Value>| {
        let mut rows = vec![
            json!({"uuid":"u","type":"user","message":{"content":"test"}}),
            json!({"uuid":"a","type":"assistant","message":{"content":[
                {"type":"tool_use","id":"tool","name":"Bash","input":{"command":"test"}}]}}),
            notice,
        ];
        rows.extend(after);
        project_shared_history(&json!({"messages":rows}), "test")
            .iter()
            .map(|t| c.displayed_turn(t))
            .collect::<Vec<_>>()
    };
    assert_eq!(project(receipt.clone(), vec![])[1]["items"], json!([]));
    for status in ["completed", "failed", "stopped", "killed", "cancelled"] {
        let mut notice = receipt.clone();
        notice["nativeTaskNotification"]["status"] = json!(status);
        let result = project(notice, vec![reply.clone()]);
        let items = result[1]["items"].as_array().unwrap();
        assert_eq!(items.last().unwrap()["text"], "原生回复");
        assert_eq!(
            items
                .iter()
                .filter(|i| i["type"] == "backgroundTaskContinuation")
                .count(),
            usize::from(status == "completed")
        );
        assert_eq!(result[0]["items"][1]["backgroundStatus"], status);
        assert_eq!(result[0]["items"][1]["backgroundSummary"], "原生结果");
    }
    let mut unrelated = reply.clone();
    unrelated["parentUuid"] = json!("u");
    assert_eq!(
        project(receipt.clone(), vec![unrelated])[1]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut synthetic = reply.clone();
    synthetic["isApiErrorMessage"] = json!(true);
    synthetic["message"]["model"] = json!("<synthetic>");
    synthetic["message"]["content"][0]["text"] = json!("  API Error\r\n原因  ");
    let error_turn = &project(receipt.clone(), vec![synthetic])[1];
    assert_eq!(error_turn["status"], "failed");
    assert!(
        error_turn["items"].as_array().unwrap().is_empty(),
        "API 错误行不再投影为普通 agentMessage"
    );
    assert_eq!(error_turn["error"]["source"], "claude");
    assert_eq!(error_turn["error"]["message"], "  API Error\r\n原因  ");
    let mut silent = receipt;
    silent["nativeTaskNotification"]["statusOnly"] = json!(true);
    assert_eq!(
        project(silent, vec![reply])[1]["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn api_error_projects_to_turn_error_and_api_retry_updates_in_place() {
    // 1) 运行中的轮次收到 system/api_retry 应投影为原位 native-retry-{turnId} 重连条
    let retrying_frame = json!({
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "active"},
        "messages": [
            {"type": "user", "uuid": "u1", "message": {"content": "hello"}},
            {"type": "system", "subtype": "api_retry", "attempt": 2, "max_retries": 5, "error_status": 529, "error": "overloaded_error", "retry_delay_ms": 2000}
        ]
    });
    let turns = project_shared_history(&retrying_frame, "conn");
    assert_eq!(turns[0]["status"], "inProgress");
    let retry_item = turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "native-retry-c1")
        .unwrap();
    assert_eq!(retry_item["type"], "error");
    assert_eq!(retry_item["message"], "Reconnecting 2/5");
    assert_eq!(retry_item["statusCode"], 529);
    assert_eq!(
        retry_item["additionalDetails"],
        "HTTP 529 · overloaded_error · 2.0s 后重试"
    );

    // 1b) 无 HTTP 状态码且 error 为 SDK 兜底枚举 "unknown" 时过滤占位词，仅展示干净重试倒计时
    let unknown_retry_frame = json!({
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "active"},
        "messages": [
            {"type": "user", "uuid": "u1", "message": {"content": "1"}},
            {"type": "system", "subtype": "api_retry", "attempt": 3, "max_retries": 10, "error_status": null, "error": "unknown", "retry_delay_ms": 2100}
        ]
    });
    let unknown_turns = project_shared_history(&unknown_retry_frame, "conn");
    let unknown_item = unknown_turns[0]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "native-retry-c1")
        .unwrap();
    assert_eq!(unknown_item["message"], "Reconnecting 3/10");
    assert_eq!(unknown_item["additionalDetails"], "2.1s 后重试");
    assert!(unknown_item.get("statusCode").is_none());

    // 2) 收到 isApiErrorMessage 后写入 turn.error、置 failed，不投影为正常 agentMessage 且清除重连条
    let failed_frame = json!({
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "idle"},
        "messages": [
            {"type": "user", "uuid": "u1", "message": {"content": "hello"}},
            {"type": "system", "subtype": "api_retry", "attempt": 2, "max_retries": 5, "error_status": 529},
            {"type": "assistant", "isApiErrorMessage": true, "error": "overloaded_error", "timestampMs": 999,
             "message": {"id": "err1", "model": "<synthetic>", "content": [{"type": "text", "text": "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}"}]}}
        ]
    });
    let failed_turns = project_shared_history(&failed_frame, "conn");
    assert_eq!(failed_turns[0]["status"], "failed");
    assert_eq!(failed_turns[0]["_nativeDone"], true);
    assert_eq!(failed_turns[0]["error"]["source"], "claude");
    assert_eq!(failed_turns[0]["error"]["statusCode"], 529);
    assert_eq!(failed_turns[0]["error"]["errorCode"], "overloaded_error");
    assert!(
        failed_turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["type"] == "userMessage"),
        "错误行不得冒充正常 agentMessage 或残留重连条"
    );

    // 3) sdk_turn_error 缺少 userUuids 时，绝不能把已正常完成的旧轮次误写成 failed
    let completed_with_orphan_err = json!({
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "idle"},
        "sdk_turn_error": {"message": "API Error: 500 boom", "userUuids": [], "atMs": 2000},
        "messages": [
            {"type": "user", "uuid": "u1", "timestampMs": 1000, "message": {"content": "hello"}},
            {"type": "assistant", "timestampMs": 1200, "message": {"id": "a1", "content": [{"type": "text", "text": "正常回答"}]}},
            {"type": "system", "subtype": "turn_duration", "timestampMs": 1300, "durationMs": 300}
        ]
    });
    let safe_turns = project_shared_history(&completed_with_orphan_err, "conn");
    assert_eq!(safe_turns[0]["status"], "completed");
    assert!(
        safe_turns[0]["error"].is_null(),
        "缺少归属的 sdk_turn_error 不得污染已完成旧轮次"
    );

    // 4) 流式已恢复（sdk_api_retry_cleared）时，不得把 JSONL 里的旧 api_retry 重新投影回前台
    let recovered_frame = json!({
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "active"},
        "sdk_api_retry_cleared": true,
        "messages": [
            {"type": "user", "uuid": "u1", "message": {"content": "hello"}},
            {"type": "system", "subtype": "api_retry", "attempt": 2, "max_retries": 5, "error_status": 529}
        ]
    });
    let recovered_turns = project_shared_history(&recovered_frame, "conn");
    assert!(
        recovered_turns[0]["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["id"] != "native-retry-c1"),
        "流式恢复后不应再闪现旧重连条"
    );

    // 5) 升级后旧版 agentMessage 错误重投影为 turn.error 不应触发未读复活
    let legacy_turns = vec![json!({
        "id": "c1",
        "_nativeUserId": "u1",
        "status": "completed",
        "items": [
            {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "hello"}]},
            {"id": "err1", "type": "agentMessage", "text": "API Error: 529 Overloaded"}
        ]
    })];
    let upgraded_turns = vec![json!({
        "id": "c1",
        "_nativeUserId": "u1",
        "status": "failed",
        "error": {"source": "claude", "message": "API Error: 529 Overloaded", "statusCode": 529},
        "items": [
            {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "hello"}]}
        ]
    })];
    assert!(
        !shared_history_has_new_content(&legacy_turns, &upgraded_turns),
        "旧版 API 错误历史升级重投影为 turn.error 不应复活未读蓝点"
    );
}

#[test]
fn shared_withdrawn_prompt_is_closed_instead_of_waiting_to_start() {
    // 2.1.323 实测：出字前停止后原生状态为 idle（不是 done/ended），未确认撤回时网页会一直等待开始。
    let frame = json!({"native_status":{"tempo":"idle","state":"idle","withdrawnPrompt":"u1"},
        "clients":{"u1":"web-1"},"messages":[{"type":"user","uuid":"u1","timestampMs":10,
            "nativeEditable":true,"message":{"content":"用三句话介绍一下杭州西湖。"}}]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(
        (
            turns[0]["status"].clone(),
            turns[0]["_nativeWithdrawn"].clone(),
            turns[0]["_nativeEndedWithoutReply"].clone()
        ),
        (json!("completed"), json!(true), json!(true))
    );
    let mut waiting = frame.clone();
    waiting["native_status"]["withdrawnPrompt"] = Value::Null;
    let turns = project_shared_history(&waiting, "connection");
    assert_eq!(turns[0]["status"], "pending");
    assert!(turns[0]["_nativeWithdrawn"].is_null());
}

#[test]
fn shared_local_commands_and_notices_render_as_events_in_the_current_turn() {
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"c1","nativeLocalCommand":{"name":"/resume","args":""},
            "message":{"content":"<command-name>/resume</command-name>"}},
        {"type":"user","uuid":"c2","nativeLocalOutput":{"commandId":"c1","stream":"stdout","text":"已在后台运行"},
            "message":{"content":"<local-command-stdout>已在后台运行</local-command-stdout>"}},
        {"type":"user","uuid":"u1","nativeEditable":true,"message":{"content":"你好"}},
        {"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"你好！"}]}},
        {"type":"system","subtype":"turn_duration","uuid":"d1","durationMs":5},
        {"type":"system","subtype":"away_summary","uuid":"s1",
            "nativeSystemNotice":{"kind":"awaySummary","text":"已问候"}}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 2);
    assert_eq!(
        turns[0]["items"],
        json!([{"id":"c1","type":"claudeLocalCommand","source":"claude","name":"/resume","args":"",
            "output":"已在后台运行","outputStream":"stdout","completedAtMs":null}])
    );
    let types: Vec<_> = turns[1]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].clone())
        .collect();
    assert_eq!(
        types,
        [
            json!("userMessage"),
            json!("agentMessage"),
            json!("claudeNotice")
        ]
    );
    assert_eq!(turns[1]["items"][2]["text"], "已问候");
    assert_eq!(
        (turns[1]["status"].clone(), turns[1]["durationMs"].clone()),
        (json!("completed"), json!(5))
    );
}

#[test]
fn shared_sdk_local_commands_are_events_and_setting_records_stay_hidden() {
    // 用户反馈：SDK 写入的 /model、/compact 记录直接显示成带标签的用户气泡。读取器按 SDK 来源标注后，
    // 投影里只剩 /context 这类有输出的命令事件行（via=sdk），/model、/compact 及其输出不制造任何条目。
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{},"messages":[
        {"type":"user","uuid":"u1","nativeEditable":true,"message":{"content":"你好"}},
        {"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"你好！"}]}},
        {"type":"system","subtype":"turn_duration","uuid":"d1","durationMs":5},
        {"type":"user","uuid":"model","nativeSettingCommand":{"name":"model","value":"haiku"},
            "message":{"content":"<command-name>/model</command-name>"}},
        {"type":"user","uuid":"model-out","nativeSettingOutput":{"name":"model","value":"haiku","commandId":"model"},
            "message":{"content":"<local-command-stdout>Set model to `haiku (claude-haiku-5-5)`</local-command-stdout>"}},
        {"type":"user","uuid":"compact","nativeControlCommand":{"name":"compact","value":""},
            "message":{"content":"<command-name>/compact</command-name>"}},
        {"type":"user","uuid":"compact-out","nativeControlOutput":{"name":"compact","value":""},
            "message":{"content":"<local-command-stdout>Compacted </local-command-stdout>"}},
        {"type":"user","uuid":"ctx","nativeLocalCommand":{"name":"/context","args":"","via":"sdk"},
            "message":{"content":"<command-name>/context</command-name>"}},
        {"type":"system","subtype":"local_command","uuid":"ctx-out",
            "nativeLocalOutput":{"commandId":"ctx","stream":"stdout","text":"## Context Usage"}}
    ]});
    let turns = project_shared_history(&frame, "connection");
    let items: Vec<&Value> = turns
        .iter()
        .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
        .collect();
    let text = serde_json::to_string(&items).unwrap();
    assert!(
        !text.contains("command-name") && !text.contains("local-command-stdout"),
        "命令标签不能出现在任何条目里：{text}"
    );
    let commands: Vec<_> = items
        .iter()
        .filter(|item| item["type"] == "claudeLocalCommand")
        .collect();
    assert_eq!(commands.len(), 1);
    assert_eq!(commands[0]["name"], "/context");
    assert_eq!(commands[0]["via"], "sdk");
    assert_eq!(commands[0]["output"], "## Context Usage");
}

#[test]
fn shared_native_image_attachment_stays_in_its_user_message_on_reconnect() {
    let filename = "/config/remote-attachments/web-client/0.png";
    let frame = json!({"native_status":{"tempo":"idle"},"clients":{"native-user":"web-client"},
    "messages":[
        {"type":"user","uuid":"native-user","message":{"content":format!("图片问题\n@{filename}")}},
        {"type":"attachment","uuid":"image","filename":filename,"remote_upload":true,
            "message":{"content":[{"type":"image","url":"data:image/png;base64,AQID"}]}},
        {"type":"assistant","message":{"id":"reply","content":[{"type":"text","text":"蓝色"}]}},
        {"type":"system","subtype":"turn_duration"}
    ]});
    let turns = project_shared_history(&frame, "connection");
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["id"], "web-client");
    assert_eq!(
        turns[0]["items"][0]["content"],
        json!([
            {"type":"text","text":"图片问题"},
            {"type":"image","url":"data:image/png;base64,AQID"}
        ])
    );
    assert_eq!(turns[0]["items"][1]["text"], "蓝色");
    assert_eq!(turns, project_shared_history(&frame, "connection"));
}

#[test]
fn history_edit_dispatch_unknown_keeps_native_failure_reason() {
    let failure = dispatched_unknown(ApiError::new(503, "原生回退界面未能确认"));
    assert!(failure.outcome_unknown);
    assert_eq!(failure.status_code(), 503);
    assert_eq!(failure.message, "原生回退界面未能确认");
}

#[test]
fn history_edit_metadata_supports_earlier_messages_and_requires_native_idle() {
    let (_directory, _service, mut c) = fixture();
    c.shared = true;
    c.native_history_head = "done".into();
    c.native_status = json!({"tempo":"idle","sessionStatus":"idle"});
    c.turns = project_shared_history(
        &json!({"clients":{},"native_status":{"tempo":"idle"},"messages":[
            {"type":"user","uuid":"first","nativeEditable":true,"message":{"content":"第一条"}},
            {"type":"assistant","message":{"content":[{"type":"text","text":"回复"}]}},
            {"type":"user","uuid":"second","nativeEditable":true,"message":{"content":"第二条"}},
            {"type":"system","subtype":"turn_duration"}
        ]}),
        "generation",
    )
    .into();
    assert_eq!(c.view()["capabilities"]["messageEdit"], true);
    assert_eq!(c.view()["messageEditReady"], true);
    for turn in &c.turns {
        let item = &c.displayed_turn(turn)["items"][0];
        assert_eq!(item["messageMetadata"]["editable"], true);
        assert_eq!(item["messageMetadata"]["turnId"], turn["id"]);
    }
    c.native_status = json!({"tempo":"active","sessionStatus":"busy"});
    assert_eq!(c.view()["messageEditReady"], false);
    c.native_status = json!({"tempo":"unknown"});
    assert_eq!(c.view()["messageEditReady"], false);
    // 队列门控与 Codex / Antigravity 对齐：存在已暂停排队消息时仍可编辑，存在 sending/unknown 未确认消息时禁止。
    c.native_status = json!({"tempo":"idle","sessionStatus":"idle"});
    c.remote_queue = serde_json::from_value(json!({
        "paused": true,
        "messages": [{
            "id": "q-paused",
            "payload": {"prompt": "已暂停排队消息"},
            "createdAt": 1000,
            "deviceId": "dev-1",
            "keyId": "key-1",
            "state": "paused"
        }]
    }))
    .unwrap();
    assert_eq!(c.view()["messageEditReady"], true);
    for state in ["sending", "unknown"] {
        c.remote_queue = serde_json::from_value(json!({
            "messages": [{
                "id": format!("q-{state}"),
                "payload": {"prompt": "未确认消息"},
                "createdAt": 1000,
                "deviceId": "dev-1",
                "keyId": "key-1",
                "state": state
            }]
        }))
        .unwrap();
        assert_eq!(c.view()["messageEditReady"], false);
    }
}

#[tokio::test]
async fn history_edit_retires_old_turns_and_preserves_consumed_metrics_after_restart() {
    let (directory, service, c) = shared_empty_fixture().await;
    let frame = |messages: Value, head: &str| {
        json!({
            "native_id":c.native_id,"job_id":"","history_head":head,
            "native_status":{"tempo":"idle","sessionStatus":"idle"},"clients":{},"pending":[],
            "requests":{},"messages":messages
        })
    };
    let rows = json!([
        {"type":"user","uuid":"first","nativeEditable":true,"message":{"content":"原问题"}},
        {"type":"assistant","uuid":"old-answer","message":{"id":"old-request","model":"test-model",
            "content":[{"type":"text","text":"原回复"}],"usage":{"input_tokens":100,"output_tokens":10}}},
        {"type":"system","subtype":"turn_duration"}
    ]);
    service
        .apply_shared_snapshot(
            &c.id,
            "generation",
            &frame(rows, "old-head"),
            json!({}),
            true,
        )
        .await
        .unwrap();
    let mut replacement = frame(
        json!([
            {"type":"user","uuid":"replacement","nativeEditable":true,"message":{"content":"修改后的问题"}},
            {"type":"assistant","uuid":"new-answer","message":{"id":"new-request","model":"test-model",
                "content":[{"type":"text","text":"新回复"}],"usage":{"input_tokens":200,"output_tokens":20}}},
            {"type":"system","subtype":"turn_duration"}
        ]),
        "new-head",
    );
    replacement["retired_usage"] = json!([
        {"type":"assistant","uuid":"older-answer","message":{"id":"older-request","model":"test-model",
            "usage":{"input_tokens":30,"output_tokens":3}}}
    ]);
    for _ in 0..2 {
        service
            .apply_shared_snapshot(&c.id, "generation", &replacement, json!({}), true)
            .await
            .unwrap();
    }
    let current = service.conversation(&c.id).await.unwrap();
    assert_eq!(current.turns.len(), 1);
    assert_eq!(current.turns[0]["id"], "replacement");
    assert_eq!(current.metrics()["totalTokens"], 363);
    assert_eq!(current.metrics()["turnTokens"], 220);
    assert_eq!(current.metrics()["steps"], 1);
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let restored = restored.conversation(&c.id).await.unwrap();
    assert_eq!(restored.native_id, c.native_id);
    assert_eq!(restored.metrics()["totalTokens"], 363);
    assert_eq!(restored.native_history_head, "new-head");
}

#[tokio::test]
async fn shared_queue_is_sendable_while_running_and_preserves_native_identity_on_restart() {
    let (directory, service, mut c) = fixture();
    c.shared = true;
    c.native_status = json!({"tempo":"active"});
    c.queued_messages = vec![json!({"id":"next","text":"继续工作"})];
    let view = c.view();
    assert_eq!(view["capabilities"]["queue"], true);
    assert_eq!(view["capabilities"]["queueSendNow"], false);
    assert_eq!(view["capabilities"]["remoteQueue"], true);
    assert_eq!(view["queuedMessages"][0]["id"], "next");
    assert!(
        view.get("cliCommand").is_none() && view.get("nativeJobId").is_none(),
        "没有可 attach 的后台任务，网页不再收到终端连接命令"
    );
    assert_eq!(view["nativeId"], c.native_id);
    c.native_status = json!({"tempo":"blocked"});
    c.turns[0]["status"] = json!("completed");
    assert!(!c.active());
    c.turns[0]["status"] = json!("inProgress");
    assert!(c.active());
    insert_conversation(&service, &c).await;
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let restored = restored.conversation(&c.id).await.unwrap();
    assert_eq!(restored.native_id, c.native_id);
    assert_eq!(restored.queued_messages, c.queued_messages);
    assert_eq!(restored.turns[0]["status"], "inProgress");
}

// ---- 会话存档分文件持久化（见 claude_store.rs） ----

fn turns_file(directory: &Path, c: &Conversation) -> PathBuf {
    directory
        .join("claude-session-turns")
        .join(format!("{}.json", c.id))
}

fn shared_pair(c: &Conversation) -> (Conversation, Conversation) {
    let mut a = c.clone();
    a.shared = true;
    a.turns = vec![json!({"id":"turn-a","status":"completed","items":[]})].into();
    let mut b = a.clone();
    b.id = format!("claude-{}", uuid::Uuid::new_v4());
    b.native_id = uuid::Uuid::new_v4().to_string();
    (a, b)
}

async fn shared_single_fixture() -> (tempfile::TempDir, Arc<Claude>, Conversation) {
    let (directory, service, c) = fixture();
    let (a, _) = shared_pair(&c);
    insert_conversation(&service, &a).await;
    (directory, service, a)
}

async fn shared_pair_fixture(
    unread_a: bool,
) -> (tempfile::TempDir, Arc<Claude>, Conversation, Conversation) {
    let (directory, service, c) = fixture();
    let (mut a, b) = shared_pair(&c);
    a.unread = unread_a;
    service
        .change(|saved| {
            saved.conversations.insert(a.id.clone(), a.clone());
            saved.conversations.insert(b.id.clone(), b.clone());
            Ok(())
        })
        .await
        .unwrap();
    (directory, service, a, b)
}

async fn set_lazy_failed_turn(service: &Claude, id: &str, mark_unread: bool) {
    service
        .change_lazy(|saved| {
            let conv = saved.conversations.get_mut(id).unwrap();
            if mark_unread {
                conv.unread = true;
            }
            conv.turns
                .set(vec![json!({"id":"turn-a","status":"failed","items":[]})]);
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn durable_change_does_not_rewrite_other_conversations_turns() {
    let (directory, service, a, b) = shared_pair_fixture(false).await;
    assert!(
        !turns_file(directory.path(), &a).exists() && !turns_file(directory.path(), &b).exists(),
        "SQLite 主存储不再写入旧侧文件"
    );
    let b_gen_before = service.session_store.expected_content_generation(&b.id);
    assert!(b_gen_before > 0);
    mutate_conversation(&service, &a.id, |conv| conv.pinned = true).await;
    assert_eq!(
        service.session_store.expected_content_generation(&b.id),
        b_gen_before,
        "只改 A 的元数据，不能重写 B 的正文"
    );

    mutate_conversation(&service, &a.id, |conv| {
        conv.turns[0]["status"] = json!("failed");
    })
    .await;
    let stored = service
        .session_store
        .load_session_turns_hydrated_blocking(&a.id)
        .unwrap()
        .expect("A 的正文应已写入 SQLite");
    assert_eq!(stored[0]["status"], "failed", "正文有变才重写该会话的正文");
    assert_eq!(
        service.session_store.expected_content_generation(&b.id),
        b_gen_before,
        "改 A 的正文也不得重写 B 的 SQLite 正文"
    );
    assert!(!turns_file(directory.path(), &b).exists());
}

#[tokio::test]
async fn failed_durable_write_rolls_back_memory_and_reports_the_error() {
    let (directory, service, a) = shared_single_fixture().await;
    // 让主存档写入必然失败（临时文件名每次唯一，不能再靠占住固定临时路径）。
    let blocker = crate::storage::block_writes_for_tests(directory.path());
    let failure = service
        .change(|saved| {
            let c = saved.conversations.get_mut(&a.id).unwrap();
            c.pinned = true;
            c.turns[0]["status"] = json!("failed");
            saved
                .conversations
                .insert(format!("claude-{}", uuid::Uuid::new_v4()), a.clone());
            Ok(())
        })
        .await;
    assert!(failure.is_err(), "写盘失败必须让调用方看到错误");
    let current = service.conversation(&a.id).await.unwrap();
    assert!(!current.pinned, "写盘失败后内存回到修改前");
    assert_eq!(current.turns[0]["status"], "completed");
    assert_eq!(service.saved.lock().await.conversations.len(), 1);

    drop(blocker);
    mutate_conversation(&service, &a.id, |conv| conv.pinned = true).await;
    service.flush().await.unwrap();
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let restored = restored.conversation(&a.id).await.unwrap();
    assert!(restored.pinned);
    assert_eq!(
        restored.turns[0]["status"], "completed",
        "失败的那次修改没有留在磁盘上"
    );
}

#[tokio::test]
async fn failed_change_closure_leaves_state_untouched() {
    let (_directory, service, a) = shared_single_fixture().await;
    let failure = service
        .change(|saved| -> anyhow::Result<()> {
            saved.conversations.get_mut(&a.id).unwrap().title = "半途修改".into();
            anyhow::bail!("闭包失败")
        })
        .await;
    assert!(failure.is_err());
    assert_eq!(service.conversation(&a.id).await.unwrap().title, a.title);
}

#[tokio::test]
async fn lazy_changes_wait_for_flush_and_flush_is_idempotent() {
    let (directory, service, a) = shared_single_fixture().await;
    set_lazy_failed_turn(&service, &a.id, false).await;
    let on_disk = || -> Vec<Value> {
        service
            .session_store
            .load_session_turns_hydrated_blocking(&a.id)
            .unwrap()
            .expect("SQLite 应已有会话正文")
    };
    assert_eq!(
        on_disk()[0]["status"],
        "completed",
        "延后落盘在合并间隔内不写盘"
    );
    service.flush().await.unwrap();
    assert_eq!(on_disk()[0]["status"], "failed");
    assert!(!turns_file(directory.path(), &a).exists());
    let gen_after_flush = service.session_store.expected_content_generation(&a.id);
    service.flush().await.unwrap();
    assert_eq!(
        service.session_store.expected_content_generation(&a.id),
        gen_after_flush,
        "已经落盘的内容不能再重复写"
    );
}

#[tokio::test(start_paused = true)]
async fn lazy_changes_are_written_by_the_background_flush() {
    let (_directory, service, a) = shared_single_fixture().await;
    for _ in 0..3 {
        set_lazy_failed_turn(&service, &a.id, false).await;
    }
    tokio::time::sleep(LAZY_FLUSH_MIN + Duration::from_millis(100)).await;
    let read = || -> Vec<Value> {
        service
            .session_store
            .load_session_turns_hydrated_blocking(&a.id)
            .unwrap()
            .expect("SQLite 应已有会话正文")
    };
    // 写入在阻塞线程里完成：让出调度直到后台落盘任务写出文件。
    for _ in 0..500 {
        if read()[0]["status"] == "failed" {
            break;
        }
        tokio::task::yield_now().await;
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        read()[0]["status"],
        "failed",
        "合并落盘任务应在间隔后写出快照内容"
    );
}

#[test]
fn lazy_flush_interval_grows_with_the_cost_of_the_last_flush() {
    assert_eq!(lazy_flush_delay(0), Duration::from_secs(2));
    assert_eq!(lazy_flush_delay(100), Duration::from_secs(2));
    assert_eq!(lazy_flush_delay(1_000), Duration::from_secs(8));
    assert_eq!(
        lazy_flush_delay(10_000),
        Duration::from_secs(30),
        "上限 30 秒"
    );
    assert_eq!(lazy_flush_delay(u64::MAX), Duration::from_secs(30));
}

#[tokio::test]
async fn release_writes_pending_lazy_changes() {
    let (directory, service, a) = shared_single_fixture().await;
    set_lazy_failed_turn(&service, &a.id, true).await;
    service.release().await;
    let restored = Claude::open_for_test(directory.path()).unwrap();
    let restored = restored.conversation(&a.id).await.unwrap();
    assert!(restored.unread);
    assert_eq!(restored.turns[0]["status"], "failed");
}

#[tokio::test]
async fn unchanged_discovery_does_not_rewrite_the_archive_but_new_sessions_persist_at_once() {
    let (directory, service, _) = fixture();
    let config = WslConfig::default();
    let sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[]});
    let native = uuid::Uuid::new_v4().to_string();
    let rows = vec![
        json!({"nativeId":native,"cwd":"/mnt/e/shared","title":"原生历史",
        "createdAt":1000,"updatedAt":2000,"model":"test-model","effort":"low",
        "nativeStatus":{"tempo":"idle"}}),
    ];
    let before = crate::storage::test_changes(directory.path());

    service
        .register_native_sessions(&config, &rows, &sidebar)
        .await
        .unwrap();
    let initial = crate::storage::test_changes(directory.path());
    assert!(initial > before, "新会话立即持久保存");
    service
        .register_native_sessions(&config, &rows, &sidebar)
        .await
        .unwrap();
    service.flush().await.unwrap();
    assert_eq!(
        crate::storage::test_changes(directory.path()),
        initial,
        "没有变化不更新数据库记录"
    );

    let mut changed = rows.clone();
    changed[0]["nativeStatus"] = json!({"tempo":"active"});
    service
        .register_native_sessions(&config, &changed, &sidebar)
        .await
        .unwrap();
    assert_eq!(
        crate::storage::test_changes(directory.path()),
        initial,
        "状态更新先合并，不立即写"
    );
    service.flush().await.unwrap();
    assert!(crate::storage::test_changes(directory.path()) > initial);
}

#[tokio::test]
async fn mark_read_writes_the_archive_without_rewriting_unrelated_turns() {
    let (directory, service, a, b) = shared_pair_fixture(true).await;
    let b_gen_before = service.session_store.expected_content_generation(&b.id);
    assert!(!turns_file(directory.path(), &b).exists());
    let observed = service.conversation(&a.id).await.unwrap();
    service
        .clear_missing_history_unread(
            &observed,
            &error(
                503,
                "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史",
            ),
            None,
        )
        .await
        .unwrap();
    assert!(!service.conversation(&a.id).await.unwrap().unread);
    assert_eq!(
        service.session_store.expected_content_generation(&b.id),
        b_gen_before,
        "已读确认只写主存档，不重写其他会话的正文"
    );
    assert!(!turns_file(directory.path(), &b).exists());
    let restored = Claude::open_for_test(directory.path()).unwrap();
    assert!(
        !restored.conversation(&a.id).await.unwrap().unread,
        "已读确认写盘后重启仍保持已读"
    );
}

/// 模拟长操作持有会话锁时，被测调用必须在期限内完成，不能排在它之后。
async fn within<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), future)
        .await
        .expect("不能排在持有会话锁的长操作之后")
}

#[tokio::test]
async fn metadata_actions_and_reads_do_not_wait_for_a_long_session_operation() {
    let (_directory, service, a, _) = shared_pair_fixture(true).await;
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    // 模拟一次持续数十秒的发送冷启动：会话锁一直被占着。
    let lock = crate::keyed_locks::keyed_lock(&service.locks, &a.id).await;
    let _long_running = lock.lock().await;
    within(service.command("markRead", &json!({"threadId":a.id}), &auth))
        .await
        .unwrap();
    within(service.command("pinThread", &json!({"threadId":a.id,"pinned":true}), &auth))
        .await
        .unwrap();
    within(service.command("rename", &json!({"threadId":a.id,"title":"新标题"}), &auth))
        .await
        .unwrap();
    // 已由本程序接入、不需要补读原生历史的会话，读取同样不取会话锁。
    within(service.detail(&a.id)).await.unwrap();
    within(service.history(&json!({"threadId":a.id})))
        .await
        .unwrap();
    let current = service.conversation(&a.id).await.unwrap();
    assert!(!current.unread && current.pinned);
    assert_eq!(current.title, "新标题");
    // 删除仍与其他会话操作串行：会话锁被占用时必须等待。
    // 永久删除须带 `permanent: true`（97a61d02 起缺少时取锁前直接 409），否则测不到等锁。
    assert!(
        tokio::time::timeout(
            Duration::from_millis(300),
            service.command(
                "deleteThread",
                &json!({"threadId":a.id,"permanent":true}),
                &auth
            ),
        )
        .await
        .is_err(),
        "删除要等会话锁，避免与进行中的发送或停止交错"
    );
}

#[tokio::test]
async fn metadata_actions_keep_their_error_semantics_without_the_session_lock() {
    let (_directory, service, a) = shared_single_fixture().await;
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    let missing = service
        .command(
            "pinThread",
            &json!({"threadId":format!("claude-{}",uuid::Uuid::new_v4()),"pinned":true}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        missing.downcast_ref::<ApiError>().unwrap().status_code(),
        404
    );
    let wrong_backend = service
        .command(
            "markRead",
            &json!({"threadId":a.id,"backend":"codex"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        wrong_backend
            .downcast_ref::<ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    let stale_name = service
        .command(
            "rename",
            &json!({"threadId":a.id,"title":"自动命名","expectedName":"不是当前名称"}),
            &auth,
        )
        .await
        .unwrap_err();
    assert_eq!(
        stale_name.downcast_ref::<ApiError>().unwrap().status_code(),
        409
    );
    assert_eq!(service.conversation(&a.id).await.unwrap().title, a.title);
    let empty = service
        .command("rename", &json!({"threadId":a.id,"title":"  "}), &auth)
        .await
        .unwrap_err();
    assert_eq!(empty.downcast_ref::<ApiError>().unwrap().status_code(), 400);
}

#[test]
fn stale_model_catalogs_are_served_while_refreshing_in_the_background() {
    assert_eq!(
        catalog_plan(None),
        CatalogPlan::Probe,
        "从未探测过才同步等待"
    );
    assert_eq!(
        catalog_plan(Some(Duration::from_secs(1))),
        CatalogPlan::Serve
    );
    assert_eq!(
        catalog_plan(Some(MODEL_CATALOG_TTL - Duration::from_millis(1))),
        CatalogPlan::Serve
    );
    assert_eq!(
        catalog_plan(Some(MODEL_CATALOG_TTL)),
        CatalogPlan::ServeAndRefresh,
        "过期后继续使用旧目录，发送不为更新目录多等一次 CLI 启动"
    );
    assert_eq!(
        catalog_plan(Some(Duration::from_secs(24 * 3600))),
        CatalogPlan::ServeAndRefresh
    );
}

#[tokio::test]
async fn api_settings_save_invalidates_sdk_catalogs_and_stale_process_catalogs() {
    // 用户要求保存 API 设置后模型列表及时更新：除实例目录缓存外，启动会话用的 SDK 目录缓存也必须一并失效，
    // 保存前启动的 CLI 进程目录是旧的，不能再把它写成实例共享目录。
    let (_directory, service, mut c) = fixture();
    c.turns[0]["status"] = json!("completed");
    insert_conversation(&service, &c).await;
    let key = c.config.instance_id();
    let old = json!({"models":[{"value":"old-model","supportedEffortLevels":["high"]}]});
    let new = json!({"models":[{"value":"new-model","supportedEffortLevels":["high"]}]});
    let other = "claude:wsl:another-instance\n/mnt/e/a";
    {
        let mut sdk = service.sdk_catalogs.lock().await;
        sdk.insert(format!("{key}\n/mnt/e/a"), (Instant::now(), old.clone()));
        sdk.insert(format!("{key}\n/mnt/e/b"), (Instant::now(), old.clone()));
        sdk.insert(other.into(), (Instant::now(), old.clone()));
    }
    service
        .catalog_store
        .seed_for_test(
            key.clone(),
            normalize_models(&old),
            Instant::now() + MODEL_CATALOG_TTL,
        )
        .await;
    let process_with = |initialization: Value, epoch: u64| {
        let (process, _channel, _host_end) = mock_duplex_process("fake", initialization, epoch);
        process
    };
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), process_with(old.clone(), 0));

    service.invalidate_models_cache(&key).await;
    assert!(!service.catalog_store.contains_key_for_test(&key).await);
    {
        let sdk = service.sdk_catalogs.lock().await;
        assert_eq!(sdk.len(), 1, "该实例所有项目目录的 SDK 目录都要丢弃");
        assert!(sdk.contains_key(other), "其他实例的目录缓存不受影响");
    }
    // 保存之前启动的进程：本会话仍按它启动时的目录展示，但不写入实例共享目录。
    let stale = service.session_models(&c.id, true, false).await.unwrap();
    assert_eq!(stale["data"][0]["model"], "old-model");
    assert!(
        !service.catalog_store.contains_key_for_test(&key).await,
        "旧进程的目录不能重新写成实例共享目录"
    );
    // 保存之后启动的进程才代表新配置，可以写入共享目录供新建会话和设置页复用。
    let epoch = service.catalog_store.epoch();
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), process_with(new.clone(), epoch));
    let fresh = service.session_models(&c.id, true, false).await.unwrap();
    assert_eq!(fresh["data"][0]["model"], "new-model");
    assert_eq!(
        service.catalog_store.get_any(&key).await.unwrap().0["data"][0]["model"],
        "new-model"
    );
}

/// 一个假的已连接进程：收到控制请求就按 `reply` 应答，并记下收到的请求。
async fn fake_process(
    service: &Arc<Claude>,
    id: &str,
    reply: Value,
) -> Arc<std::sync::Mutex<Vec<Value>>> {
    let (process, channel, host_end) = mock_duplex_process("fake", json!({}), 0);
    service.processes.lock().await.insert(id.into(), process);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(host_end).lines();
        while let Ok(Some(text)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&text).unwrap();
            log.lock().unwrap().push(frame["request"].clone());
            reply_pending(&channel, &frame, Ok(reply.clone())).await;
        }
    });
    seen
}

async fn warm_with_fake_process(
    service: &Arc<Claude>,
    id: &str,
    auth: &HarnessAuthorization,
) -> (Value, Arc<std::sync::Mutex<Vec<Value>>>) {
    let seen = fake_process(service, id, json!({"warm": true})).await;
    let reply = service
        .command("warmSession", &json!({"threadId": id}), auth)
        .await
        .unwrap();
    (reply, seen)
}

#[tokio::test]
async fn warming_asks_the_connected_process_to_start_its_cli_only_for_idle_resumed_sessions() {
    let (_directory, service, c) = fixture();
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    let (mut idle, _) = shared_pair(&c);
    idle.native_status = json!({"tempo":"idle"});
    let mut busy = idle.clone();
    busy.id = format!("claude-{}", uuid::Uuid::new_v4());
    busy.native_id = uuid::Uuid::new_v4().to_string();
    busy.native_status = json!({"tempo":"active"});
    let mut unresumed = idle.clone();
    unresumed.id = format!("claude-{}", uuid::Uuid::new_v4());
    unresumed.native_id = uuid::Uuid::new_v4().to_string();
    unresumed.resumed = false;
    let mut legacy = idle.clone();
    legacy.id = format!("claude-{}", uuid::Uuid::new_v4());
    legacy.native_id = uuid::Uuid::new_v4().to_string();
    legacy.shared = false;
    service
        .change(|saved| {
            for conversation in [&idle, &busy, &unresumed, &legacy] {
                saved
                    .conversations
                    .insert(conversation.id.clone(), conversation.clone());
            }
            Ok(())
        })
        .await
        .unwrap();
    let (reply, seen) = warm_with_fake_process(&service, &idle.id, &auth).await;
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["warm"], true);
    assert_eq!(
        *seen.lock().unwrap(),
        vec![json!({"subtype":"shared_warm"})]
    );

    // 执行中、没有原生会话、旧版非共享会话：静默跳过，不向任何进程发请求，也不尝试启动。
    for skipped in [&busy, &unresumed, &legacy] {
        let (reply, others) = warm_with_fake_process(&service, &skipped.id, &auth).await;
        assert_eq!(reply["warm"], false);
        assert_eq!(reply["reason"], "not-idle");
        assert!(others.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn warming_does_not_take_over_a_session_held_by_another_application() {
    let (_directory, service, mut idle) = shared_single_fixture().await;
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    idle.native_status = json!({"tempo":"idle"});
    insert_conversation(&service, &idle).await;
    // 假读取器报告别的应用持有这个原生会话：预热静默跳过，也不向本程序的进程发请求。
    let _reader = discovery_fixture(&service, json!([]), json!({})).await;
    *service.test_holders.lock().unwrap() = vec![json!({"pid":4242,"mine":false})];
    let (reply, seen) = warm_with_fake_process(&service, &idle.id, &auth).await;
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["warm"], false);
    assert_eq!(reply["reason"], "held-elsewhere");
    assert!(seen.lock().unwrap().is_empty());
}

#[tokio::test]
async fn warm_target_in_skips_new_claude_session_as_unsupported() {
    let (_directory, service, c) = fixture();
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    let reply = service.warm_target_in(&c.config, &auth).await.unwrap();
    assert_eq!(
        reply,
        json!({
            "ok": true,
            "instanceId": c.config.instance_id(),
            "warm": false,
            "reason": "unsupported"
        })
    );
}

#[tokio::test]
async fn history_turn_items_scope_returns_single_turn_and_validates_cursor() {
    let (_directory, service, mut c) = fixture();
    c.discovered = false;
    c.turns = vec![json!({
        "id": "claude-turn-1",
        "status": "completed",
        "items": [{
            "id": "u1",
            "type": "userMessage",
            "content": [
                {"type": "text", "text": "截图问题"},
                {"type": "image", "url": "data:image/png;base64,iVBORw0KGgo="}
            ]
        }]
    })]
    .into();
    insert_conversation(&service, &c).await;

    let res = service
        .history(&json!({"threadId": c.id, "turnId": "claude-turn-1", "itemCursor": null}))
        .await
        .unwrap();
    assert_eq!(res["scope"], "items");
    assert_eq!(res["threadId"], c.id);
    assert_eq!(res["turnId"], "claude-turn-1");
    assert_eq!(res["itemsComplete"], true);
    assert!(res["itemsNextCursor"].is_null());
    assert_eq!(res["data"].as_array().unwrap().len(), 1);
    assert_eq!(res["data"][0]["id"], "u1");
    assert!(
        service
            .history(&json!({"threadId": c.id, "turnId": "missing"}))
            .await
            .is_err()
    );
    assert!(
        service
            .history(&json!({"threadId": c.id, "turnId": "claude-turn-1", "itemCursor": "bad"}))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn claude_sidebar_projects_persistent_error_rate_limit_and_waiting_flags() {
    let (_directory, service, mut c) = fixture();
    c.unread = false;
    c.turns = vec![json!({
        "id": "claude-turn-err",
        "status": "failed",
        "turnCompletedAtMs": 1_700_000_005_000u64,
        "error": { "source": "claude", "statusCode": 429, "message": "rate_limit_error" }
    })]
    .into();
    insert_conversation(&service, &c).await;

    let row = merged_sidebar_first_recent(&service).await;
    assert_eq!(row["lastTurnOutcome"]["status"], "failed");
    assert_eq!(row["lastTurnOutcome"]["kind"], "rateLimit");
    assert_eq!(row["priority"]["attentionState"], "error");
    assert_eq!(row["priority"]["error"], true);

    // 挂起问答请求时，侧栏优先级切换为 waiting 且 activeFlags 精确为 waitingOnUserInput。
    service.requests.lock().await.insert(
        c.id.clone(),
        BTreeMap::from([(
            "req-1".into(),
            json!({ "id": "req-1", "method": "item/tool/requestUserInput" }),
        )]),
    );
    let waiting_row = merged_sidebar_first_recent(&service).await;
    assert_eq!(waiting_row["status"]["type"], "waiting");
    assert_eq!(
        waiting_row["status"]["activeFlags"],
        json!(["waitingOnUserInput"])
    );
    assert_eq!(waiting_row["priority"]["attentionState"], "waiting");
    service.requests.lock().await.remove(&c.id);

    // 新一轮运行中时立即清除旧异常标志。
    service
        .change(|saved| {
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.turns
                .push(json!({ "id": "claude-turn-live", "status": "inProgress" }));
            Ok(())
        })
        .await
        .unwrap();
    let mut live_sidebar = json!({"recent": [], "pinnedThreads": [], "projects": []});
    service.merge_sidebar(&mut live_sidebar).await;
    let live_row = &live_sidebar["recent"][0];
    assert!(live_row["lastTurnOutcome"].is_null());
    assert_eq!(live_row["priority"]["attentionState"], "active");
    assert_eq!(live_row["priority"]["error"], false);

    // 未知 native_status.needs 保留空 activeFlags，不猜成审批；明确 permission prompt 才标 waitingOnApproval。
    let mut unknown_waiting = c.clone();
    unknown_waiting.shared = true;
    unknown_waiting.native_status = json!({ "sessionStatus": "waiting", "needs": "mystery" });
    assert_eq!(unknown_waiting.view()["status"]["activeFlags"], json!([]));
    unknown_waiting.native_status =
        json!({ "sessionStatus": "waiting", "needs": "permission prompt" });
    assert_eq!(
        unknown_waiting.view()["status"]["activeFlags"],
        json!(["waitingOnApproval"])
    );
}

#[tokio::test]
async fn mark_read_short_circuits_when_already_read_without_disk_write() {
    let (directory, service, mut c) = fixture();
    let (_auth_directory, auth) = crate::tests::service_dispatch_fixture().await;
    c.unread = false;
    service
        .change(|saved| {
            saved.conversations.insert(c.id.clone(), c.clone());
            Ok(())
        })
        .await
        .unwrap();
    let before_changes = crate::storage::test_changes(directory.path());
    let mut events = auth.controller.tunnel.subscribe_events();

    let resp = service
        .command("markRead", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp["ok"], true);
    assert_eq!(
        crate::storage::test_changes(directory.path()),
        before_changes,
        "已读会话重复 markRead 不得触发 SQLite 写盘"
    );
    assert!(
        matches!(
            events.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ),
        "已读会话重复 markRead 不得广播 remote/sidebarChanged"
    );

    // 未读会话仍须正常清除未读并持久化。
    service
        .change(|saved| {
            saved.conversations.get_mut(&c.id).unwrap().unread = true;
            Ok(())
        })
        .await
        .unwrap();
    let after_unread = crate::storage::test_changes(directory.path());
    let resp_unread = service
        .command("markRead", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp_unread["ok"], true);
    assert!(!service.conversation(&c.id).await.unwrap().unread);
    assert!(
        crate::storage::test_changes(directory.path()) > after_unread,
        "未读会话 markRead 必须落盘清除未读"
    );
}

#[tokio::test]
async fn mark_unread_persists_broadcasts_rejects_active_or_waiting_and_clears_on_read() {
    let (directory, _auth_directory, service, mut c, auth, mut events) = subscribed_fixture().await;
    c.unread = false;
    c.turns.clear();
    service
        .change(|saved| {
            saved.conversations.insert(c.id.clone(), c.clone());
            Ok(())
        })
        .await
        .unwrap();
    while events.try_recv().is_ok() {}

    // 1) 已读空闲主会话 markUnread 必须落盘、设置 unread=true 并广播 reason="unread"。
    let before = crate::storage::test_changes(directory.path());
    let resp = service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["changed"], true);
    assert!(service.conversation(&c.id).await.unwrap().unread);
    assert!(crate::storage::test_changes(directory.path()) > before);
    let mut saw_unread_event = false;
    while let Ok(ev) = events.try_recv() {
        if ev["method"] == "remote/sidebarChanged"
            && ev["params"]["threadId"] == c.id
            && ev["params"]["reason"] == "unread"
        {
            saw_unread_event = true;
        }
    }
    assert!(saw_unread_event, "Claude markUnread 必须广播 reason=unread");

    // 2) 重复 markUnread 幂等短路：不写盘、不重复广播。
    let after_first = crate::storage::test_changes(directory.path());
    let dup = service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert_eq!(dup["ok"], true);
    assert_eq!(dup["changed"], false);
    assert_eq!(crate::storage::test_changes(directory.path()), after_first);
    assert!(matches!(
        events.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Empty)
    ));

    // 3) 对称 markRead 立即清除未读并广播 reason="read"。
    let read_resp = service
        .command("markRead", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert_eq!(read_resp["ok"], true);
    assert!(!service.conversation(&c.id).await.unwrap().unread);

    // 4) 待审批/问答请求态与执行中态拒绝 markUnread（返回 409）。
    service.requests.lock().await.insert(
        c.id.clone(),
        [(
            "req-1".into(),
            json!({"id":"req-1","method":"item/commandExecution/requestApproval"}),
        )]
        .into_iter()
        .collect(),
    );
    let waiting_err = service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        waiting_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );
    service.requests.lock().await.remove(&c.id);

    service
        .change(|saved| {
            saved
                .conversations
                .get_mut(&c.id)
                .unwrap()
                .turns
                .push(json!({"id":"active-turn","status":"inProgress","items":[]}));
            Ok(())
        })
        .await
        .unwrap();
    let active_err = service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        active_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );

    // 5) 审查回归（P1-7 & P0-1）：共享会话原生 waiting 态拒绝 markUnread（409），
    // 且共享会话（c.shared=true）排队入队发送时必须清除 c.unread。
    service
        .change(|saved| {
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.turns.clear();
            conv.shared = true;
            conv.unread = false;
            conv.native_status = json!({"sessionStatus":"waiting","tempo":"idle"});
            Ok(())
        })
        .await
        .unwrap();
    let native_waiting_err = service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap_err();
    assert_eq!(
        native_waiting_err
            .downcast_ref::<crate::ApiError>()
            .unwrap()
            .status_code(),
        409
    );

    service
        .change(|saved| {
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.native_status = json!({"sessionStatus":"idle","tempo":"idle"});
            Ok(())
        })
        .await
        .unwrap();
    service
        .command("markUnread", &json!({ "threadId": c.id }), &auth)
        .await
        .unwrap();
    assert!(service.conversation(&c.id).await.unwrap().unread);
    // 模拟共享会话进入运行态后排队发送（走 enqueue_shared -> !direct 路径），确认自动清除 c.unread。
    service
        .change(|saved| {
            let conv = saved.conversations.get_mut(&c.id).unwrap();
            conv.native_status = json!({"sessionStatus":"running","tempo":"running"});
            Ok(())
        })
        .await
        .unwrap();
    let (mock_proc, channel, output) = mock_duplex_process(
        "gen-opt017",
        json!({"models":[{"value":"test-model","id":"test-model","displayName":"Test Model","supportedEffortLevels":["low"]}]}),
        0,
    );
    let responder = tokio::spawn(async move {
        let mut lines = BufReader::new(output).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            reply_pending(&channel, &frame, Ok(json!({"ok": true}))).await;
        }
    });
    service
        .enqueue_shared(
            &c.id,
            &mock_proc,
            &json!({"threadId": c.id, "prompt": "shared queued follow-up", "clientUserMessageId": "claude-opt017-q1"}),
            &auth,
        )
        .await
        .unwrap();
    responder.abort();
    assert!(
        !service.conversation(&c.id).await.unwrap().unread,
        "Claude 共享会话发送入队后必须清除未读标记"
    );
}

#[test]
fn merge_spent_request_merges_billing_parts_and_clears_mismatched_snapshots() {
    let prices = json!({
        "claude-sonnet-5-5": {
            "input_cost_per_token": 3e-6,
            "output_cost_per_token": 1.5e-5,
            "cache_read_input_token_cost": 3e-7,
            "cache_creation_input_token_cost": 3.75e-6
        }
    });
    let early_parts = crate::session_metrics_cost::claude_parts(&json!({
        "model": "claude-sonnet-5-5",
        "usage": {"input_tokens": 100, "output_tokens": 0, "cache_read_input_tokens": 50, "cache_creation_input_tokens": 0}
    }));
    let final_parts = crate::session_metrics_cost::claude_parts(&json!({
        "model": "claude-sonnet-5-5",
        "usage": {"input_tokens": 100, "output_tokens": 40, "cache_read_input_tokens": 50, "cache_creation_input_tokens": 0}
    }));
    let mut spent = BTreeMap::new();
    merge_spent_request(
        &mut spent,
        "req-1",
        &json!({"inputTokens": 150, "outputTokens": 0, "steps": 1, "cachedInputTokens": 50, "billingParts": early_parts}),
    );
    merge_spent_request(
        &mut spent,
        "req-1",
        &json!({"inputTokens": 150, "outputTokens": 40, "steps": 1, "cachedInputTokens": 50, "billingParts": final_parts}),
    );
    assert_eq!(spent["req-1"]["outputTokens"], 40);
    assert_eq!(
        crate::session_metrics_cost::parts_total(&spent["req-1"]["billingParts"]),
        Some(190),
        "合并退役请求时必须同步合并 billingParts 并匹配最新总 Token"
    );

    // 与后续活跃轮次合算整会话累计费用时，退役请求须完整计入不退化为 null。
    let retired_turn = json!({
        "id": "retired",
        "_metricsRetired": true,
        "_metricsRequests": { "req-1": spent["req-1"].clone() }
    });
    let mut live_turn = json!({"id": "live", "items": [{"type": "userMessage", "content": [{"type": "text", "text": "next"}]}]});
    crate::session_metrics::observe_claude(
        &mut live_turn,
        &json!({
            "type": "assistant", "uuid": "u-live", "timestampMs": 2000,
            "message": {
                "id": "req-2", "model": "claude-sonnet-5-5",
                "usage": {"input_tokens": 200, "output_tokens": 20, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
            }
        }),
    );
    let billed = crate::session_metrics_cost::with_prices(
        crate::session_metrics::claude(&[retired_turn, live_turn]),
        &prices,
    );
    let c1 = 100.0 * 3e-6 + 40.0 * 1.5e-5 + 50.0 * 3e-7;
    let c2 = 200.0 * 3e-6 + 20.0 * 1.5e-5;
    assert!((billed["billing"]["totalCostUsd"].as_f64().unwrap() - c2).abs() < 1e-10);
    assert!((billed["billing"]["sessionTotalCostUsd"].as_f64().unwrap() - (c1 + c2)).abs() < 1e-10);

    // 传入更高 outputTokens 却无匹配 billingParts 时，不得保留过期旧数组。
    merge_spent_request(
        &mut spent,
        "req-1",
        &json!({"inputTokens": 150, "outputTokens": 99, "steps": 1}),
    );
    assert_eq!(spent["req-1"]["outputTokens"], 99);
    assert!(spent["req-1"]["billingParts"].is_null());
}

#[tokio::test]
async fn add_known_instances_hides_renamed_or_removed_wsl_distributions() {
    let (_directory, service, _) = fixture();
    let old_wsl = WslConfig {
        distribution: "claude-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/claude".into(),
    };
    let active_wsl = WslConfig {
        distribution: "wsl-cc-us".into(),
        user: "junes".into(),
        executable: "/home/junes/.local/bin/claude".into(),
    };
    let local_cfg = WslConfig {
        distribution: String::new(),
        user: String::new(),
        executable: "C:\\Users\\junes\\.local\\bin\\claude.exe".into(),
    };
    let empty = json!({"recent":[],"pinnedThreads":[],"projects":[]});
    for (idx, cfg) in [&old_wsl, &active_wsl, &local_cfg].into_iter().enumerate() {
        let rows = vec![json!({
            "nativeId": format!("00000000-0000-4000-8000-00000000000{idx}"),
            "cwd": if cfg.is_local() { "C:\\work" } else { "/home/junes/work" },
            "title": format!("hist-{idx}"),
            "createdAt": 1000,
            "updatedAt": 2000
        })];
        service
            .register_native_sessions(cfg, &rows, &empty)
            .await
            .unwrap();
    }
    let environments = vec![
        test_environment("local", "本机", "", "", "C:\\Users\\junes"),
        test_environment(
            "wsl:wsl-cc-us",
            "WSL · wsl-cc-us",
            "wsl-cc-us",
            "junes",
            "/home/junes",
        ),
    ];
    let mut instances = crate::instances::catalog(&environments);
    service
        .add_known_instances(&environments, &mut instances)
        .await;

    assert!(
        !instances
            .iter()
            .any(|item| item.distribution.eq_ignore_ascii_case("claude-us")),
        "已改名或移除的旧 WSL 发行版不得再出现在会话实例列表中"
    );
    assert!(
        instances
            .iter()
            .any(|item| item.distribution.eq_ignore_ascii_case("wsl-cc-us")),
        "当前仍存在于系统中的 WSL 发行版可保留历史回填"
    );
    let local_claude = instances
        .iter()
        .find(|item| item.id == "claude:local")
        .expect("本机默认 Claude 槽位应保留");
    assert_eq!(local_claude.status, "已有会话，环境暂未检测到");
}

#[tokio::test]
async fn stopped_wsl_and_cold_sidecar_skip_claude_passive_discovery_and_sidebar_holders() {
    let (_dir, service, _) = fixture();
    service.test_skip_holders.store(false, Ordering::Relaxed);
    *service.test_running_wsl.lock().unwrap() = Some(Vec::new());

    let wsl_cfg = WslConfig {
        distribution: "StoppedClaudeWsl".into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    let sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[]});

    // 1) 已停止 WSL：跳过 Claude 发现与侧栏占用查询，不启动任何独立读取器。
    service
        .discover_in(&wsl_cfg, &sidebar)
        .await
        .expect("已停止 WSL 跳过 Claude 发现不得报错");
    let disc_slot = service.discovery_state(&wsl_cfg).await.unwrap();
    assert!(
        disc_slot.lock().await.process.is_none(),
        "已停止 WSL 跳过发现后不得启动独立读取器"
    );

    let native_id = "38515c78-cbe6-4961-b5b0-6ee76e81876c".to_owned();
    let writers = service
        .external_writers_for_sidebar(&wsl_cfg, &[native_id.clone()])
        .await
        .expect("已停止 WSL 侧栏占用查询必须直接短路成功");
    assert_eq!(writers.get(&native_id), Some(&false));
    let fast_slot = service.fast_reader_state(&wsl_cfg).await.unwrap();
    assert!(
        fast_slot.lock().await.process.is_none(),
        "WSL 侧栏占用收编至 WslSidecar 后不得再创建独立 fast_readers 进程"
    );

    // 2) 运行态 WSL 但 Sidecar 处于 Cold 态：PassivePiggyback 必须静默跳过、推进冷却且不冷启 Sidecar。
    let running_distro = "opt046-2b2-running-cold";
    let _running_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(running_distro, true);
    *service.test_running_wsl.lock().unwrap() = Some(vec![running_distro.into()]);
    let running_cfg = WslConfig {
        distribution: running_distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    let first_checked = service
        .discover_in_checked(&running_cfg, &sidebar)
        .await
        .expect("Running WSL + Cold Sidecar 下 PassivePiggyback 发现必须静默跳过不报错");
    assert!(first_checked, "首次被动发现应推进冷却并正常返回 Ok(true)");
    let second_checked = service
        .discover_in_checked(&running_cfg, &sidebar)
        .await
        .expect("10s 冷却内二次发现应命中冷却跳过");
    assert!(!second_checked, "10s 冷却内二次发现应返回 Ok(false)");
    let sidecar_key =
        crate::wsl_sidecar::SidecarKey::new(&running_cfg.distribution, &running_cfg.user);
    assert_eq!(
        crate::wsl_sidecar::WslSidecarManager::global()
            .state_of(&sidecar_key)
            .await,
        crate::wsl_sidecar::SidecarState::Cold,
        "PassivePiggyback 绝不得冷启 Sidecar"
    );
    let writers_cold = service
        .external_writers_for_sidebar(&running_cfg, &[native_id.clone()])
        .await
        .expect("Sidecar 处于 Cold 态时侧栏被动占用查询应静默返回未占用");
    assert_eq!(writers_cold.get(&native_id), Some(&false));
}

#[tokio::test]
async fn claude_public_exports_strip_leaked_internal_keys_and_keep_contract_keys() {
    let (_dir, _auth_dir, service, mut c, _auth, mut rx) = subscribed_fixture().await;

    c.shared = true;
    let user_item = json!({
        "id": "u-1",
        "type": "userMessage",
        "content": [{
            "type": "image",
            "url": "/api/images/demo",
            "_nativePath": "/home/elves-test/secret.png"
        }]
    });
    let agent_item = json!({
        "id": "a-1",
        "type": "agentMessage",
        "status": "inProgress",
        "text": "hello",
        "_sdkTaskResult": { "raw": true },
        "_claudeAgentId": "agent-secret"
    });
    let mut raw_turn = json!({
        "id": "turn-leak-check",
        "status": "inProgress",
        "items": [user_item, agent_item]
    });
    for (key, value) in [
        ("_nativeUserId", json!("u-native-1")),
        ("_nativeDone", json!(false)),
        ("_process", json!("gen-1")),
        ("_nativeEndedWithoutReply", json!(false)),
        ("_claudeAutoTurn", json!(false)),
        ("_nativeWithdrawn", json!(false)),
        ("_meta", json!({ "trace": "ok" })),
        ("_metricsRequests", json!([{ "id": "req-m1" }])),
        ("_metricsFirstTokenObservedAtMs", json!(1000)),
        ("_metricsLlmDurationMs", json!(200)),
        ("_metricsGenerationRequests", json!(1)),
        ("_metricsVersion", json!(2)),
        ("_claudePlanCalls", json!([])),
        ("_claudeTasks", json!([])),
        ("_claudeTaskSeed", json!([])),
        ("_stopRequested", json!(false)),
        ("_nativeEditable", json!(true)),
        ("_claudeMessage", json!("msg-internal")),
    ] {
        raw_turn[key] = value;
    }

    // 1) displayed_turn 必须剥离 6 类内部泄漏字段并保留 6 个轮次前端契约键与 editable 投影。
    let shown = c.displayed_turn(&raw_turn);
    crate::public_sanitize::assert_no_leaked_internal_keys(
        &shown,
        crate::public_sanitize::SanitizeProfile::ClaudeCompat,
    );
    assert_eq!(shown["items"][0]["messageMetadata"]["editable"], true);
    assert!(shown["items"][0]["content"][0].get("_nativePath").is_none());
    assert!(shown["items"][1].get("_sdkTaskResult").is_none());
    assert!(shown["items"][1].get("_claudeAgentId").is_none());
    assert!(shown.get("_nativeEditable").is_none());
    assert!(shown.get("_stopRequested").is_none());
    assert!(shown.get("_claudeMessage").is_none());

    // 2) apply_waiting_requests 与 requests_changed 必须剥离 _claude 原始请求体。
    let raw_req = permission_request(
        &c.id,
        "req-1",
        &json!({
            "subtype": "can_use_tool",
            "tool_name": "Write",
            "input": { "file_path": "/tmp/a.txt", "content": "secret" }
        }),
    )
    .unwrap();
    assert!(
        raw_req.get("_claude").is_some(),
        "内存原始请求仍保留 _claude 供 respond 使用"
    );
    let mut view = c.view();
    crate::service_history::apply_waiting_requests(&mut view, vec![raw_req.clone()]);
    crate::public_sanitize::assert_no_leaked_internal_keys(
        &view,
        crate::public_sanitize::SanitizeProfile::ClaudeCompat,
    );
    assert!(view["requests"][0].get("_claude").is_none());

    // 3) finish 推送 turn/completed 与 requests_changed 推送 remote/requestsChanged 均无内部键泄漏。
    c.shared = false;
    c.turns = vec![raw_turn].into();
    insert_conversation(&service, &c).await;
    service
        .requests
        .lock()
        .await
        .insert(c.id.clone(), BTreeMap::from([("req-1".into(), raw_req)]));
    service.requests_changed(&c.id).await;
    service
        .finish(&c.id, None, false, Some("gen-1"))
        .await
        .unwrap();

    let events: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
    let req_ev = events
        .iter()
        .find(|ev| {
            ev["method"] == "remote/requestsChanged"
                && !ev["params"]["requests"].as_array().unwrap().is_empty()
        })
        .expect("应广播含挂起请求的 remote/requestsChanged");
    crate::public_sanitize::assert_no_leaked_internal_keys(
        req_ev,
        crate::public_sanitize::SanitizeProfile::ClaudeCompat,
    );
    assert!(req_ev["params"]["requests"][0].get("_claude").is_none());

    let done_ev = events
        .iter()
        .find(|ev| ev["method"] == "turn/completed")
        .expect("finish 应广播 turn/completed");
    crate::public_sanitize::assert_no_leaked_internal_keys(
        done_ev,
        crate::public_sanitize::SanitizeProfile::ClaudeCompat,
    );
    assert!(done_ev["params"]["turn"].get("_metricsRequests").is_none());
    assert!(done_ev["params"]["turn"].get("_stopRequested").is_none());
    assert!(done_ev["params"]["turn"].get("_claudeMessage").is_none());
    assert!(
        done_ev["params"]["turn"]["items"][0]["content"][0]
            .get("_nativePath")
            .is_none()
    );
}

async fn register_local_claude_project_session(
    auth: &HarnessAuthorization,
    project_dir: &std::path::Path,
) -> (String, String, String) {
    let project = auth
        .controller
        .engines
        .codex()
        .add_local_folder(project_dir.to_str().unwrap())
        .await
        .unwrap();
    let project_id = project["id"].as_str().unwrap().to_owned();
    let cwd = project["cwd"].as_str().unwrap().to_owned();

    let (_unused_dir, _unused_service, mut c) = fixture();
    c.project_id = json!(project_id);
    c.cwd = cwd.clone();
    c.linux_cwd = cwd.clone();
    c.config = WslConfig {
        distribution: String::new(),
        user: String::new(),
        executable: "claude".into(),
    };
    let thread_id = c.id.clone();
    insert_conversation(auth.controller.engines.claude(), &c).await;
    (project_id, cwd, thread_id)
}

#[tokio::test]
async fn existing_claude_session_workspace_context_returns_project_id_and_skips_same_project_rewrite()
 {
    let (directory, auth) = crate::tests::service_dispatch_fixture().await;
    let project_dir = directory.path().join("claude-proj");
    std::fs::create_dir_all(project_dir.join("src")).unwrap();
    std::fs::write(project_dir.join("src/lib.rs"), "pub fn ok() {}\n").unwrap();
    let (project_id, _cwd, thread_id) =
        register_local_claude_project_session(&auth, &project_dir).await;

    let ctx = auth
        .controller
        .call_authorized("workspaceContext", json!({ "threadId": thread_id }), &auth)
        .await
        .unwrap();
    assert_eq!(ctx["ok"], true, "{ctx}");
    assert_eq!(ctx["backend"], "claude", "{ctx}");
    assert_eq!(ctx["hostId"], "local", "{ctx}");
    assert_eq!(ctx["projectId"], project_id, "{ctx}");
    assert!(ctx["wslDistribution"].is_null(), "{ctx}");

    let payload = json!({
        "threadId": thread_id,
        "composerDraft": {
            "fileMentions": [
                {
                    "projectId": project_id,
                    "path": "src/lib.rs",
                    "isDir": false
                }
            ]
        }
    });
    let resolved = auth
        .controller
        .resolve_cross_project_paths(&payload, &[], &auth)
        .await
        .unwrap();
    assert!(resolved.is_same_project(&project_id));
    assert!(
        !resolved.has_display_paths(),
        "同项目引用不应触发跨项目路径改写：{:?}",
        resolved.display_map()
    );
}

#[tokio::test]
async fn prepare_quote_submission_populates_resolved_path_for_claude_and_codex() {
    use async_trait::async_trait;

    let (_directory, auth) = crate::tests::service_dispatch_fixture().await;
    // 项目目录放在仓库外的独立临时目录，避免 git rev-parse --show-toplevel 上溯到仓库根目录。
    let project_temp = tempfile::tempdir().unwrap();
    let project_dir = project_temp.path().join("quote-proj");
    std::fs::create_dir_all(project_dir.join("src")).unwrap();
    let demo_file = project_dir.join("src/demo.rs");
    std::fs::write(&demo_file, "pub fn demo() {}\n").unwrap();
    // 1) codex_request = false（已有 Claude 会话）
    let (_project_id, cwd, claude_tid) =
        register_local_claude_project_session(&auth, &project_dir).await;
    let expected_resolved = std::path::PathBuf::from(&cwd)
        .join("src")
        .join("demo.rs")
        .to_string_lossy()
        .into_owned();
    let ctx_check = auth
        .controller
        .call_backend("workspaceContext", json!({ "threadId": claude_tid }), &auth)
        .await
        .unwrap();
    let batch_check = crate::workspace::resolve_strict_workspace_targets_batch(
        std::path::PathBuf::from(&cwd),
        vec![("src/demo.rs".into(), Some(false))],
        &auth,
    )
    .await
    .unwrap();
    let mut claude_payload = json!({
        "threadId": claude_tid,
        "prompt": "查看这个文件",
        "quotes": [{
            "id": "q-claude",
            "kind": "workspaceFile",
            "path": "src/demo.rs",
            "text": "pub fn demo() {}"
        }]
    });
    let claude_res = auth
        .controller
        .prepare_quote_submission("send", &mut claude_payload, false, &auth)
        .await
        .unwrap();
    let (_, _, claude_entry) = claude_res.unwrap();
    assert_eq!(
        claude_payload["quotes"][0]["resolvedPath"].as_str(),
        Some(expected_resolved.as_str()),
        "codex_request=false（Claude）下 payload.quotes[0].resolvedPath 必须回填物理路径：ctx={ctx_check} batch={batch_check:?} entry={claude_entry:?} payload={claude_payload}"
    );
    assert!(
        claude_payload.get("_workspaceMentions").is_none(),
        "codex_request=false 不得写入 Codex 专用 _workspaceMentions"
    );
    // 引用要单独成段发给 Claude，派发时靠这个位置切开。
    let sent = claude_payload["prompt"].as_str().unwrap();
    let start = claude_payload["_quotePromptStart"].as_u64().unwrap() as usize;
    assert_eq!(&sent[start..], "查看这个文件");
    // 没有提问时分不开，只给项目里真实存在的路径套反引号。
    let mut quote_only = json!({
        "threadId": claude_tid,
        "quotes": [{ "id": "q", "kind": "message", "text": "看 @src/demo.rs 和 @src/none.rs" }]
    });
    auth.controller
        .prepare_quote_submission("send", &mut quote_only, false, &auth)
        .await
        .unwrap();
    assert_eq!(quote_only["prompt"], "> 看 `@src/demo.rs` 和 @src/none.rs");
    assert!(quote_only.get("_quotePromptStart").is_none());

    // 2) codex_request = true（Codex 会话；使用独立控制器以安装 CodexQuoteBackend，避免与 service_dispatch_fixture 的 OnceLock 冲突）
    struct CodexQuoteBackend(String);
    #[async_trait]
    impl crate::TestRemoteBackend for CodexQuoteBackend {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            assert_eq!(action, "workspaceContext");
            assert_eq!(payload["threadId"], "codex-quote-t1");
            Ok(json!({
                "ok": true,
                "hostId": "local",
                "threadId": "codex-quote-t1",
                "cwd": self.0,
                "backend": "codex",
                "instanceId": "codex:local"
            }))
        }
    }
    let codex_dir = tempfile::tempdir().unwrap();
    crate::tests::install_test_access_key(codex_dir.path());
    let codex_ctrl = crate::HarnessController::new(codex_dir.path().to_path_buf()).unwrap();
    codex_ctrl.publish_access_policy(&crate::RemoteAccessSettings {
        enabled: true,
        ..Default::default()
    });
    codex_ctrl.tunnel.set_running(true);
    assert!(
        codex_ctrl
            .engines
            .set_test_backend(Arc::new(CodexQuoteBackend(cwd.clone())))
            .is_ok()
    );
    let codex_device = {
        let mut auth_state = codex_ctrl.auth.lock_state().await;
        let device = crate::Device {
            id: "codex-quote-device".into(),
            name: "Codex 引用路径测试".into(),
            token_hash: elves_core::sha256_hex("codex-quote-token"),
            client_id_hash: String::new(),
            key_id: auth_state.access_key.as_ref().unwrap().id.clone(),
            created_at_ms: now_ms(),
            expires_at_ms: now_ms() + 3_600_000,
            last_seen_at_ms: now_ms(),
            public_origin: None,
        };
        auth_state.devices.push(device.clone());
        device
    };
    let codex_auth = codex_ctrl.authorization(codex_device, Some("send"));
    let mut codex_payload = json!({
        "threadId": "codex-quote-t1",
        "prompt": "查看这个文件",
        "quotes": [{
            "id": "q-codex",
            "kind": "workspaceFile",
            "path": "src/demo.rs",
            "text": "pub fn demo() {}"
        }]
    });
    let codex_res = codex_ctrl
        .prepare_quote_submission("send", &mut codex_payload, true, &codex_auth)
        .await
        .unwrap();
    assert!(codex_res.is_some());
    assert_eq!(
        codex_payload["quotes"][0]["resolvedPath"].as_str(),
        Some(expected_resolved.as_str()),
        "codex_request=true（Codex）下 payload.quotes[0].resolvedPath 必须回填物理路径：{codex_payload}"
    );
    assert!(
        codex_payload["_workspaceMentions"]
            .as_array()
            .is_some_and(|arr| !arr.is_empty()),
        "codex_request=true 应同步写入 _workspaceMentions：{codex_payload}"
    );
    assert!(codex_payload.get("_quotePromptStart").is_none());
}

#[tokio::test]
async fn unmaterialized_managed_subagents_short_circuits_and_preserves_missing_history_rules() {
    const MISSING: &str = "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史";
    let (_directory, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    c.turns = crate::turn_list::TurnList::from(vec![json!({
        "id": "turn-plain",
        "status": "completed",
        "items": [{ "id": "u1", "type": "userMessage", "content": [{ "type": "text", "text": "你好" }] }]
    })]);
    insert_conversation(&service, &c).await;

    let (fast_proc, fast_ch, fast_out) = mock_duplex_process("fast-subagents", json!({}), 0);
    let calls = Arc::new(Mutex::new(Vec::<Value>::new()));
    let record = calls.clone();
    let mode = Arc::new(std::sync::Mutex::new("missing"));
    let mode_ref = mode.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(fast_out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let req = &frame["request"];
            record.lock().await.push(req.clone());
            let cur_mode = *mode_ref.lock().unwrap();
            let resp = match cur_mode {
                "agents" => Ok(json!({
                    "agents": [{
                        "nativeId": "sub_cold_1",
                        "name": "Cold Subagent",
                        "status": "active",
                        "startedAtMs": 1000,
                        "updatedAtMs": 1100
                    }]
                })),
                _ => Err(error(503, MISSING)),
            };
            reply_pending(&fast_ch, &frame, resp).await;
        }
    });
    *service
        .discovery_state(&c.config)
        .await
        .unwrap()
        .lock()
        .await = DiscoveryState {
        config: Some(c.config.clone()),
        process: Some(fast_proc),
        ..Default::default()
    };

    // 1) 在线新建托管会话且内存轮次已加载、无子代理条目：0ms 短路，不触达 native_fast_reader。
    let live_proc = mock_passive_process("live-main");
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), live_proc);
    let ok_short = service.related_threads(&c.id).await.unwrap();
    assert_eq!(ok_short["ok"], true);
    assert_eq!(ok_short["subagents"], json!([]));
    assert!(
        calls.lock().await.is_empty(),
        "在线无子代理托管会话不得调用 native_fast_reader"
    );

    // 2) 子代理详情（agent.is_some()）即使托管且在线，缺失历史仍须返回 503。
    let child_id = subagents::id(&c.id, "sub_missing");
    let detail_err = service.subagent_detail(&child_id).await.unwrap_err();
    assert_eq!(
        detail_err.downcast_ref::<ApiError>().unwrap().status_code(),
        503
    );
    assert_eq!(calls.lock().await.len(), 1);
    assert_eq!(calls.lock().await[0]["subtype"], "read_subagent");

    // 3) 托管但尚未挂载进程（!live）且缺失历史：回退空列表，不抛 503。
    service.processes.lock().await.remove(&c.id);
    let unmounted = service.related_threads(&c.id).await.unwrap();
    assert_eq!(unmounted["ok"], true);
    assert_eq!(unmounted["subagents"], json!([]));
    assert_eq!(calls.lock().await.len(), 2);
    assert_eq!(calls.lock().await[1]["subtype"], "read_subagents");

    // 4) 外部发现的死会话（discovered && !live）缺失历史：仍保持 503。
    service
        .change(|saved| {
            saved.conversations.get_mut(&c.id).unwrap().discovered = true;
            Ok(())
        })
        .await
        .unwrap();
    let disc_err = service.related_threads(&c.id).await.unwrap_err();
    assert_eq!(
        disc_err.downcast_ref::<ApiError>().unwrap().status_code(),
        503
    );
    assert_eq!(calls.lock().await.len(), 3);

    // 5) 在线托管冷会话（!turns.is_loaded()）：不得误短路，须正常调用 native_fast_reader 返回子代理。
    struct EmptyLoader;
    impl crate::turn_cache::TurnLoader for EmptyLoader {
        fn load_turns(&self) -> Result<crate::turn_cache::TurnLoadOutcome, ()> {
            Err(())
        }
    }
    let cache = crate::turn_cache::BoundedTurnCache::new(1024);
    let cold_slot = crate::turn_cache::TurnSlot::new(c.id.clone(), cache, Arc::new(EmptyLoader));
    let mut cold_conv = service.conversation(&c.id).await.unwrap();
    cold_conv.discovered = false;
    cold_conv.turns = crate::turn_list::TurnList::unloaded_with_slot(cold_slot);
    put_saved_conversation(&service, &cold_conv).await;
    *mode.lock().unwrap() = "agents";
    let live_proc = mock_passive_process("live-cold");
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), live_proc);
    let cold_res = service.related_threads(&c.id).await.unwrap();
    assert_eq!(
        calls.lock().await.len(),
        4,
        "冷态未加载轮次的在线会话不得走内存短路"
    );
    assert_eq!(cold_res["subagents"][0]["nativeId"], "sub_cold_1");
}

#[tokio::test]
async fn apply_shared_snapshot_broadcasts_related_threads_changed_only_on_subagent_changes() {
    let (_dir, _auth_dir, service, mut c, _auth, mut events) = subscribed_fixture().await;
    c.shared = true;
    c.discovered = false;
    c.turns = crate::turn_list::TurnList::from(Vec::new());
    insert_conversation(&service, &c).await;
    while events.try_recv().is_ok() {}

    let drain_related_events = |rx: &mut tokio::sync::broadcast::Receiver<Arc<Value>>| {
        let mut hit = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if ev["method"] == "remote/relatedThreadsChanged" {
                hit.push(Arc::unwrap_or_clone(ev));
            }
        }
        hit
    };

    let mut frame = json!({
        "native_id": c.native_id,
        "clients": {},
        "native_status": { "tempo": "active" },
        "messages": [
            { "type": "user", "uuid": "u1", "timestampMs": 1000, "message": { "content": "查仓库" } },
            { "type": "assistant", "uuid": "a1", "timestampMs": 1100, "message": { "id": "m1", "content": [{ "type": "text", "text": "开始检查" }] } }
        ]
    });
    service
        .apply_shared_snapshot(&c.id, "gen-sub", &frame, json!({}), false)
        .await
        .unwrap();
    assert!(
        drain_related_events(&mut events).is_empty(),
        "普通文本首轮不得广播 relatedThreadsChanged"
    );

    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "assistant", "uuid": "a2", "timestampMs": 1200,
        "message": { "id": "m2", "content": [{ "type": "text", "text": "补充说明" }] }
    }));
    service
        .apply_shared_snapshot(&c.id, "gen-sub", &frame, json!({}), false)
        .await
        .unwrap();
    assert!(
        drain_related_events(&mut events).is_empty(),
        "普通文本追加不得广播 relatedThreadsChanged"
    );

    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "assistant", "uuid": "a-spawn", "timestampMs": 1300,
        "message": { "id": "m3", "content": [{ "type": "tool_use", "id": "tool-agent-1", "name": "Agent", "input": { "description": "搜索代码" } }] }
    }));
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "user", "uuid": "r-spawn", "timestampMs": 1350,
        "nativeAgentResult": { "agentId": "agent_01", "status": "async_launched", "resolvedModel": "haiku-5.5" },
        "message": { "content": [{ "type": "tool_result", "tool_use_id": "tool-agent-1", "content": "launched" }] }
    }));
    service
        .apply_shared_snapshot(&c.id, "gen-sub", &frame, json!({}), false)
        .await
        .unwrap();
    let spawned = drain_related_events(&mut events);
    assert_eq!(
        spawned.len(),
        1,
        "出现子代理条目时须广播一次 relatedThreadsChanged"
    );
    assert_eq!(spawned[0]["params"]["threadId"], c.id);

    service
        .apply_shared_snapshot(&c.id, "gen-sub", &frame, json!({}), false)
        .await
        .unwrap();
    assert!(
        drain_related_events(&mut events).is_empty(),
        "重复相同快照不得重复广播"
    );

    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "user", "uuid": "n-done", "timestampMs": 1600,
        "nativeAgentNotification": { "agentId": "agent_01", "status": "completed", "completedAtMs": 1600 },
        "message": { "content": "<task-notification>done</task-notification>" }
    }));
    service
        .apply_shared_snapshot(&c.id, "gen-sub", &frame, json!({}), false)
        .await
        .unwrap();
    let finished = drain_related_events(&mut events);
    assert_eq!(
        finished.len(),
        1,
        "子代理完成通知须再次广播 relatedThreadsChanged"
    );
    assert_eq!(finished[0]["params"]["threadId"], c.id);
}

#[tokio::test]
async fn claude_permission_resolution_and_pending_approval_hint_refresh() {
    let (_directory, _auth_dir, service, mut c, _auth, mut events) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;
    let id = c.id.clone();

    // 1) 新建会话传 configured 时，resolved_conversation_permission_mode 优先解析 CLI 真实生效模式（如 bypassPermissions）
    c.permission_mode = Some("configured".into());
    c.native_control = json!({ "settings": { "permissionMode": "bypassPermissions" } });
    assert_eq!(
        resolved_conversation_permission_mode(&c, None).as_deref(),
        Some("bypassPermissions")
    );
    c.native_control = Value::Null;
    let init = json!({ "permissionMode": "acceptEdits" });
    assert_eq!(
        resolved_conversation_permission_mode(&c, Some(&init)).as_deref(),
        Some("acceptEdits")
    );
    c.permission_mode = Some("bypassPermissions".into());
    assert_eq!(
        resolved_conversation_permission_mode(&c, Some(&init)).as_deref(),
        Some("bypassPermissions"),
        "用户显式选择的权限模式优先于 initialization 默认值"
    );

    // 2) 挂起 can_use_tool 审批期间，会话切入 bypassPermissions 待生效及撤回时实时重算并广播 approvalHeaderHint
    c.permission_mode = Some("default".into());
    c.native_control = json!({ "settings": { "permissionMode": "default" } });
    service
        .change(|saved| {
            saved.conversations.insert(id.clone(), c.clone());
            Ok(())
        })
        .await
        .unwrap();

    let raw_bash = json!({
        "subtype": "can_use_tool",
        "tool_name": "Bash",
        "input": { "command": "echo hi" },
        "decision_reason": "Command needs approval"
    });
    let initial_req = permission_request_with_context(
        &id,
        "req-claude-1",
        &raw_bash,
        claude_permission_context_from_conversation(&c),
    )
    .unwrap();
    assert!(initial_req["params"].get("approvalHeaderHint").is_none());
    service
        .requests
        .lock()
        .await
        .entry(id.clone())
        .or_default()
        .insert("req-claude-1".into(), initial_req);

    // 切入 bypassPermissions 且底层尚处于 pending（当前原生仍为 default）：审批卡立即浮现顶栏待生效原因
    service
        .change(|saved| {
            let cur = saved.conversations.get_mut(&id).unwrap();
            cur.permission_mode = Some("bypassPermissions".into());
            cur.native_control = json!({
                "settings": {
                    "permissionMode": "default",
                    "changes": {
                        "permissionMode": {
                            "requested": "bypassPermissions",
                            "state": "pending"
                        }
                    }
                }
            });
            Ok(())
        })
        .await
        .unwrap();
    service.refresh_pending_approval_hints(&id).await;
    let after_pending = service.requests.lock().await[&id]["req-claude-1"].clone();
    assert_eq!(
        after_pending["params"]["approvalHeaderHint"],
        "当前仍按“手动”执行，待原生可安全切换时自动生效"
    );

    // 用户中途反悔切回 default：审批卡立即清除顶栏待生效提示并恢复原正文说明
    service
        .change(|saved| {
            let cur = saved.conversations.get_mut(&id).unwrap();
            cur.permission_mode = Some("default".into());
            cur.native_control = json!({ "settings": { "permissionMode": "default" } });
            Ok(())
        })
        .await
        .unwrap();
    service.refresh_pending_approval_hints(&id).await;
    let after_reverted = service.requests.lock().await[&id]["req-claude-1"].clone();
    assert!(after_reverted["params"].get("approvalHeaderHint").is_none());
    assert_eq!(
        after_reverted["params"]["approvalDescription"],
        "Command needs approval"
    );

    // 3) 会话处于 pending 待生效态时收到原生快照回报 state: "applied"，必须主动补发 thread/settings/updated（permissionPending: false）
    service
        .change(|saved| {
            let cur = saved.conversations.get_mut(&id).unwrap();
            cur.permission_mode = Some("bypassPermissions".into());
            cur.permission_revision = 3;
            cur.native_control = json!({
                "settings": {
                    "permissionMode": "default",
                    "changes": {
                        "permissionMode": {
                            "requested": "bypassPermissions",
                            "state": "pending"
                        }
                    }
                }
            });
            Ok(())
        })
        .await
        .unwrap();
    while events.try_recv().is_ok() {}

    let applied_frame = json!({
        "type": "snapshot",
        "native_id": c.native_id,
        "clients": {},
        "messages": [],
        "pending": [],
        "requests": {},
        "native_status": { "tempo": "idle" },
        "native_control": {
            "settings": {
                "permissionMode": "bypassPermissions",
                "changes": {
                    "permissionMode": {
                        "requested": "bypassPermissions",
                        "actual": "bypassPermissions",
                        "state": "applied"
                    }
                }
            }
        }
    });
    service
        .apply_shared_snapshot(&id, "gen-perm-settle", &applied_frame, json!({}), false)
        .await
        .unwrap();

    let mut settled_settings_ev = None;
    while let Ok(ev) = events.try_recv() {
        if ev["method"] == "thread/settings/updated" {
            settled_settings_ev = Some(ev);
        }
    }
    let settled = settled_settings_ev
        .expect("Claude 原生权限从 pending 转 applied 后必须主动广播 thread/settings/updated");
    assert_eq!(settled["params"]["threadId"], id);
    assert_eq!(settled["params"]["permissionMode"], "bypassPermissions");
    assert_eq!(settled["params"]["permissionPending"], false);
    assert_eq!(settled["params"]["appliesTo"], "immediate");
}

async fn subscribed_shared_idle_fixture() -> (
    tempfile::TempDir,
    tempfile::TempDir,
    Arc<Claude>,
    Conversation,
    HarnessAuthorization,
    tokio::sync::broadcast::Receiver<Arc<Value>>,
) {
    let (directory, auth_dir, service, mut c, auth, events) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    c.native_status = json!({"tempo": "idle"});
    (directory, auth_dir, service, c, auth, events)
}

#[tokio::test]
async fn claude_pending_permission_settles_on_disconnect_and_startup_recovery() {
    let (directory, _auth_dir, service, mut c, _auth, mut events) =
        subscribed_shared_idle_fixture().await;
    c.permission_mode = Some("bypassPermissions".into());
    c.permission_revision = 4;
    c.native_control = json!({
        "settings": {
            "permissionMode": "default",
            "changes": {
                "permissionMode": {
                    "requested": "bypassPermissions",
                    "state": "pending",
                    "reason": "完全访问需要在空闲时重新启动 Claude 后生效"
                }
            }
        }
    });
    insert_conversation(&service, &c).await;
    let id = c.id.clone();

    // 挂载一条带有 pending 顶栏提示的审批请求，确认断开转正时会同步刷新清除该提示。
    let raw_bash = json!({
        "subtype": "can_use_tool",
        "tool_name": "Bash",
        "input": { "command": "echo hi" },
        "decision_reason": "Command needs approval"
    });
    let pending_req = permission_request_with_context(
        &id,
        "req-disc-1",
        &raw_bash,
        claude_permission_context_from_conversation(&c),
    )
    .unwrap();
    assert_eq!(
        pending_req["params"]["approvalHeaderHint"],
        "当前仍按“手动”执行，待原生可安全切换时自动生效"
    );
    service
        .requests
        .lock()
        .await
        .entry(id.clone())
        .or_default()
        .insert("req-disc-1".into(), pending_req);
    while events.try_recv().is_ok() {}

    service.settle_pending_permission_on_disconnect(&id).await;
    let settled = service.conversation(&id).await.unwrap();
    assert_eq!(
        settled.native_control["settings"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(
        settled.native_control["settings"]["changes"]["permissionMode"]["state"],
        "applied"
    );
    assert!(
        settled.native_control["settings"]["changes"]["permissionMode"]
            .get("reason")
            .is_none()
    );
    let mut settings_ev = None;
    while let Ok(ev) = events.try_recv() {
        if ev["method"] == "thread/settings/updated" {
            settings_ev = Some(ev);
        }
    }
    let settings_ev =
        settings_ev.expect("进程断开结清 pending 权限必须广播 thread/settings/updated");
    assert_eq!(settings_ev["params"]["permissionPending"], false);
    assert_eq!(
        settings_ev["params"]["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
    let refreshed_hint =
        service.requests.lock().await[&id]["req-disc-1"]["params"]["approvalHeaderHint"]
            .as_str()
            .unwrap_or("")
            .to_owned();
    assert_ne!(
        refreshed_hint, "当前仍按“手动”执行，待原生可安全切换时自动生效",
        "断开结清后挂起审批提示必须清除旧待生效提示并刷新为绕过权限下的拦截原因"
    );
    assert_eq!(refreshed_hint, "命中原生安全保护规则，需单次确认");

    // 队列仍非空且 reason == "queued" 时，断开不得误清排队待生效标记。
    mutate_conversation(&service, &id, |cur| {
        cur.queued_messages = vec![json!({"id": "q-1", "text": "旧队列消息"})];
        cur.native_control = json!({
            "settings": {
                "permissionMode": "default",
                "changes": {
                    "permissionMode": {
                        "requested": "bypassPermissions",
                        "state": "pending",
                        "reason": "queued"
                    }
                }
            }
        });
    })
    .await;
    service.settle_pending_permission_on_disconnect(&id).await;
    assert_eq!(
        service.conversation(&id).await.unwrap().native_control["settings"]["changes"]["permissionMode"]
            ["state"],
        "pending"
    );

    // 服务启动恢复：空闲非活跃会话残留 pending 时自动结算（显式模式转 applied，configured 移除过期 pending）。
    mutate_conversation(&service, &id, |cur| {
        cur.queued_messages.clear();
        cur.permission_mode = Some("bypassPermissions".into());
        cur.native_control = json!({
            "settings": {
                "permissionMode": "default",
                "changes": {
                    "permissionMode": {
                        "requested": "bypassPermissions",
                        "state": "pending",
                        "reason": "完全访问需要在空闲时重新启动 Claude 后生效"
                    }
                }
            }
        });
    })
    .await;
    let mut c2 = c.clone();
    c2.id = format!("claude-{}", uuid::Uuid::new_v4());
    c2.native_id = uuid::Uuid::new_v4().to_string();
    c2.permission_mode = Some("configured".into());
    c2.native_control = json!({
        "settings": {
            "permissionMode": "default",
            "changes": {
                "permissionMode": {
                    "requested": "bypassPermissions",
                    "state": "pending",
                    "reason": "restart"
                }
            }
        }
    });
    insert_conversation(&service, &c2).await;
    service.flush().await.unwrap();

    let reopened = Claude::open_for_test(directory.path()).unwrap();
    let r1 = reopened.conversation(&id).await.unwrap();
    assert_eq!(
        r1.native_control["settings"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(
        r1.native_control["settings"]["changes"]["permissionMode"]["state"],
        "applied"
    );
    let r2 = reopened.conversation(&c2.id).await.unwrap();
    assert!(
        r2.native_control["settings"]["changes"]
            .get("permissionMode")
            .is_none(),
        "configured 会话重启恢复后应移除过期的 pending 变更记录"
    );
}

#[tokio::test]
async fn claude_set_permissions_includes_native_settings_and_syncs_after_queue_drains() {
    let (_directory, _auth_dir, service, mut c, auth, mut events) =
        subscribed_shared_idle_fixture().await;
    c.config.executable = format!("/tmp/{}/claude", c.native_id);
    crate::permissions::cache_test_claude_modes(
        &c.config,
        &["default", "acceptEdits", "bypassPermissions", "plan"],
    )
    .await;
    insert_conversation(&service, &c).await;
    let id = c.id.clone();

    let (process, channel, output) = mock_duplex_process("perm-sync-gen", json!({}), 0);
    let calls = Arc::new(Mutex::new(Vec::<Value>::new()));
    spawn_duplex_request_handler(channel, output, Some(calls.clone()), |req| {
        let answer = match req["subtype"].as_str().unwrap_or("") {
            "set_permission_mode" => {
                let mode = req["mode"].as_str().unwrap_or("default");
                json!({
                    "permissionPending": false,
                    "nativeSettings": {
                        "permissionMode": mode,
                        "changes": {
                            "permissionMode": {
                                "requested": mode,
                                "actual": mode,
                                "state": "applied"
                            }
                        }
                    }
                })
            }
            other => panic!("未预期的控制请求：{other}"),
        };
        Ok(answer)
    });
    service.processes.lock().await.insert(id.clone(), process);

    // 1) 常规分支：返回结果与广播均包含 nativeSettings。
    let applied = service
        .set_permissions(&id, "acceptEdits", &auth)
        .await
        .unwrap();
    assert_eq!(applied["permissionPending"], false);
    assert_eq!(applied["nativeSettings"]["permissionMode"], "acceptEdits");
    assert_eq!(
        applied["nativeSettings"]["changes"]["permissionMode"]["state"],
        "applied"
    );

    // 2) 有排队消息时的早退分支：记录 reason=queued 的 pending，保留原 nativeSettings.permissionMode，且不被流式快照冲掉。
    mutate_conversation(&service, &id, |cur| {
        cur.native_status = json!({"tempo": "active"});
        cur.queued_messages = vec![json!({"id": "queued-1", "text": "旧排队消息"})];
    })
    .await;
    calls.lock().await.clear();
    while events.try_recv().is_ok() {}

    let deferred = service
        .set_permissions(&id, "bypassPermissions", &auth)
        .await
        .unwrap();
    assert!(
        calls.lock().await.is_empty(),
        "有排队消息时不得立即改写当前 CLI 权限"
    );
    assert_eq!(deferred["permissionPending"], true);
    assert_eq!(deferred["appliesTo"], "nextTurn");
    assert_eq!(deferred["nativeSettings"]["permissionMode"], "acceptEdits");
    assert_eq!(
        deferred["nativeSettings"]["changes"]["permissionMode"]["state"],
        "pending"
    );
    assert_eq!(
        deferred["nativeSettings"]["changes"]["permissionMode"]["reason"],
        "queued"
    );
    assert_eq!(
        deferred["nativeSettings"]["changes"]["permissionMode"]["requested"],
        "bypassPermissions"
    );

    // 收到运行中普通快照（无 changes.permissionMode）时必须保留 queued pending 标记。
    let running_snapshot = json!({
        "type": "snapshot",
        "native_id": c.native_id,
        "clients": {},
        "messages": [],
        "pending": [{"id": "queued-1", "text": "旧排队消息"}],
        "requests": {},
        "native_status": { "tempo": "active" },
        "native_control": {
            "settings": {
                "permissionMode": "acceptEdits",
                "changes": {}
            }
        }
    });
    service
        .apply_shared_snapshot(&id, "perm-sync-gen", &running_snapshot, json!({}), false)
        .await
        .unwrap();
    assert_eq!(
        service.conversation(&id).await.unwrap().native_control["settings"]["changes"]["permissionMode"]
            ["reason"],
        "queued"
    );

    // 排队期间切回与原生一致的 acceptEdits：立即清除 pending（state == "applied"）。
    let reverted = service
        .set_permissions(&id, "acceptEdits", &auth)
        .await
        .unwrap();
    assert_eq!(reverted["permissionPending"], false);
    assert_eq!(reverted["appliesTo"], "immediate");
    assert_eq!(
        reverted["nativeSettings"]["changes"]["permissionMode"]["state"],
        "applied"
    );

    // 再次切为 bypassPermissions 后清空队列并转空闲：drain_remote_queues 必须主动补偿同步给存活 CLI 并广播。
    let _ = service
        .set_permissions(&id, "bypassPermissions", &auth)
        .await
        .unwrap();
    mutate_conversation(&service, &id, |cur| {
        cur.queued_messages.clear();
        cur.native_status = json!({"tempo": "idle"});
    })
    .await;
    while events.try_recv().is_ok() {}

    service.drain_remote_queues().await;
    let recorded = calls.lock().await.clone();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0]["subtype"], "set_permission_mode");
    assert_eq!(recorded[0]["mode"], "bypassPermissions");

    let synced = service.conversation(&id).await.unwrap();
    assert_eq!(
        synced.native_control["settings"]["permissionMode"],
        "bypassPermissions"
    );
    assert_eq!(
        synced.native_control["settings"]["changes"]["permissionMode"]["state"],
        "applied"
    );
    let mut synced_ev = None;
    while let Ok(ev) = events.try_recv() {
        if ev["method"] == "thread/settings/updated" {
            synced_ev = Some(ev);
        }
    }
    let synced_ev = synced_ev.expect("队列排空空闲同步权限后必须广播 thread/settings/updated");
    assert_eq!(synced_ev["params"]["permissionPending"], false);
    assert_eq!(
        synced_ev["params"]["nativeSettings"]["permissionMode"],
        "bypassPermissions"
    );
}

#[tokio::test]
async fn claude_configured_bypass_default_mode_propagates_to_launch_and_open_in() {
    let (_directory, service, mut c) = fixture();
    c.config.executable = format!("/tmp/{}/claude", c.native_id);
    crate::permissions::cache_test_claude_modes(
        &c.config,
        &["default", "plan", "bypassPermissions"],
    )
    .await;
    *service.test_configured_claude_mode.lock().unwrap() = Some("bypassPermissions".into());

    // 1) permission_mode 为 None 或 Some("configured") 时均解析出实例默认的 bypassPermissions，且不篡改 c.permission_mode。
    for initial in [None, Some("configured".to_owned())] {
        c.permission_mode = initial.clone();
        c.discovered = false;
        c.native_control = Value::Null;
        put_saved_conversation(&service, &c).await;
        assert_eq!(
            service.resolve_launch_permission_mode(&c).await.as_deref(),
            Some("bypassPermissions")
        );
        let (session, _) = service.open_in_session(&c.id, true).await.unwrap().unwrap();
        assert_eq!(
            &session.arguments[2..],
            [
                "--permission-mode",
                "bypassPermissions",
                "--allow-dangerously-skip-permissions",
            ]
        );
        assert_eq!(
            service.conversation(&c.id).await.unwrap().permission_mode,
            initial
        );
    }

    // 2) 外部发现会话已有原生历史权限（如 plan）时，优先尊重原会话历史，不被实例默认 bypassPermissions 提权覆盖。
    c.permission_mode = None;
    c.discovered = true;
    c.native_control = json!({ "settings": { "permissionMode": "plan" } });
    put_saved_conversation(&service, &c).await;
    assert_eq!(
        service.resolve_launch_permission_mode(&c).await.as_deref(),
        Some("plan")
    );
    let (discovered_session, _) = service.open_in_session(&c.id, true).await.unwrap().unwrap();
    assert_eq!(
        &discovered_session.arguments[2..],
        ["--permission-mode", "plan"]
    );
}

#[tokio::test]
async fn claude_send_and_native_command_payload_do_not_overwrite_session_permission_mode() {
    let (_directory, _auth_dir, service, mut c, auth, _events) =
        subscribed_shared_idle_fixture().await;
    c.permission_mode = Some("bypassPermissions".into());
    c.native_control = json!({
        "settings": { "permissionMode": "bypassPermissions" },
        "goal": { "objective": "旧目标", "createdAt": 100, "status": "active" }
    });
    c.config.executable = format!("/tmp/{}/claude", c.native_id);
    crate::permissions::cache_test_claude_modes(&c.config, &["default", "bypassPermissions"]).await;
    insert_conversation(&service, &c).await;
    let id = c.id.clone();

    let init = json!({
        "models": [{
            "value": "test-model",
            "displayName": "Test Model",
            "supportedEffortLevels": ["low"]
        }],
        "commands": [{"name": "compact"}, {"name": "goal"}]
    });
    let (process, channel, output) = mock_duplex_process("send-perm-guard", init, 0);
    spawn_duplex_request_handler(channel, output, None, |req| {
        let answer = match req["subtype"].as_str().unwrap_or("") {
            "shared_sync" | "set_model" | "apply_flag_settings" => json!({}),
            "set_permission_mode" => {
                let mode = req["mode"].as_str().unwrap_or("default");
                json!({ "nativeSettings": { "permissionMode": mode } })
            }
            "shared_send" => json!({ "deferred": false }),
            "shared_native_command" => json!({
                "nativeCommand": {
                    "id": req["id"],
                    "name": req["name"],
                    "state": "pending"
                }
            }),
            other => panic!("未预期的控制请求：{other}"),
        };
        Ok(answer)
    });
    service
        .processes
        .lock()
        .await
        .insert(id.clone(), process.clone());

    // 1) Send 请求载荷携带旧 permissionMode 时，不得反写覆盖会话已设的 bypassPermissions。
    service
        .command(
            "send",
            &json!({
                "threadId": id,
                "prompt": "继续执行",
                "permissionMode": "default"
            }),
            &auth,
        )
        .await
        .unwrap();
    assert_eq!(
        service
            .conversation(&id)
            .await
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("bypassPermissions")
    );

    // 2) execute_native_command（compact / updateGoal）携带旧 permissionMode 时，同样不得覆盖会话权限。
    let mut current = service.conversation(&id).await.unwrap();
    let _ = service
        .execute_native_command(
            &mut current,
            &process,
            "updateGoal",
            &json!({
                "threadId": id,
                "operation": "edit",
                "objective": "新目标",
                "expectedObjective": "旧目标",
                "expectedCreatedAt": 100,
                "expectedStatus": "active",
                "permissionMode": "default"
            }),
            &auth,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        current.permission_mode.as_deref(),
        Some("bypassPermissions")
    );
    assert_eq!(
        service
            .conversation(&id)
            .await
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("bypassPermissions")
    );
}

#[tokio::test]
async fn claude_streaming_push_contract_preserves_ids_isolates_item_and_grows_monotonically() {
    use tokio::io::AsyncWriteExt;

    struct StreamContractBackend {
        native_id: String,
        initial_snapshot: Value,
        cli_rx: Mutex<Option<mpsc::UnboundedReceiver<Value>>>,
        reader_rx: Mutex<Option<mpsc::UnboundedReceiver<Value>>>,
    }

    fn spawn_mock_json_duplex(
        mut frame_rx: mpsc::UnboundedReceiver<Value>,
        initial_greeting: Option<Value>,
        on_initialize: Option<Value>,
    ) -> sdk::Io {
        let (writer, peer_in) = tokio::io::duplex(1 << 20);
        let (mut peer_out, reader) = tokio::io::duplex(1 << 20);
        tokio::spawn(async move {
            if let Some(greeting) = initial_greeting {
                let _ = peer_out.write_all(format!("{greeting}\n").as_bytes()).await;
                let _ = peer_out.flush().await;
            }
            let mut lines = BufReader::new(peer_in).lines();
            loop {
                tokio::select! {
                    line = lines.next_line() => {
                        let Ok(Some(text)) = line else { break };
                        let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
                        if frame["type"] == "control_request"
                            && let Some(req_id) = frame["request_id"].as_str()
                        {
                            if frame["request"]["subtype"] == "initialize"
                                && let Some(init_frame) = &on_initialize
                            {
                                let _ = peer_out
                                    .write_all(format!("{init_frame}\n").as_bytes())
                                    .await;
                            }
                            let resp = json!({
                                "type": "control_response",
                                "response": { "subtype": "success", "request_id": req_id, "response": {} }
                            });
                            let _ = peer_out.write_all(format!("{resp}\n").as_bytes()).await;
                            let _ = peer_out.flush().await;
                        }
                    }
                    maybe_frame = frame_rx.recv() => {
                        let Some(frame) = maybe_frame else { break };
                        if peer_out
                            .write_all(format!("{frame}\n").as_bytes())
                            .await
                            .is_err()
                            || peer_out.flush().await.is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });
        sdk::Io {
            writer: Box::new(writer),
            reader: Box::new(reader),
            stderr: None,
            guard: Box::new(()),
        }
    }

    #[async_trait::async_trait]
    impl sdk::Backend for StreamContractBackend {
        async fn spawn_cli(&self, _spec: &sdk::CliSpec) -> anyhow::Result<sdk::Io> {
            let cli_rx = self
                .cli_rx
                .lock()
                .await
                .take()
                .expect("CLI 帧接收端只消费一次");
            Ok(spawn_mock_json_duplex(
                cli_rx,
                Some(json!({"type":"host_hello","pid":1,"state":"idle"})),
                None,
            ))
        }

        async fn spawn_reader(
            &self,
            _native_id: &str,
            _last_offset: u64,
            _last_inode: u64,
        ) -> anyhow::Result<sdk::ReaderTransport> {
            let reader_rx = self
                .reader_rx
                .lock()
                .await
                .take()
                .expect("读取器帧接收端只消费一次");
            let _native_id = self.native_id.clone();
            Ok(sdk::ReaderTransport::Pipe(spawn_mock_json_duplex(
                reader_rx,
                None,
                Some(self.initial_snapshot.clone()),
            )))
        }
    }

    let (_dir, _auth_dir, service, mut c, _auth, mut rx) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;

    let generation = "claude-stream-contract";
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), mock_passive_process(generation));

    let base_messages = vec![
        json!({"type":"user","uuid":"native-u1","timestampMs":1000,"message":{"content":"先跑命令再分两段作答"}}),
        json!({"type":"assistant","uuid":"step-call","timestampMs":1100,"message":{"id":"msg_step","content":[
            {"type":"tool_use","id":"step-1","name":"Bash","input":{"command":"rg -n test"}}
        ]}}),
        json!({"type":"user","uuid":"step-result","timestampMs":1200,"message":{"content":[
            {"type":"tool_result","tool_use_id":"step-1","content":"step-1-tool-output"}
        ]}}),
    ];
    let initial_snapshot = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "job_id": "",
        "native_status": { "tempo": "active" },
        "messages": base_messages,
        "history_head": "head-1",
        "retired_usage": [],
        "clients": { "native-u1": "web-turn-1" },
        "pending": [],
        "requests": {},
        "updated_at": 1200,
        "context_configuration": {},
        "native_control": { "settings": {}, "commands": [] }
    });

    let (cli_tx, cli_rx) = mpsc::unbounded_channel();
    let (reader_tx, reader_rx) = mpsc::unbounded_channel();
    let backend = Arc::new(StreamContractBackend {
        native_id: c.native_id.clone(),
        initial_snapshot: initial_snapshot.clone(),
        cli_rx: Mutex::new(Some(cli_rx)),
        reader_rx: Mutex::new(Some(reader_rx)),
    });
    let (mut peer_writer, peer_reader) =
        sdk::connect_with(backend, &c.native_id, true, Duration::from_secs(60));

    let (init_tx, init_rx) = oneshot::channel::<Value>();
    let init_tx = Arc::new(Mutex::new(Some(init_tx)));
    let ingest_service = service.clone();
    let ingest_id = c.id.clone();
    let init_tx_reader = init_tx.clone();
    let pump = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_reader).lines();
        while let Ok(Some(text)) = lines.next_line().await {
            let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if frame["type"] == "control_response" {
                if let Some(tx) = init_tx_reader.lock().await.take() {
                    let _ = tx.send(frame);
                }
                continue;
            }
            ingest_service
                .ingest(&ingest_id, generation, frame)
                .await
                .unwrap();
        }
    });

    let init_req = json!({
        "type": "control_request",
        "request_id": "init-1",
        "request": {
            "subtype": "initialize",
            "eager_cli": true,
            "catalog": { "permissionModes": ["default"] }
        }
    });
    peer_writer
        .write_all(format!("{init_req}\n").as_bytes())
        .await
        .unwrap();
    peer_writer.flush().await.unwrap();
    let init_resp = tokio::time::timeout(Duration::from_secs(5), init_rx)
        .await
        .expect("初始化应及时返回")
        .unwrap();
    assert_eq!(init_resp["response"]["subtype"], "success");

    // 喂入 CLI 状态：本轮正在执行，绑定用户消息 native-u1。
    cli_tx
        .send(json!({"type":"system","subtype":"session_state_changed","state":"running"}))
        .unwrap();
    cli_tx
        .send(json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["native-u1"]}))
        .unwrap();

    let wait_active_turn = async |expected_turn_id: &str| {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(conv) = service.conversation(&c.id).await
                    && conv
                        .turns
                        .last()
                        .is_some_and(|t| t["id"] == expected_turn_id && t["status"] == "inProgress")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("活跃轮次 {expected_turn_id} 应进入进行中状态"));
    };

    // 等初始快照落入内存（含 step-1 工具步骤），再开始收集出字阶段的事件。
    wait_active_turn("web-turn-1").await;
    while rx.try_recv().is_ok() {}

    // 模拟真实 Claude CLI 帧序列：先思考（block 0），再写两段正文（block 1、block 2）。
    async fn recv_until_item_updated(
        rx: &mut tokio::sync::broadcast::Receiver<Arc<Value>>,
        collected: &mut Vec<Value>,
        expected_turn_id: &str,
        expected_item_id: &str,
        expected_text: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let ev = rx.recv().await.expect("广播通道不应提前关闭或滞后丢帧");
                let matched = ev["method"] == "item/updated"
                    && ev["params"]["turnId"] == expected_turn_id
                    && ev["params"]["item"]["id"] == expected_item_id
                    && ev["params"]["item"]["text"] == expected_text;
                collected.push(Arc::unwrap_or_clone(ev));
                if matched {
                    break;
                }
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "等待流式 item/updated 超时：turn={expected_turn_id} item={expected_item_id} text={expected_text}，已收事件：{collected:?}"
            )
        });
    }

    let mut streaming_events = Vec::new();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_01"}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先分析步骤输出"}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_stop","index":0}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"assistant","message":{"id":"msg_01","content":[{"type":"thinking","thinking":"先分析步骤输出"}]}}))
        .unwrap();

    // 第一段正文（block 1）：每次 delta 发送后按广播事件阻塞等到对应 item/updated 到达再发下一条，
    // 彻底消除对 PREVIEW_INTERVAL（120ms）的硬编码 sleep 与 try_recv 竞态。
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"第一段"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut streaming_events,
        "web-turn-1",
        "msg_01-1",
        "第一段",
    )
    .await;
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"完整说明"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut streaming_events,
        "web-turn-1",
        "msg_01-1",
        "第一段完整说明",
    )
    .await;
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_stop","index":1}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"assistant","message":{"id":"msg_01","content":[{"type":"text","text":"第一段完整说明"}]}}))
        .unwrap();

    // 第二段正文（block 2）：分两次 delta 到达，同样独立成条、不与第一段拼接。
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"第二段"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut streaming_events,
        "web-turn-1",
        "msg_01-2",
        "第二段",
    )
    .await;
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"最终结论"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut streaming_events,
        "web-turn-1",
        "msg_01-2",
        "第二段最终结论",
    )
    .await;
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_stop","index":2}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"assistant","message":{"id":"msg_01","content":[{"type":"text","text":"第二段最终结论"}]}}))
        .unwrap();

    // 顺带收入当下已到达通道的伴随事件，用于下方检验“出字阶段不含 preview=true 整轮快照”。
    while let Ok(ev) = rx.try_recv() {
        streaming_events.push(Arc::unwrap_or_clone(ev));
    }

    // 本轮结束：CLI 发出 result + idle，读取器发出带 apiBlockIndex 的正式落盘快照。
    cli_tx
        .send(json!({"type":"result","subtype":"success","is_error":false}))
        .unwrap();
    cli_tx
        .send(json!({"type":"system","subtype":"session_state_changed","state":"idle"}))
        .unwrap();
    let mut final_messages = base_messages;
    final_messages.extend([
        json!({"type":"assistant","uuid":"a-think","apiBlockIndex":0,"timestampMs":1300,"message":{"id":"msg_01","content":[{"type":"thinking","thinking":"先分析步骤输出"}]}}),
        json!({"type":"assistant","uuid":"a-text-1","apiBlockIndex":1,"timestampMs":1400,"message":{"id":"msg_01","content":[{"type":"text","text":"第一段完整说明"}]}}),
        json!({"type":"assistant","uuid":"a-text-2","apiBlockIndex":2,"timestampMs":1500,"message":{"id":"msg_01","stop_reason":"end_turn","content":[{"type":"text","text":"第二段最终结论"}]}}),
        json!({"type":"system","uuid":"done-1","subtype":"turn_duration","timestampMs":1600,"durationMs":600}),
    ]);
    let mut final_snapshot = initial_snapshot.clone();
    final_snapshot["native_status"] = json!({"tempo": "idle"});
    final_snapshot["messages"] = Value::Array(final_messages.clone());
    final_snapshot["updated_at"] = json!(1600);
    reader_tx.send(final_snapshot).unwrap();

    let final_event = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let ev = rx.recv().await.unwrap();
            if ev["method"] == "claude/history/updated" && ev["params"]["completed"] == true {
                return ev;
            }
        }
    })
    .await
    .expect("应收到最终完成的 claude/history/updated 快照");

    // 复核 R2 & #4 端到端验证：执行中被吸收的引导（queued_command，行 uuid != source_uuid）
    // 流式出字必须按 source_uuid 解析并归属到引导轮次 web-steer-2，且流式期间 historyFingerprint 计入进行中条目。
    let mut steer_messages = final_messages;
    steer_messages.push(json!({
        "type": "user",
        "uuid": "att-steer-u2",
        "timestampMs": 1700,
        "attachment": { "type": "queued_command", "source_uuid": "steer-src-u2" },
        "message": { "content": "请补充一句总结" }
    }));
    let mut steer_snapshot = initial_snapshot;
    steer_snapshot["native_status"] = json!({"tempo": "active"});
    steer_snapshot["messages"] = Value::Array(steer_messages);
    steer_snapshot["clients"] = json!({"native-u1": "web-turn-1", "att-steer-u2": "web-steer-2"});
    steer_snapshot["updated_at"] = json!(1700);
    reader_tx.send(steer_snapshot).unwrap();
    cli_tx
        .send(json!({"type":"system","subtype":"session_state_changed","state":"running"}))
        .unwrap();
    cli_tx
        .send(json!({"type":"system","subtype":"status","status":"requesting","user_message_uuids":["native-u1","steer-src-u2"]}))
        .unwrap();
    wait_active_turn("web-steer-2").await;
    while rx.try_recv().is_ok() {}
    let mut steer_events = Vec::new();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_steer"}}}))
        .unwrap();
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"引导回复"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut steer_events,
        "web-steer-2",
        "msg_steer-0",
        "引导回复",
    )
    .await;
    cli_tx
        .send(json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"完成"}}}))
        .unwrap();
    recv_until_item_updated(
        &mut rx,
        &mut steer_events,
        "web-steer-2",
        "msg_steer-0",
        "引导回复完成",
    )
    .await;
    while let Ok(ev) = rx.try_recv() {
        steer_events.push(Arc::unwrap_or_clone(ev));
    }
    let steer_updates: Vec<_> = steer_events
        .into_iter()
        .filter(|ev| ev["method"] == "item/updated" && ev["params"]["turnId"] == "web-steer-2")
        .collect();
    assert_eq!(
        steer_updates
            .iter()
            .map(|ev| (
                ev["params"]["item"]["id"].as_str().unwrap().to_owned(),
                ev["params"]["item"]["text"].as_str().unwrap().to_owned(),
            ))
            .collect::<Vec<_>>(),
        vec![
            ("msg_steer-0".to_owned(), "引导回复".to_owned()),
            ("msg_steer-0".to_owned(), "引导回复完成".to_owned()),
        ],
        "被吸收的 queued_command 引导后必须继续按附件行 UUID 推送流式 item/updated"
    );
    let detail = service.detail_authorized(&c.id, None).await.unwrap();
    assert_eq!(
        detail["thread"]["historyFingerprint"]["latestItemId"], "msg_steer-0",
        "流式输出中 historyFingerprint 末条应为实时 live_preview 正式编号"
    );
    assert_eq!(
        detail["thread"]["historyFingerprint"]["incompleteItemCount"], 2,
        "流式输出中 historyFingerprint 应同步计入 userMessage 与实时 live_preview（共 2 项），与前端口径一致"
    );

    drop(peer_writer);
    drop(cli_tx);
    drop(reader_tx);
    let _ = tokio::time::timeout(Duration::from_secs(2), pump).await;

    // 断言 ②：出字阶段的事件只含单条 item/updated，不含整轮 claude/history/updated 或其他过程步骤。
    assert!(
        !streaming_events.is_empty(),
        "出字阶段必须产生实时正文推送事件"
    );
    assert!(
        streaming_events
            .iter()
            .all(|ev| ev["method"] != "claude/history/updated" || ev["params"]["preview"] != true),
        "出字阶段不得再发送 preview=true 的整轮 claude/history/updated：{streaming_events:?}"
    );
    let text_updates: Vec<_> = streaming_events
        .iter()
        .filter(|ev| ev["method"] == "item/updated")
        .collect();
    assert!(
        text_updates.len() >= 4,
        "两段正文各有两次增量，至少应收到 4 次 item/updated，实际为：{}，全部事件：{streaming_events:?}",
        text_updates.len()
    );
    for ev in &text_updates {
        let params = &ev["params"];
        assert_eq!(params["threadId"], c.id);
        assert_eq!(params["turnId"], "web-turn-1");
        assert!(params.get("turns").is_none(), "出字事件不得携带整轮 turns");
        assert!(
            params.get("items").is_none(),
            "出字事件不得携带其他条目数组"
        );
        assert!(
            !ev.to_string().contains("step-1"),
            "出字事件不得携带过程步骤 step-1：{ev}"
        );
        assert_eq!(params["item"]["type"], "agentMessage");
    }

    // 断言 ① 与 ③：两段正文从第一个字到写完都使用正式编号 msg_01-1 / msg_01-2，且各自文字只增不减。
    let mut seen_by_id: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for ev in &text_updates {
        let id = ev["params"]["item"]["id"]
            .as_str()
            .expect("item.id 应为字符串")
            .to_owned();
        let text = ev["params"]["item"]["text"]
            .as_str()
            .expect("item.text 应为字符串")
            .to_owned();
        seen_by_id.entry(id).or_default().push(text);
    }
    let final_items = final_event["params"]["turns"][0]["items"]
        .as_array()
        .expect("最终快照应包含 items");
    let final_texts: BTreeMap<String, String> = final_items
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .map(|item| {
            (
                item["id"].as_str().unwrap().to_owned(),
                item["text"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        final_texts,
        BTreeMap::from([
            ("msg_01-1".to_owned(), "第一段完整说明".to_owned()),
            ("msg_01-2".to_owned(), "第二段最终结论".to_owned()),
        ]),
        "最终正式快照应有独立的两段正文"
    );
    assert_eq!(
        seen_by_id.keys().cloned().collect::<Vec<_>>(),
        vec!["msg_01-1".to_owned(), "msg_01-2".to_owned()],
        "流式出字必须从第一个字起就与最终正式条目编号一一对应"
    );
    for (id, expected_final) in &final_texts {
        let seq = &seen_by_id[id];
        assert!(seq.len() >= 2, "{id} 应收到多次增量推送：{seq:?}");
        for pair in seq.windows(2) {
            assert!(
                pair[1].starts_with(&pair[0]) && pair[1].len() > pair[0].len(),
                "{id} 文字必须只增不减：{seq:?}"
            );
        }
        assert_eq!(
            seq.last().unwrap(),
            expected_final,
            "{id} 最终流式正文应与正式落盘正文一致"
        );
    }
}

// ---- 阶段 0.6（0.6-2 / 0.6-3 / 0.6-6 / F5～F7）：Claude 发送与引导整条链路测试 ----

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum MockAttachOutcome {
    Alive,
    HostExit,
    HostError,
    Disconnect,
}

#[derive(Default)]
struct SteeringMockState {
    /// 发给假 CLI 的所有帧日志（含 user / control_request 等），用于验证调用顺序与次数。
    cli_frames: Vec<Value>,
    /// 指定哪些 native_uuid 尚未被 CLI 消费，收到 `cancel_async_message` 时返回 `cancelled: true`。
    cancellable_uuids: std::collections::HashSet<String>,
    /// 读取器当前持有的原生 JSONL 消息行（`messages`）。
    native_messages: Vec<Value>,
    /// 读取器当前的 `clients` 映射（`row_uuid -> client_id`）。
    native_clients: serde_json::Map<String, Value>,
    /// 读取器当前 `pending` 意图列表。
    pending_intents: Vec<Value>,
    /// 读取器是否处于存活连接中（供单测在 `cancel_async_message` 前主动断开 CLI）。
    cli_exit_tx: Option<oneshot::Sender<()>>,
    /// 假读取器主动向 peer 推送新快照的通道。
    reader_push_tx: Option<mpsc::UnboundedSender<Value>>,
    /// 假 CLI 主动向 peer 推送帧的通道。
    cli_push_tx: Option<mpsc::UnboundedSender<Value>>,
    /// `shared_sync` 第 N 次触发时自动向 `native_messages` 追加延迟落盘行（模拟记录晚 1 秒写入）。
    delayed_on_sync: Option<(usize, Value, Option<(String, String)>)>,
    sync_count: usize,
    /// `attach_only` 请求依次返回的假宿主响应队列；为空时按 `host_exited` 决定回 `HostExit` 还是 `Alive`。
    attach_script: std::collections::VecDeque<MockAttachOutcome>,
    /// 记录收到的 `attach_only` 探测次数。
    attach_attempts: usize,
    /// CLI 触发 `host_exit` 后置为 true，使后续 `attach_only` 如实返回无宿主 `host_exit`。
    host_exited: bool,
    /// 收到 `interrupt` 时额外推一条 `result(is_error: true)` 诊断帧（供 T7 验证）。
    interrupt_error_result: Option<String>,
    /// 指定 `message_uuid` 收到 `cancel_async_message` 时等待门控放行再返回 `cancelled: true`（供 T10 并发撤回验证）。
    gated_cancels: HashMap<String, tokio::sync::watch::Receiver<bool>>,
    /// 收到 `interrupt` 时立即放行的门控发送端列表（供 T10 确定性释放晚到撤回回执）。
    on_interrupt_release: Vec<tokio::sync::watch::Sender<bool>>,
    /// CLI 入站帧顺序消费屏障：对端拒绝 `test-cli-barrier-*` 控制请求时立即唤醒，证明先前推入 `cli_push_tx` 的帧均已被消费。
    cli_barrier_waiters: HashMap<String, oneshot::Sender<()>>,
    cli_barrier_seq: u64,
    /// 指定 `message_uuid` 首次收到 `cancel_async_message` 时返回控制错误（模拟 Uncertain），第二次起走正常逻辑（供 R2 验证）。
    fail_first_cancel_once: std::collections::HashSet<String>,
    /// 撤回请求完成后立刻断开 CLI 通道（不发 `host_exit`，供 T10 中断失败场景验证）。
    disconnect_after_cancel: bool,
    /// 假 CLI 收到 `interrupt` 的时刻。
    interrupt_seen_at: Option<Instant>,
    /// 假 CLI 立即断开当前连接（不发 `host_exit`）的通道。
    cli_drop_tx: Option<oneshot::Sender<()>>,
}

struct SteeringChainBackend {
    native_id: String,
    state: Arc<std::sync::Mutex<SteeringMockState>>,
}

fn build_steering_snapshot(native_id: &str, state: &SteeringMockState) -> Value {
    json!({
        "type": "shared_snapshot",
        "native_id": native_id,
        "job_id": "",
        "native_status": { "tempo": "active" },
        "messages": state.native_messages,
        "history_head": format!("head-{}", state.native_messages.len()),
        "retired_usage": [],
        "clients": Value::Object(state.native_clients.clone()),
        "pending": state.pending_intents,
        "requests": {},
        "updated_at": now_ms(),
        "context_configuration": {},
        "native_control": { "settings": {}, "commands": [] }
    })
}

fn steering_duplex_io(writer: tokio::io::DuplexStream, reader: tokio::io::DuplexStream) -> sdk::Io {
    sdk::Io {
        writer: Box::new(writer),
        reader: Box::new(reader),
        stderr: None,
        guard: Box::new(()),
    }
}

async fn write_steering_frame(out: &mut tokio::io::DuplexStream, frame: &Value) {
    use tokio::io::AsyncWriteExt;
    let _ = out.write_all(format!("{frame}\n").as_bytes()).await;
}

impl SteeringChainBackend {
    fn build_snapshot(&self, state: &SteeringMockState) -> Value {
        build_steering_snapshot(&self.native_id, state)
    }
}

fn mock_ctrl_ok(req_id: &Value, response: Value) -> Value {
    json!({"type":"control_response","response":{"subtype":"success","request_id":req_id,"response":response}})
}

fn spawn_steering_io_loop<F>(
    initial_frames: Vec<Value>,
    mut exit_rx: Option<oneshot::Receiver<()>>,
    mut drop_rx: Option<oneshot::Receiver<()>>,
    mut push_rx: mpsc::UnboundedReceiver<Value>,
    mut handler: F,
) -> sdk::Io
where
    F: FnMut(Value) -> Vec<Value> + Send + 'static,
{
    let (writer, peer_in) = tokio::io::duplex(1 << 20);
    let (mut peer_out, reader) = tokio::io::duplex(1 << 20);
    tokio::spawn(async move {
        for frame in &initial_frames {
            write_steering_frame(&mut peer_out, frame).await;
        }
        let mut lines = BufReader::new(peer_in).lines();
        loop {
            let exit_fut = async {
                if let Some(rx) = exit_rx.as_mut() {
                    let _ = rx.await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            let drop_fut = async {
                if let Some(rx) = drop_rx.as_mut() {
                    let _ = rx.await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            tokio::select! {
                _ = exit_fut => {
                    write_steering_frame(
                        &mut peer_out,
                        &json!({"type":"host_exit","code":0,"error":"","stderr":""}),
                    ).await;
                    break;
                }
                _ = drop_fut => {
                    break;
                }
                Some(pushed) = push_rx.recv() => {
                    write_steering_frame(&mut peer_out, &pushed).await;
                }
                next = lines.next_line() => {
                    let Ok(Some(text)) = next else { break; };
                    let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue; };
                    for reply in &handler(frame) {
                        write_steering_frame(&mut peer_out, reply).await;
                    }
                    if drop_rx.as_mut().is_some_and(|rx| rx.try_recv().is_ok()) {
                        break;
                    }
                }
            }
        }
    });
    steering_duplex_io(writer, reader)
}

#[async_trait::async_trait]
impl sdk::Backend for SteeringChainBackend {
    async fn spawn_cli(&self, spec: &sdk::CliSpec) -> anyhow::Result<sdk::Io> {
        let state = self.state.clone();
        if spec.attach_only {
            let outcome = {
                let mut st = state.lock().unwrap();
                st.attach_attempts += 1;
                st.attach_script.pop_front().unwrap_or(if st.host_exited {
                    MockAttachOutcome::HostExit
                } else {
                    MockAttachOutcome::Alive
                })
            };
            let spawn_single_frame_io = |frame: Value| {
                let (writer, _peer_in) = tokio::io::duplex(4096);
                let (mut peer_out, reader) = tokio::io::duplex(4096);
                tokio::spawn(async move {
                    write_steering_frame(&mut peer_out, &frame).await;
                });
                steering_duplex_io(writer, reader)
            };
            match outcome {
                MockAttachOutcome::HostExit => {
                    return Ok(spawn_single_frame_io(
                        json!({"type":"host_exit","code":null,"error":"none","stderr":""}),
                    ));
                }
                MockAttachOutcome::HostError => {
                    return Ok(spawn_single_frame_io(
                        json!({"type":"host_error","code":"busy","message":"宿主暂不可接入"}),
                    ));
                }
                MockAttachOutcome::Disconnect => {
                    let (writer, peer_in) = tokio::io::duplex(4096);
                    let (peer_out, reader) = tokio::io::duplex(4096);
                    drop((peer_in, peer_out));
                    return Ok(steering_duplex_io(writer, reader));
                }
                MockAttachOutcome::Alive => {}
            }
        }
        let (exit_tx, exit_rx) = oneshot::channel();
        let (drop_tx, drop_rx) = oneshot::channel();
        let (push_tx, push_rx) = mpsc::unbounded_channel::<Value>();
        {
            let mut st = state.lock().unwrap();
            st.cli_exit_tx = Some(exit_tx);
            st.cli_drop_tx = Some(drop_tx);
            st.cli_push_tx = Some(push_tx);
        }
        let state_for_exit = state.clone();
        let (wrapped_exit_tx, wrapped_exit_rx) = oneshot::channel();
        tokio::spawn(async move {
            if exit_rx.await.is_ok() {
                state_for_exit.lock().unwrap().host_exited = true;
                let _ = wrapped_exit_tx.send(());
            }
        });
        Ok(spawn_steering_io_loop(
            vec![
                json!({"type":"host_hello","pid":1,"state":"running"}),
                json!({"type":"system","subtype":"session_state_changed","state":"running"}),
            ],
            Some(wrapped_exit_rx),
            Some(drop_rx),
            push_rx,
            move |frame| {
                let mut st = state.lock().unwrap();
                if frame["type"] == "control_response"
                    && let Some(req_id) = frame["response"]["request_id"].as_str()
                    && let Some(tx) = st.cli_barrier_waiters.remove(req_id)
                {
                    let _ = tx.send(());
                    return Vec::new();
                }
                st.cli_frames.push(frame.clone());
                let mut replies = Vec::new();
                match frame["type"].as_str() {
                    Some("control_request") => {
                        let req_id = &frame["request_id"];
                        let req = &frame["request"];
                        match req["subtype"].as_str().unwrap_or("") {
                            "initialize" => replies.push(mock_ctrl_ok(
                                req_id,
                                json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]}],"commands":[]}),
                            )),
                            "cancel_async_message" => {
                                let uuid = req["message_uuid"].as_str().unwrap_or("").to_owned();
                                if st.fail_first_cancel_once.remove(&uuid) {
                                    replies.push(json!({
                                        "type": "control_response",
                                        "response": {
                                            "subtype": "error",
                                            "request_id": req_id,
                                            "error": "transient_cancel_error"
                                        }
                                    }));
                                } else if let Some(mut gate_rx) = st.gated_cancels.remove(&uuid) {
                                    let cancelled = st.cancellable_uuids.remove(&uuid);
                                    let push_tx = st.cli_push_tx.clone();
                                    let req_id_owned = req_id.clone();
                                    tokio::spawn(async move {
                                        // 挂起直到 interrupt 主动放行（5s 仅作防死锁上限，确保 1s 预算内绝不提前返回）。
                                        let _ = tokio::time::timeout(
                                            Duration::from_secs(5),
                                            gate_rx.wait_for(|&released| released),
                                        )
                                        .await;
                                        if let Some(tx) = push_tx {
                                            if cancelled {
                                                let _ = tx.send(json!({"type":"command_lifecycle","command_uuid":uuid,"state":"cancelled"}));
                                            }
                                            let _ = tx.send(mock_ctrl_ok(
                                                &req_id_owned,
                                                json!({"cancelled": cancelled, "message_uuid": uuid}),
                                            ));
                                        }
                                    });
                                } else {
                                    let cancelled = st.cancellable_uuids.remove(&uuid);
                                    if cancelled {
                                        replies.push(json!({"type":"command_lifecycle","command_uuid":uuid,"state":"cancelled"}));
                                    }
                                    replies.push(mock_ctrl_ok(
                                        req_id,
                                        json!({"cancelled": cancelled, "message_uuid": uuid}),
                                    ));
                                    if st.disconnect_after_cancel {
                                        st.disconnect_after_cancel = false;
                                        if let Some(tx) = st.cli_drop_tx.take() {
                                            let _ = tx.send(());
                                        }
                                    }
                                }
                            }
                            "interrupt" => {
                                st.interrupt_seen_at = Some(Instant::now());
                                for tx in st.on_interrupt_release.drain(..) {
                                    let _ = tx.send(true);
                                }
                                replies.push(mock_ctrl_ok(req_id, json!({})));
                                if let Some(err_msg) = st.interrupt_error_result.take() {
                                    replies.push(json!({
                                        "type": "result",
                                        "subtype": "error_during_execution",
                                        "is_error": true,
                                        "result": err_msg
                                    }));
                                }
                                replies.push(json!({"type":"system","subtype":"session_state_changed","state":"idle"}));
                            }
                            _ => replies.push(mock_ctrl_ok(req_id, json!({}))),
                        }
                    }
                    Some("user") => {
                        replies.push(json!({"type":"command_lifecycle","command_uuid":frame["uuid"],"state":"queued"}));
                    }
                    _ => {}
                }
                replies
            },
        ))
    }

    async fn spawn_reader(
        &self,
        _native_id: &str,
        _last_offset: u64,
        _last_inode: u64,
    ) -> anyhow::Result<sdk::ReaderTransport> {
        let state = self.state.clone();
        let backend_native = self.native_id.clone();
        let (push_tx, push_rx) = mpsc::unbounded_channel::<Value>();
        state.lock().unwrap().reader_push_tx = Some(push_tx);
        Ok(sdk::ReaderTransport::Pipe(spawn_steering_io_loop(
            Vec::new(),
            None,
            None,
            push_rx,
            move |frame| {
                let req_id = &frame["request_id"];
                let req = &frame["request"];
                let mut out = Vec::new();
                let mut st = state.lock().unwrap();
                match req["subtype"].as_str().unwrap_or("") {
                    "initialize" => {
                        out.push(build_steering_snapshot(&backend_native, &st));
                        out.push(mock_ctrl_ok(req_id, json!({"contextConfiguration":{}})));
                    }
                    "shared_sync" => {
                        st.sync_count += 1;
                        let trigger = st
                            .delayed_on_sync
                            .as_ref()
                            .is_some_and(|(at, _, _)| st.sync_count >= *at);
                        if trigger && let Some((_, row, client_map)) = st.delayed_on_sync.take() {
                            st.native_messages.push(row);
                            if let Some((row_uuid, cid)) = client_map {
                                st.native_clients.insert(row_uuid, json!(cid));
                                st.pending_intents
                                    .retain(|p| p["clientUserMessageId"] != cid);
                            }
                        }
                        out.push(build_steering_snapshot(&backend_native, &st));
                        out.push(mock_ctrl_ok(req_id, json!({})));
                    }
                    "sdk_prepare" => {
                        let text = req["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|p| p["text"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n");
                        let intent = json!({
                            "id": req["client_id"],
                            "clientUserMessageId": req["client_id"],
                            "text": text,
                            "content": req["content"],
                            "_nativeText": text,
                            "_nativeUuid": req["uuid"],
                            "deliveryConfirmed": false
                        });
                        st.pending_intents.push(intent.clone());
                        out.push(json!({"type":"shared_delivery_intent","intent":intent}));
                        out.push(mock_ctrl_ok(req_id, json!({"text":text})));
                    }
                    "sdk_delivered" => {
                        let target = req["uuid"].as_str().unwrap_or("");
                        for p in &mut st.pending_intents {
                            if p["_nativeUuid"] == target {
                                p["deliveryConfirmed"] = json!(true);
                            }
                        }
                        out.push(build_steering_snapshot(&backend_native, &st));
                        out.push(mock_ctrl_ok(req_id, json!({})));
                    }
                    "sdk_abandon" => {
                        let target = req["uuid"].as_str().unwrap_or("");
                        st.pending_intents.retain(|p| p["_nativeUuid"] != target);
                        out.push(build_steering_snapshot(&backend_native, &st));
                        out.push(mock_ctrl_ok(req_id, json!({})));
                    }
                    _ => out.push(mock_ctrl_ok(req_id, json!({}))),
                }
                out
            },
        )))
    }
}

struct SteeringChainHarness {
    _dir: tempfile::TempDir,
    _auth_dir: tempfile::TempDir,
    service: Arc<Claude>,
    c: Conversation,
    auth: HarnessAuthorization,
    events: tokio::sync::broadcast::Receiver<Arc<Value>>,
    state: Arc<std::sync::Mutex<SteeringMockState>>,
    backend: Arc<SteeringChainBackend>,
}

impl SteeringChainHarness {
    async fn new() -> Self {
        let (_dir, _auth_dir, service, mut c, auth, events) = subscribed_fixture().await;
        // 注入短复核间隔（25ms），不改生产 1 秒默认值也不新增 cfg(test) 分叉。
        service
            .steering_recheck_interval_ms
            .store(25, Ordering::Release);
        *service.test_running_wsl.lock().unwrap() = Some(vec![TEST_WSL_DISTRIBUTION.into()]);
        c.shared = true;
        c.native_status = json!({"tempo": "active", "state": "working", "sessionAlive": true});
        c.turns.clear();
        insert_conversation(&service, &c).await;

        let state = Arc::new(std::sync::Mutex::new(SteeringMockState {
            native_messages: vec![json!({
                "type": "user",
                "uuid": "native-u1",
                "timestampMs": now_ms().saturating_sub(30_000),
                "message": { "content": "首条正在执行的提问" }
            })],
            native_clients: serde_json::Map::from_iter([("native-u1".into(), json!("turn-1"))]),
            ..SteeringMockState::default()
        }));
        let backend = Arc::new(SteeringChainBackend {
            native_id: c.native_id.clone(),
            state: state.clone(),
        });
        let (peer_writer, peer_reader) =
            sdk::connect_with(backend.clone(), &c.native_id, true, Duration::from_secs(60));
        let catalog = json!({
            "models": [{"value": "test-model", "supportedEffortLevels": ["low"]}],
            "commands": [],
            "permissionModes": ["default"]
        });
        let process = service
            .launch_io(
                &c,
                peer_writer,
                peer_reader,
                None,
                None,
                Some(catalog),
                true,
            )
            .await
            .unwrap();
        let generation = process.channel.generation.clone();
        service.processes.lock().await.insert(c.id.clone(), process);
        service
            .observed
            .lock()
            .await
            .insert(c.id.clone(), generation);
        // 等待初始快照同步完，使首轮 turn-1 已入内存且会话活跃。
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if let Ok(conv) = service.conversation(&c.id).await
                    && conv.turns.iter().any(|t| t["id"] == "turn-1")
                    && conv.native_status["tempo"] == "active"
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .expect("初始活跃轮次 turn-1 应同步就绪");
        Self {
            _dir,
            _auth_dir,
            service,
            c,
            auth,
            events,
            state,
            backend,
        }
    }

    fn drain_events(&mut self) -> Vec<Value> {
        std::iter::from_fn(|| self.events.try_recv().ok().map(Arc::unwrap_or_clone)).collect()
    }

    async fn steer_direct(&self, client_id: &str, prompt: &str) -> Value {
        self.service
            .command(
                "send",
                &json!({
                    "threadId": self.c.id,
                    "clientUserMessageId": client_id,
                    "prompt": prompt,
                    "sendMode": "steer"
                }),
                &self.auth,
            )
            .await
            .unwrap()
    }

    fn last_cli_user_uuid_for_text(&self, text: &str) -> String {
        let st = self.state.lock().unwrap();
        st.cli_frames
            .iter()
            .rev()
            .find(|f| {
                f["type"] == "user" && f["message"]["content"][0]["text"].as_str() == Some(text)
            })
            .and_then(|f| f["uuid"].as_str())
            .expect("CLI 应收到对应 user 帧")
            .to_owned()
    }

    fn push_native_absorbed(
        &self,
        row_uuid: &str,
        source_uuid: &str,
        client_id: &str,
        prompt: &str,
    ) {
        let snap = {
            let mut st = self.state.lock().unwrap();
            st.native_messages.push(json!({
                "type": "user",
                "uuid": row_uuid,
                "timestampMs": now_ms(),
                "attachment": {
                    "type": "queued_command",
                    "commandMode": "prompt",
                    "hostsOwnTurn": true,
                    "source_uuid": source_uuid,
                    "prompt": prompt
                },
                "message": { "content": prompt }
            }));
            st.native_clients
                .insert(row_uuid.to_owned(), json!(client_id));
            st.pending_intents
                .retain(|p| p["clientUserMessageId"] != client_id);
            self.backend.build_snapshot(&st)
        };
        let tx = self.state.lock().unwrap().reader_push_tx.clone().unwrap();
        tx.send(snap).unwrap();
    }

    async fn flush_cli_frames(&self) {
        let (req_id, rx, cli_tx) = {
            let mut st = self.state.lock().unwrap();
            st.cli_barrier_seq += 1;
            let req_id = format!("test-cli-barrier-{}", st.cli_barrier_seq);
            let (tx, rx) = oneshot::channel();
            st.cli_barrier_waiters.insert(req_id.clone(), tx);
            let cli_tx = st.cli_push_tx.clone().expect("CLI 推送通道应就绪");
            (req_id, rx, cli_tx)
        };
        cli_tx
            .send(json!({
                "type": "control_request",
                "request_id": req_id,
                "request": { "subtype": "test_sync_barrier" }
            }))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .expect("等待 CLI 入站帧顺序消费屏障超时")
            .unwrap();
    }

    async fn wait_turn_settled(&self, expected_turn_id: &str) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let hist = self
                    .service
                    .history(&json!({"threadId": self.c.id}))
                    .await
                    .unwrap();
                if let Some(turn) = hist["data"].as_array().and_then(|arr| arr.first())
                    && turn["id"] == expected_turn_id
                    && turn["status"] != "inProgress"
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("等待轮次 {expected_turn_id} 进入终态超时"));
    }

    async fn sync_now(&self) {
        let proc = self
            .service
            .processes
            .lock()
            .await
            .get(&self.c.id)
            .cloned()
            .unwrap();
        proc.control(json!({"subtype": "shared_sync"}), None)
            .await
            .unwrap();
    }

    async fn stop_and_read_queue(&self) -> Vec<Value> {
        self.service
            .command("stop", &json!({"threadId": self.c.id}), &self.auth)
            .await
            .unwrap();
        self.service.queue(&self.c.id).await.unwrap()["queuedMessages"]
            .as_array()
            .unwrap()
            .clone()
    }
}

/// 阶段 0.6（0.6-3 + 0.6-6 + P7/P10/P12）：
/// 引导接收后、生效前，在 `claude/history/updated` 推送、HTTP 回执与读历史中均作为最后一轮带出
/// `pendingSteering: true` 的 `userMessage`（`turnId == clientId`、`sentAtMs` 为交给 CLI 的时刻而非排队时刻），
/// 且不再重复出现在可见排队区；原生记录到达后按原生编号对齐并去掉 `pendingSteering`。
#[tokio::test]
async fn claude_steering_0_6_3_push_history_receipt_and_native_promotion() {
    let mut h = SteeringChainHarness::new().await;
    // 先排队两条消息，并把 Q-steer 的排队创建时间回拨 2 分钟以验证 0.6-6（sentAtMs != created_at）。
    for (id, prompt) in [("Q-steer", "先核对这段逻辑"), ("Q-keep", "继续排队")] {
        let res = h
            .service
            .command(
                "send",
                &json!({"threadId": h.c.id, "clientUserMessageId": id, "prompt": prompt}),
                &h.auth,
            )
            .await
            .unwrap();
        assert_eq!(res["deliveryState"], "queued");
    }
    let old_queue_created_at = now_ms().saturating_sub(120_000);
    mutate_conversation(&h.service, &h.c.id, |conv| {
        let mut raw = serde_json::to_value(&conv.remote_queue).unwrap();
        for msg in raw["messages"].as_array_mut().into_iter().flatten() {
            if msg["id"] == "Q-steer" {
                msg["createdAt"] = json!(old_queue_created_at);
            }
        }
        conv.remote_queue = serde_json::from_value(raw).unwrap();
    })
    .await;
    h.drain_events();

    let before_dispatch = now_ms();
    let receipt = h
        .service
        .command(
            "steerQueued",
            &json!({"threadId": h.c.id, "messageId": "Q-steer"}),
            &h.auth,
        )
        .await
        .unwrap();
    let events = h.drain_events();

    // 1) HTTP 回执带齐 turnId / clientId / pendingSteering: true / sentAtMs（交给 CLI 时刻）。
    assert_eq!(receipt["deliveryState"], "accepted");
    assert_eq!(receipt["turnId"], "Q-steer");
    assert_eq!(receipt["clientId"], "Q-steer");
    assert_eq!(receipt["clientUserMessageId"], "Q-steer");
    assert_eq!(receipt["pendingSteering"], true);
    let sent_at_ms = receipt["sentAtMs"].as_u64().expect("回执必须带 sentAtMs");
    assert!(
        sent_at_ms >= before_dispatch && sent_at_ms > old_queue_created_at + 60_000,
        "0.6-6：sentAtMs({sent_at_ms}) 必须是交给 CLI 的时刻而非排队时刻({old_queue_created_at})"
    );

    // 2) 推送先于回执到达：claude/history/updated 带出末尾待生效轮次且排队区已移除 Q-steer（防 P12）。
    let history_push = events
        .iter()
        .rev()
        .find(|ev| {
            ev["method"] == "claude/history/updated"
                && ev["params"]["metadataOnly"] == false
                && ev["params"]["turns"]
                    .as_array()
                    .is_some_and(|turns| turns.iter().any(|t| t["id"] == "Q-steer"))
        })
        .expect("接收引导后必须在返回回执前推送带待生效轮次的 claude/history/updated");
    assert_eq!(
        history_push["params"]["turnIds"].as_array().unwrap().last(),
        Some(&json!("Q-steer"))
    );
    let pushed_turn = history_push["params"]["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "Q-steer")
        .unwrap();
    let pushed_item = &pushed_turn["items"][0];
    assert_eq!(pushed_item["type"], "userMessage");
    assert_eq!(pushed_item["clientId"], "Q-steer");
    assert_eq!(pushed_item["turnId"], "Q-steer");
    assert_eq!(pushed_item["pendingSteering"], true);
    assert_eq!(pushed_item["sentAtMs"], sent_at_ms);
    let pushed_queue_ids: Vec<_> = history_push["params"]["thread"]["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(
        pushed_queue_ids,
        ["Q-keep"],
        "P12：已接收引导不能留在可见排队区"
    );

    // 3) 生效前读历史接口与详情接口均带出待生效轮次。
    let history_before = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    assert_eq!(
        history_before["turnIds"].as_array().unwrap().last(),
        Some(&json!("Q-steer"))
    );
    let hist_item = &history_before["data"][0]["items"][0];
    assert_eq!(history_before["data"][0]["id"], "Q-steer");
    assert_eq!(hist_item["clientId"], "Q-steer");
    assert_eq!(hist_item["turnId"], "Q-steer");
    assert_eq!(hist_item["pendingSteering"], true);
    assert_eq!(hist_item["sentAtMs"], sent_at_ms);

    // 4) 原生记录到达后按原生消息编号对齐并去掉 pendingSteering。
    let native_uuid = h.last_cli_user_uuid_for_text("先核对这段逻辑");
    h.push_native_absorbed("att-q-steer", &native_uuid, "Q-steer", "先核对这段逻辑");
    h.sync_now().await;

    let history_after = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    let q_turns: Vec<_> = history_after["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["id"] == "Q-steer")
        .collect();
    assert_eq!(
        q_turns.len(),
        1,
        "生效后 Q-steer 只能保留唯一原生轮次，不能重复"
    );
    assert!(
        q_turns[0]["items"][0].get("pendingSteering").is_none(),
        "生效后必须去掉 pendingSteering 标记"
    );
    assert_eq!(q_turns[0]["items"][0]["clientId"], "Q-steer");
}

/// 阶段 0.6（F5 + 0.6-2）：
/// - 场景 1：停止时引导还没被 CLI 读到 -> 先发 `cancel_async_message`（返回 cancelled:true）再发 `interrupt`，
///   间隔核对两遍原生记录确认未生效后，从待生效与正文移走并退回排队区原位标“已暂停”；
/// - 场景 2a：停止时引导正好被 CLI 读到（`cancel_async_message` 返回 cancelled:false），原生记录晚写入 -> 保持待生效不退回，落盘后生效；
/// - 场景 2b：停止瞬间 CLI 退出且原生记录延迟到第 2 遍核对才落盘 -> 第 2 遍核对命中后已生效，不退回排队区。
#[tokio::test]
async fn claude_steering_f5_stop_returns_unread_and_keeps_consumed_late_written() {
    // 场景 1：队列 [Q1, Q2, Q3] 引导中间项 Q2，停止时未读撤回，退回原位 [Q1, Q2(已暂停), Q3]。
    {
        let mut h = SteeringChainHarness::new().await;
        for (id, prompt) in [("Q1", "第一条"), ("Q2", "第二条引导"), ("Q3", "第三条")] {
            h.service
                .command(
                    "send",
                    &json!({"threadId": h.c.id, "clientUserMessageId": id, "prompt": prompt}),
                    &h.auth,
                )
                .await
                .unwrap();
        }
        h.service
            .command(
                "steerQueued",
                &json!({"threadId": h.c.id, "messageId": "Q2"}),
                &h.auth,
            )
            .await
            .unwrap();
        let uuid_q2 = h.last_cli_user_uuid_for_text("第二条引导");
        h.state
            .lock()
            .unwrap()
            .cancellable_uuids
            .insert(uuid_q2.clone());
        h.drain_events();

        h.service
            .command("stop", &json!({"threadId": h.c.id}), &h.auth)
            .await
            .unwrap();

        // 核对发送顺序：cancel_async_message 严格早于 interrupt。
        assert_cancel_before_interrupt(&h.state, "停止前");

        // Q2 从正文移走，退回排队区原位 [Q1, Q2, Q3] 且标“已暂停”。
        let history = h
            .service
            .history(&json!({"threadId": h.c.id}))
            .await
            .unwrap();
        assert!(
            !history["turnIds"]
                .as_array()
                .unwrap()
                .contains(&json!("Q2")),
            "未生效的 Q2 撤回后必须从正文移走"
        );
        let queue = h.service.queue(&h.c.id).await.unwrap();
        let queued = queue["queuedMessages"].as_array().unwrap();
        let ids: Vec<_> = queued.iter().filter_map(|m| m["id"].as_str()).collect();
        assert_eq!(ids, ["Q1", "Q2", "Q3"], "Q2 必须退回排队区原位");
        assert_eq!(queued[1]["paused"], true, "退回的 Q2 必须标为已暂停");
        assert_eq!(queued[1]["remoteDeliveryState"], "queued");
    }

    // 场景 2a：停止时 cancel_async_message 返回 cancelled:false（CLI 已消费），原生记录稍后写入 -> 绝不退回，落盘后生效。
    {
        let h = SteeringChainHarness::new().await;
        h.steer_direct("S-consumed", "已被CLI读到的引导").await;
        let uuid_s = h.last_cli_user_uuid_for_text("已被CLI读到的引导");
        // 不加入 cancellable_uuids，模拟 CLI 返回 cancelled: false。
        h.service
            .command("stop", &json!({"threadId": h.c.id}), &h.auth)
            .await
            .unwrap();
        let queue_mid = h.service.queue(&h.c.id).await.unwrap();
        assert!(
            queue_mid["queuedMessages"].as_array().unwrap().is_empty(),
            "cancelled:false 说明已被 CLI 读取，绝不能退回排队区"
        );
        let hist_mid = h
            .service
            .history(&json!({"threadId": h.c.id}))
            .await
            .unwrap();
        assert_eq!(hist_mid["data"][0]["id"], "S-consumed");
        assert_eq!(hist_mid["data"][0]["items"][0]["pendingSteering"], true);

        // 稍后原生记录写入，正式生效并去掉 pendingSteering。
        h.push_native_absorbed("att-s-consumed", &uuid_s, "S-consumed", "已被CLI读到的引导");
        h.sync_now().await;
        let hist_done = h
            .service
            .history(&json!({"threadId": h.c.id}))
            .await
            .unwrap();
        assert_eq!(hist_done["data"][0]["id"], "S-consumed");
        assert!(
            hist_done["data"][0]["items"][0]
                .get("pendingSteering")
                .is_none()
        );
    }

    // 场景 2b：CLI 在停止瞬间退出（cliExited: true），原生记录晚到第 2 遍核对才落盘 -> 已生效，不退回排队区。
    {
        let h = SteeringChainHarness::new().await;
        h.steer_direct("S-late", "晚落盘的引导").await;
        let uuid_late = h.last_cli_user_uuid_for_text("晚落盘的引导");
        // 模拟 CLI 退出，但原生 JSONL 在第 2 次 shared_sync 时才落盘写入。
        {
            let mut st = h.state.lock().unwrap();
            let base_sync = st.sync_count;
            st.delayed_on_sync = Some((
                base_sync + 2,
                json!({
                    "type": "user",
                    "uuid": "att-s-late",
                    "timestampMs": now_ms(),
                    "attachment": {
                        "type": "queued_command",
                        "commandMode": "prompt",
                        "hostsOwnTurn": true,
                        "source_uuid": uuid_late,
                        "prompt": "晚落盘的引导"
                    },
                    "message": { "content": "晚落盘的引导" }
                }),
                Some(("att-s-late".into(), "S-late".into())),
            ));
            if let Some(tx) = st.cli_exit_tx.take() {
                let _ = tx.send(());
            }
        }
        tokio::time::sleep(Duration::from_millis(60)).await;
        h.service
            .command("stop", &json!({"threadId": h.c.id}), &h.auth)
            .await
            .unwrap();
        let queue_after = h.service.queue(&h.c.id).await.unwrap();
        assert!(
            queue_after["queuedMessages"].as_array().unwrap().is_empty(),
            "第 2 遍核对命中晚落盘的原生记录后，绝不能退回排队区"
        );
        let hist_after = h
            .service
            .history(&json!({"threadId": h.c.id}))
            .await
            .unwrap();
        assert_eq!(hist_after["data"][0]["id"], "S-late");
        assert!(
            hist_after["data"][0]["items"][0]
                .get("pendingSteering")
                .is_none()
        );
    }
}

/// 阶段 0.6（F6 + 0.6-2）：连着引导两条完全相同文字的消息，CLI 只读到第一条就点停止 ->
/// 第一条已生效保留在正文，第二条退回排队区标“已暂停”。
#[tokio::test]
async fn claude_steering_f6_duplicate_text_stop_keeps_consumed_first_and_returns_unread_second() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-dup-1", "完全相同的引导正文").await;
    let uuid1 = h.last_cli_user_uuid_for_text("完全相同的引导正文");
    h.steer_direct("S-dup-2", "完全相同的引导正文").await;
    let uuid2 = h.last_cli_user_uuid_for_text("完全相同的引导正文");
    assert_ne!(uuid1, uuid2);

    // CLI 只读到了第一条 S-dup-1 并落盘，第二条 S-dup-2 尚未读到可撤回。
    h.push_native_absorbed("att-dup-1", &uuid1, "S-dup-1", "完全相同的引导正文");
    h.sync_now().await;
    h.state.lock().unwrap().cancellable_uuids.insert(uuid2);

    h.service
        .command("stop", &json!({"threadId": h.c.id}), &h.auth)
        .await
        .unwrap();

    let history = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    let turn_ids = history["turnIds"].as_array().unwrap();
    assert!(
        turn_ids.contains(&json!("S-dup-1")),
        "第一条已生效必须留在正文"
    );
    assert!(
        !turn_ids.contains(&json!("S-dup-2")),
        "第二条未生效必须从正文移走"
    );
    let dup1_turn = history["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "S-dup-1")
        .unwrap();
    assert!(dup1_turn["items"][0].get("pendingSteering").is_none());

    let queue = h.service.queue(&h.c.id).await.unwrap();
    let queued = queue["queuedMessages"].as_array().unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0]["id"], "S-dup-2");
    assert_eq!(queued[0]["paused"], true);
}

/// 阶段 0.6（F7 + 0.6-2）：本轮正常结束时引导还没被 CLI 读到 ->
/// 按 2.1 规则不算 CLI 已放弃，保持待生效不退回、不重发，由 CLI 接着执行且只执行一次。
#[tokio::test]
async fn claude_steering_f7_normal_turn_end_keeps_unread_pending_and_runs_once() {
    let h = SteeringChainHarness::new().await;
    h.service
        .command(
            "send",
            &json!({"threadId": h.c.id, "clientUserMessageId": "Q-after", "prompt": "后面的排队消息"}),
            &h.auth,
        )
        .await
        .unwrap();
    h.steer_direct("S-f7", "本轮结束后由CLI接着执行的引导")
        .await;
    let uuid_f7 = h.last_cli_user_uuid_for_text("本轮结束后由CLI接着执行的引导");

    // 模拟本轮（turn-1）正常结束：原生写入最终回答 + turn_duration，CLI 报 session_state_changed: idle（CLI 仍存活），
    // 但 S-f7 尚未出现在原生 JSONL。
    {
        let snap = {
            let mut st = h.state.lock().unwrap();
            st.native_messages.push(json!({
                "type": "assistant",
                "uuid": "a-turn-1",
                "nativeReplyTo": "native-u1",
                "timestampMs": now_ms(),
                "message": {
                    "id": "msg-turn-1",
                    "model": "test-model",
                    "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "第一轮正常回答完成"}]
                }
            }));
            st.native_messages.push(json!({
                "type": "system",
                "uuid": "dur-turn-1",
                "subtype": "turn_duration",
                "timestampMs": now_ms(),
                "durationMs": 500
            }));
            let mut s = h.backend.build_snapshot(&st);
            s["native_status"] = json!({"tempo": "idle", "state": "idle", "sessionAlive": true});
            s
        };
        let cli_tx = h.state.lock().unwrap().cli_push_tx.clone().unwrap();
        cli_tx
            .send(json!({"type":"system","subtype":"session_state_changed","state":"idle"}))
            .unwrap();
        let reader_tx = h.state.lock().unwrap().reader_push_tx.clone().unwrap();
        reader_tx.send(snap).unwrap();
    }
    h.sync_now().await;

    // 反复触发队列调度，不得重发 S-f7，也不得越过 S-f7 提前发出 Q-after。
    h.service.drain_remote_queues().await;
    h.service.drain_remote_queues().await;
    let user_send_count = h
        .state
        .lock()
        .unwrap()
        .cli_frames
        .iter()
        .filter(|f| {
            f["type"] == "user"
                && f["message"]["content"][0]["text"] == "本轮结束后由CLI接着执行的引导"
        })
        .count();
    assert_eq!(user_send_count, 1, "F7：待生效引导绝不能被重复发给 CLI");
    let queue_mid = h.service.queue(&h.c.id).await.unwrap();
    let queued_ids: Vec<_> = queue_mid["queuedMessages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["id"].as_str())
        .collect();
    assert_eq!(
        queued_ids,
        ["Q-after"],
        "F7：本轮正常结束不得将 S-f7 退回排队区"
    );
    let hist_mid = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    assert_eq!(hist_mid["data"][0]["id"], "S-f7");
    assert_eq!(hist_mid["data"][0]["items"][0]["pendingSteering"], true);

    // 随后 CLI 自己消费 S-f7 作为下一轮执行并写入原生 JSONL。
    {
        let snap = {
            let mut st = h.state.lock().unwrap();
            st.native_messages.push(json!({
                "type": "user",
                "uuid": uuid_f7,
                "timestampMs": now_ms(),
                "message": { "content": "本轮结束后由CLI接着执行的引导" }
            }));
            st.native_clients.insert(uuid_f7.clone(), json!("S-f7"));
            st.pending_intents
                .retain(|p| p["clientUserMessageId"] != "S-f7");
            h.backend.build_snapshot(&st)
        };
        let reader_tx = h.state.lock().unwrap().reader_push_tx.clone().unwrap();
        reader_tx.send(snap).unwrap();
    }
    h.sync_now().await;

    let hist_final = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    assert_eq!(hist_final["data"][0]["id"], "S-f7");
    assert!(
        hist_final["data"][0]["items"][0]
            .get("pendingSteering")
            .is_none()
    );
}

/// 阶段 0.6（2.1 节“疑似是它”认不出）：撤回核对时发现未归属的新增原生用户输入包含前 20 字但全文不同 ->
/// 退回排队区原位标为“待核对”（`outcome-unknown`），不自动重发。
#[tokio::test]
async fn claude_steering_ambiguous_native_record_marks_unknown_without_auto_resend() {
    let h = SteeringChainHarness::new().await;
    let prompt = "请帮我完整核对这一段超过二十个字的引导正文并输出详细结论";
    h.steer_direct("S-ambig", prompt).await;
    let uuid_a = h.last_cli_user_uuid_for_text(prompt);
    {
        let mut st = h.state.lock().unwrap();
        st.cancellable_uuids.insert(uuid_a);
        // 写入一条未归属任何已知 client_id、包含前 20 字但全文不同的新增原生用户记录。
        st.native_messages.push(json!({
            "type": "user",
            "uuid": "unmapped-ambig-row",
            "timestampMs": now_ms(),
            "message": { "content": "请帮我完整核对这一段超过二十个字的引导正文（已被改写）" }
        }));
    }
    let queued = h.stop_and_read_queue().await;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0]["id"], "S-ambig");
    assert_eq!(queued[0]["remoteDeliveryState"], "outcome-unknown");
    assert_eq!(queued[0]["submission"]["status"], "outcome-unknown");
    assert_eq!(queued[0]["canSendNow"], false);
}

/// 阶段 0.6 复验（C7 / M6）与阶段 0.6 返工（T1）：
/// 1) Elves 重启加载带遗留 pending_steerings 的持久化会话时，不得在启动时标 released = true（重启不等于 CLI 退出）；
/// 2) 对已释放（released=true）的引导，若首次原生同步失败，不放弃确认，由后台退避重试并在恢复后完成退回排队区。
#[tokio::test]
async fn claude_steering_c6_c7_m6_restart_and_sync_failure_retry_reconciles_to_completion() {
    // 1) T1：持久化带待生效引导的会话，经 Claude::open_for_test 模拟重启，确认绝不提前标 released = true。
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-restart", "重启前尚未生效的引导").await;
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();
    let reopened = Claude::open_for_test(&persisted_dir).unwrap();
    let reopened_conv = reopened.conversation(&thread_id).await.unwrap();
    let ps = reopened_conv
        .remote_queue
        .pending_steering("S-restart")
        .expect("重启后待生效引导在核对完成前应保留在 pending_steerings");
    assert!(
        !ps.released,
        "T1：Elves 重启不等于 CLI 已退出，不得将遗留待生效引导提前标为 released"
    );

    // 2) C7 / M6：对已撤回（released=true）的引导，先让 sync_native 失败 1 次再恢复成功，验证后台退避持续确认直到退回排队区标已暂停。
    let h2 = SteeringChainHarness::new().await;
    h2.steer_direct("S-retry", "同步失败后须退避重查的引导")
        .await;
    // 将进程通道暂时标为不存活且不提供真实 CLI 路径 -> 首次前台核对因 native_fast_reader 不可用返回 Ok(false)，
    // 随后恢复进程存活让后台退避重查调 shared_sync 成功并退回排队区。
    let proc = h2
        .service
        .processes
        .lock()
        .await
        .get(&h2.c.id)
        .cloned()
        .unwrap();
    proc.channel.live.store(false, Ordering::Release);
    let settled_first = h2
        .service
        .reconcile_released_pending_steerings_locked(&h2.c.id, &["S-retry".to_owned()], Some(&proc))
        .await
        .unwrap();
    assert!(
        !settled_first,
        "C7/M6：单次原生同步失败必须返回 Ok(false) 而不是静默完成"
    );
    h2.service.spawn_verify_pending_steerings(h2.c.id.clone());
    tokio::time::sleep(Duration::from_millis(60)).await;
    // 恢复进程连接，后台退避重查应自动通过 shared_sync 完成两遍核对并退回排队区标已暂停
    proc.channel.live.store(true, Ordering::Release);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let q = h2.service.queue(&h2.c.id).await.unwrap();
            let list = q["queuedMessages"].as_array().cloned().unwrap_or_default();
            if list
                .iter()
                .any(|m| m["id"] == "S-retry" && m["paused"] == true)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("C7/M6：原生同步恢复后，后台退避任务必须自动完成核对并退回排队区标已暂停");
}

/// T1 复用辅助：打开持久化目录、将待生效核对间隔缩短，并按 `attach_only = true` 接回假宿主。
async fn reopen_and_attach_mock_host(
    persisted_dir: &std::path::Path,
    thread_id: &str,
    backend: Arc<dyn sdk::Backend>,
    trigger_sync: bool,
) -> (Arc<Claude>, Conversation, Arc<Process>) {
    let reopened = Claude::open_for_test(persisted_dir).unwrap();
    reopened
        .steering_recheck_interval_ms
        .store(25, Ordering::Release);
    *reopened.test_running_wsl.lock().unwrap() = Some(vec![TEST_WSL_DISTRIBUTION.into()]);
    let reopened_conv = reopened.conversation(thread_id).await.unwrap();
    let (peer_writer, peer_reader) = sdk::connect_with(
        backend,
        &reopened_conv.native_id,
        true,
        Duration::from_secs(60),
    );
    let catalog = json!({
        "models": [{"value": "test-model", "supportedEffortLevels": ["low"]}],
        "commands": [],
        "permissionModes": ["default"]
    });
    let proc = reopened
        .launch_io(
            &reopened_conv,
            peer_writer,
            peer_reader,
            None,
            None,
            Some(catalog),
            true,
        )
        .await
        .unwrap();
    reopened
        .processes
        .lock()
        .await
        .insert(thread_id.to_owned(), proc.clone());
    if trigger_sync {
        let _ = proc.control(json!({"subtype": "shared_sync"}), None).await;
    }
    (reopened, reopened_conv, proc)
}

/// 阶段 0.6 返工（T1，防退出重开误退回引导并执行两遍）：
/// 退出再打开 Elves 时假宿主回“还在执行” -> 待生效引导绝不能被标 `released` 或退回排队区，
/// 经 `reconnect()` 自动 `attach_only` 接回宿主后保持待生效，直至原生记录落盘。
#[tokio::test]
async fn t1_restart_host_alive_keeps_pending_steering_and_promotes_once() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t1-alive", "重启后宿主仍在执行的引导")
        .await;
    let uuid = h.last_cli_user_uuid_for_text("重启后宿主仍在执行的引导");
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();

    let (reopened, reopened_conv, proc) =
        reopen_and_attach_mock_host(&persisted_dir, &thread_id, h.backend.clone(), true).await;
    let ps = reopened_conv
        .remote_queue
        .pending_steering("S-t1-alive")
        .expect("重启加载后待生效引导应存在");
    assert!(
        !ps.released,
        "T1：Elves 重启不等于 CLI 已退出，不得在启动时标 released"
    );
    tokio::time::sleep(Duration::from_millis(120)).await;

    let queue_mid = reopened.queue(&thread_id).await.unwrap();
    assert!(
        queue_mid["queuedMessages"].as_array().unwrap().is_empty(),
        "T1：假宿主仍在执行时，待生效引导绝不能被退回排队区"
    );
    let conv_mid = reopened.conversation(&thread_id).await.unwrap();
    assert!(
        conv_mid
            .remote_queue
            .pending_steering("S-t1-alive")
            .is_some(),
        "T1：假宿主仍在执行时，引导必须保持待生效"
    );

    // 假 CLI 稍后消费该引导并写入原生记录，同步后正式生效。
    assert_steering_promoted_after_sync(
        &h,
        &reopened,
        &proc,
        "att-t1-alive",
        &uuid,
        "S-t1-alive",
        "重启后宿主仍在执行的引导",
    )
    .await;
    assert!(
        reopened.queue(&thread_id).await.unwrap()["queuedMessages"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

async fn assert_steering_promoted_after_sync(
    h: &SteeringChainHarness,
    reopened: &Arc<Claude>,
    proc: &Arc<Process>,
    assistant_uuid: &str,
    user_uuid: &str,
    item_id: &str,
    text: &str,
) {
    h.push_native_absorbed(assistant_uuid, user_uuid, item_id, text);
    let _ = proc.control(json!({"subtype": "shared_sync"}), None).await;
    let hist = reopened
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    assert_eq!(hist["data"][0]["id"], item_id);
    assert!(hist["data"][0]["items"][0].get("pendingSteering").is_none());
}

/// 阶段 0.6 返工（T1，防 CLI 真正退出时漏退回）：
/// 重启后假宿主对 `attach_only` 明确回 `host_exit` -> 完整读两遍原生记录都没有才退回排队区标“已暂停”。
#[tokio::test]
async fn t1_restart_host_exited_verifies_twice_then_returns_paused() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t1-exit", "重启后宿主已退出的引导").await;
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();

    // 假宿主已退出：后续 attach_only 均回 host_exit。
    {
        let mut st = h.state.lock().unwrap();
        st.host_exited = true;
        st.attach_attempts = 0;
    }
    let (reopened, reopened_conv, _proc) =
        reopen_and_attach_mock_host(&persisted_dir, &thread_id, h.backend.clone(), true).await;
    assert!(
        !reopened_conv
            .remote_queue
            .pending_steering("S-t1-exit")
            .unwrap()
            .released,
        "T1：启动加载本身不得把待生效引导标为 released，应由 attach_only 拿到 host_exit 判定"
    );

    wait_for_paused_queue_item(
        &reopened,
        &thread_id,
        "S-t1-exit",
        "T1：假宿主回 host_exit 后，两遍核对均未命中应退回排队区标已暂停",
    )
    .await;
    assert!(
        h.state.lock().unwrap().attach_attempts >= 1,
        "必须实际经 attach_only 探测宿主"
    );
}

/// 阶段 0.6 返工（T1，防临时接不上宿主误判为 CLI 退出）：
/// 假宿主前两次接入失败（host_error、通道断开）第三次成功 -> 前两次期间保持待生效绝不退回，
/// 后台按退避重试至第三次成功接回宿主，原生落盘后正式生效。
#[tokio::test]
async fn t1_restart_host_attach_fails_twice_then_succeeds_keeps_pending() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t1-retry", "前两次接不上第三次接上的引导")
        .await;
    let uuid = h.last_cli_user_uuid_for_text("前两次接不上第三次接上的引导");
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();

    // 假宿主第 1 次回 host_error，第 2 次通道直接断开（无 host_exit），第 3 次成功回 host_hello + running。
    {
        let mut st = h.state.lock().unwrap();
        st.host_exited = false;
        st.attach_attempts = 0;
        st.attach_script = std::collections::VecDeque::from([
            MockAttachOutcome::HostError,
            MockAttachOutcome::Disconnect,
            MockAttachOutcome::Alive,
        ]);
    }
    let (reopened, _reopened_conv, proc) =
        reopen_and_attach_mock_host(&persisted_dir, &thread_id, h.backend.clone(), true).await;

    // 等待后台自动重试直到第 3 次接入成功且会话恢复 sessionAlive == true。
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let attempts = h.state.lock().unwrap().attach_attempts;
            let conv = reopened.conversation(&thread_id).await.unwrap();
            assert!(
                reopened.queue(&thread_id).await.unwrap()["queuedMessages"]
                    .as_array()
                    .unwrap()
                    .is_empty(),
                "T1：前两次接入失败期间绝不能退回排队区"
            );
            if attempts >= 3 && conv.native_status["sessionAlive"] == true {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("T1：前两次接入失败后应持续重试并在第三次成功接回宿主");

    assert!(
        reopened
            .conversation(&thread_id)
            .await
            .unwrap()
            .remote_queue
            .pending_steering("S-t1-retry")
            .is_some(),
        "第三次接回宿主后引导仍应保持待生效"
    );
    assert_steering_promoted_after_sync(
        &h,
        &reopened,
        &proc,
        "att-t1-retry",
        &uuid,
        "S-t1-retry",
        "前两次接不上第三次接上的引导",
    )
    .await;
}

fn assert_cancel_before_interrupt(state: &std::sync::Mutex<SteeringMockState>, ctx: &str) {
    let subtypes: Vec<String> = state
        .lock()
        .unwrap()
        .cli_frames
        .iter()
        .filter(|f| f["type"] == "control_request")
        .filter_map(|f| f["request"]["subtype"].as_str().map(str::to_owned))
        .collect();
    let cancel_pos = subtypes
        .iter()
        .position(|s| s == "cancel_async_message")
        .unwrap_or_else(|| panic!("{ctx}必须先接回宿主再发 cancel_async_message：{subtypes:?}"));
    let interrupt_pos = subtypes
        .iter()
        .position(|s| s == "interrupt")
        .unwrap_or_else(|| panic!("{ctx}必须先接回宿主再发 interrupt：{subtypes:?}"));
    assert!(
        cancel_pos < interrupt_pos,
        "{ctx}撤回必须先于中断：{subtypes:?}"
    );
}

/// 阶段 0.6 返工（T1，防点停止时未接上宿主漏发撤回与中断）：
/// 点停止时对端尚未连上宿主，但宿主仍在运行 -> 必须先经 `attach_only` 接回宿主，
/// 再发 `cancel_async_message` 与 `interrupt`，不得直接误判 CLI 已退出或跳过中断。
#[tokio::test]
async fn t1_stop_while_detached_reattaches_before_cancel_and_interrupt() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t1-stop", "断线期间仍在宿主里待生效的引导")
        .await;
    let uuid = h.last_cli_user_uuid_for_text("断线期间仍在宿主里待生效的引导");
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();

    // 模拟对端刚启动时初次连接没接上（host_error），随后宿主恢复可接入且持有可撤回引导。
    {
        let mut st = h.state.lock().unwrap();
        st.host_exited = false;
        st.cli_frames.clear();
        st.cancellable_uuids.insert(uuid.clone());
        st.attach_script = std::collections::VecDeque::from([
            MockAttachOutcome::HostError,
            MockAttachOutcome::Alive,
        ]);
    }
    let (reopened, _reopened_conv, _proc) =
        reopen_and_attach_mock_host(&persisted_dir, &thread_id, h.backend.clone(), false).await;

    reopened
        .command("stop", &json!({"threadId": thread_id}), &h.auth)
        .await
        .unwrap();
    assert_cancel_before_interrupt(&h.state, "T1 点停止时没接上");
}

/// 阶段 0.6 返工（T1，防 `reconnect()` / `runtime.rs:185` 漏接仅有待生效引导的会话，及无连接对象点停止）：
/// 会话落盘快照呈 `tempo: idle` 但存在 `pending_steerings` 时，`reconnect()` 必须仍以 `attach_only = true` 接回宿主；
/// 完全没有连接对象时点停止，也必须先经 `spawn` 接回宿主再撤回与中断。
#[tokio::test]
async fn t1_reconnect_and_unconnected_stop_attach_host_when_pending_steering_exists() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t1-reconn", "重启后仅凭 pending_steerings 接回宿主的引导")
        .await;
    let uuid = h.last_cli_user_uuid_for_text("重启后仅凭 pending_steerings 接回宿主的引导");
    // 故意将持久化的 native_status 写成 idle 且把 turns 置为 completed，只留 pending_steerings 触发 attach。
    mutate_conversation(&h.service, &h.c.id, |conv| {
        conv.resumed = true;
        conv.native_status = json!({"tempo": "idle", "state": "idle", "sessionAlive": false});
        if let Some(t) = conv.turns.last_mut() {
            t["status"] = json!("completed");
        }
    })
    .await;
    let persisted_dir = h._dir.path().to_path_buf();
    let thread_id = h.c.id.clone();
    // 模拟真实服务重启：先释放重启前的旧服务，避免旧服务后台与重启后实例争抢同一假宿主连接。
    h.service.release().await;

    let reopened = Claude::open_for_test(&persisted_dir).unwrap();
    reopened
        .steering_recheck_interval_ms
        .store(25, Ordering::Release);
    let reopened_conv = reopened.conversation(&thread_id).await.unwrap();
    let catalog_key = format!(
        "{}\n{}",
        reopened_conv.config.instance_id(),
        reopened_conv.linux_cwd
    );
    reopened.sdk_catalogs.lock().await.insert(
        catalog_key,
        (
            Instant::now(),
            json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]}],"commands":[]}),
        ),
    );
    *reopened.sdk_backend_override.lock().unwrap() = Some(h.backend.clone());
    *reopened.test_configured_claude_mode.lock().unwrap() = Some("default".into());
    // 1-b1 变更：reconnect() 已前置 RequireRunning，本用例验证 Running WSL 态下的宿主机恢复。
    *reopened.test_running_wsl.lock().unwrap() = Some(vec![TEST_WSL_DISTRIBUTION.into()]);
    {
        let mut st = h.state.lock().unwrap();
        st.host_exited = false;
        st.attach_attempts = 0;
        st.cli_frames.clear();
        st.cancellable_uuids.insert(uuid.clone());
    }

    // 1) 调用真实 reconnect()：即使持久化快照显示 idle，只要有待生效引导，必须以 attach_only 接回宿主并保持待生效。
    reopened.reconnect();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let attempts = h.state.lock().unwrap().attach_attempts;
            let has_proc = reopened.processes.lock().await.contains_key(&thread_id);
            let conv = reopened.conversation(&thread_id).await.unwrap();
            if attempts >= 1 && has_proc && conv.native_status["sessionAlive"] == true {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("T1：reconnect() 对存在待生效引导的会话必须以 attach_only 接回运行中的宿主");
    // 等待 reconnect() 释放该会话锁，确保第 1 步彻底收尾后再进入第 2 步清空连接。
    let _settle_lock = crate::keyed_locks::keyed_lock(&reopened.locks, &thread_id).await;
    let _settle_guard = _settle_lock.lock().await;
    drop(_settle_guard);
    assert!(
        reopened
            .conversation(&thread_id)
            .await
            .unwrap()
            .remote_queue
            .pending_steering("S-t1-reconn")
            .is_some(),
        "宿主仍在执行时引导必须保持待生效"
    );

    // 2) 清空内存里的连接对象，模拟完全未连接状态下用户点停止：必须先自动 spawn 接回宿主，再撤回并中断。
    reopened.processes.lock().await.remove(&thread_id);
    {
        let mut st = h.state.lock().unwrap();
        st.cli_frames.clear();
        st.attach_attempts = 0;
    }
    reopened
        .command("stop", &json!({"threadId": thread_id}), &h.auth)
        .await
        .unwrap();
    assert!(
        h.state.lock().unwrap().attach_attempts >= 1,
        "无连接对象时点停止必须先经 attach_only 接回宿主"
    );
    assert_cancel_before_interrupt(&h.state, "无连接对象时点停止");
}

/// 阶段 0.6 返工（T7，防点停止被 CLI 中断错误 result 渲染成红色失败）：
/// 点过停止后收到错误 result（任意非特定诊断文案），不得生成 sdk_turn_error，
/// 这一轮必须标为 interrupted 且无错误、侧栏不标红警告；随后开启的新一轮未点停止若出错仍照旧标 failed。
#[tokio::test]
async fn t7_error_result_after_stop_marks_interrupted_without_error() {
    let h = SteeringChainHarness::new().await;
    // 推送本轮正在执行的用户消息 UUID（通过 system/status: requesting 通知 state.rs）。
    {
        let cli_tx = h.state.lock().unwrap().cli_push_tx.clone().unwrap();
        cli_tx
            .send(json!({
                "type": "system",
                "subtype": "status",
                "status": "requesting",
                "user_message_uuids": ["native-u1"]
            }))
            .unwrap();
        // 故意使用任意诊断文本，验证绝不靠匹配 ede_diagnostic 字样判断。
        h.state.lock().unwrap().interrupt_error_result =
            Some("arbitrary_interrupt_payload: stop_reason=tool_use".to_owned());
    }
    h.flush_cli_frames().await;

    h.service
        .command("stop", &json!({"threadId": h.c.id}), &h.auth)
        .await
        .unwrap();
    h.flush_cli_frames().await;
    h.sync_now().await;
    h.wait_turn_settled("turn-1").await;

    let (turn, detail) = fetch_latest_turn_and_detail(&h).await;
    assert_eq!(
        turn["status"], "interrupted",
        "T7：点停止后收到的错误 result 必须标为 interrupted：{turn}"
    );
    assert!(
        turn["error"].is_null(),
        "T7：点停止后收到的错误 result 不能写入 turn.error：{turn}"
    );
    assert!(
        turn["turnCompletedAtMs"].as_u64().is_some_and(|ms| ms > 0),
        "T7/T6：停止轮次应记录结束时刻"
    );
    assert_eq!(
        detail["thread"]["priority"]["error"], false,
        "T7：点停止后侧栏不得标错误警告"
    );

    // 紧接着开始新一轮且未点停止，若收到错误 result，仍必须照旧标 failed 并展示错误，不能被上一次停止污染。
    {
        let mut st = h.state.lock().unwrap();
        st.native_messages.push(json!({
            "type": "user",
            "uuid": "native-u2",
            "timestampMs": now_ms(),
            "message": {"content": "停止后的新一轮提问"}
        }));
        st.native_clients
            .insert("native-u2".into(), json!("turn-2"));
        let cli_tx = st.cli_push_tx.clone().unwrap();
        push_mock_error_result_and_idle(&cli_tx, "native-u2", "API Error: 500 downstream failure");
    }
    h.flush_cli_frames().await;
    h.sync_now().await;
    h.wait_turn_settled("turn-2").await;
    let hist2 = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    assert_eq!(hist2["data"][0]["id"], "turn-2");
    assert_eq!(hist2["data"][0]["status"], "failed");
    assert_eq!(
        hist2["data"][0]["error"]["message"],
        "API Error: 500 downstream failure"
    );
}

fn push_mock_error_result_and_idle(
    cli_tx: &tokio::sync::mpsc::UnboundedSender<Value>,
    user_uuid: &str,
    error_message: &str,
) {
    for frame in [
        json!({
            "type": "system",
            "subtype": "status",
            "status": "requesting",
            "user_message_uuids": [user_uuid]
        }),
        json!({
            "type": "result",
            "subtype": "error_during_execution",
            "is_error": true,
            "result": error_message
        }),
        json!({"type": "system", "subtype": "session_state_changed", "state": "idle"}),
    ] {
        cli_tx.send(frame).unwrap();
    }
}

async fn fetch_latest_turn_and_detail(h: &SteeringChainHarness) -> (Value, Value) {
    let hist = h
        .service
        .history(&json!({"threadId": h.c.id}))
        .await
        .unwrap();
    let detail = h.service.detail_authorized(&h.c.id, None).await.unwrap();
    (hist["data"][0].clone(), detail)
}

/// 阶段 0.6 返工（T7，对照验证没点停止时错误照旧显示）：
/// 没点停止时收到错误 result 仍照旧标 failed 并展示错误，侧栏标错误警告。
#[tokio::test]
async fn t7_error_result_without_stop_still_marks_failed_with_error() {
    let h = SteeringChainHarness::new().await;
    {
        let cli_tx = h.state.lock().unwrap().cli_push_tx.clone().unwrap();
        push_mock_error_result_and_idle(&cli_tx, "native-u1", "API Error: 529 Overloaded");
    }
    h.flush_cli_frames().await;
    h.sync_now().await;
    h.wait_turn_settled("turn-1").await;

    let (turn, detail) = fetch_latest_turn_and_detail(&h).await;
    assert_eq!(turn["status"], "failed");
    assert_eq!(turn["error"]["message"], "API Error: 529 Overloaded");
    assert_eq!(detail["thread"]["priority"]["error"], true);
}

/// 阶段 0.6 返工（T10，防停止时逐条串行撤回耗时过长及漏收割晚到回执）：
/// 停止时多条引导必须同时撤回，最多等 1 秒即发 interrupt；1 秒内未等到回执的，中断以后继续核对并退回排队区。
#[tokio::test]
async fn t10_stop_cancels_concurrently_within_one_second_and_reconciles_late_cancel() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t10-1", "引导一").await;
    let u1 = h.last_cli_user_uuid_for_text("引导一");
    h.steer_direct("S-t10-2", "引导二").await;
    let u2 = h.last_cli_user_uuid_for_text("引导二");
    h.steer_direct("S-t10-3", "引导三").await;
    let u3 = h.last_cli_user_uuid_for_text("引导三");
    let (gate_tx, gate_rx) = tokio::sync::watch::channel(false);
    {
        let mut st = h.state.lock().unwrap();
        st.cancellable_uuids.insert(u1.clone());
        st.cancellable_uuids.insert(u2.clone());
        st.cancellable_uuids.insert(u3.clone());
        // u2、u3 经门控挂起直至收到 interrupt 才释放（兜底 5s），证明 1s 预算到期后主动发 interrupt 且未串行干等。
        st.gated_cancels.insert(u2.clone(), gate_rx.clone());
        st.gated_cancels.insert(u3.clone(), gate_rx);
        st.on_interrupt_release.push(gate_tx);
        st.interrupt_seen_at = None;
    }

    let started = Instant::now();
    h.service
        .command("stop", &json!({"threadId": h.c.id}), &h.auth)
        .await
        .unwrap();
    let (interrupt_elapsed, cancels_before_interrupt) = {
        let st = h.state.lock().unwrap();
        let elapsed = st
            .interrupt_seen_at
            .expect("必须发出 interrupt")
            .saturating_duration_since(started);
        let interrupt_idx = st
            .cli_frames
            .iter()
            .position(|f| f["type"] == "control_request" && f["request"]["subtype"] == "interrupt")
            .expect("cli_frames 应记录 interrupt 控制请求");
        let cancelled_uuids: std::collections::HashSet<String> = st.cli_frames[..interrupt_idx]
            .iter()
            .filter(|f| {
                f["type"] == "control_request" && f["request"]["subtype"] == "cancel_async_message"
            })
            .filter_map(|f| f["request"]["message_uuid"].as_str().map(str::to_owned))
            .collect();
        (elapsed, cancelled_uuids)
    };
    for expected in [&u1, &u2, &u3] {
        assert!(
            cancels_before_interrupt.contains(expected),
            "T10：interrupt 前必须已并发发出全部 3 条引导的撤回请求，缺少 {expected}：{cancels_before_interrupt:?}"
        );
    }
    assert!(
        interrupt_elapsed < Duration::from_millis(2_500),
        "T10：并发撤回最多等 1 秒预算就必须发 interrupt（远低于 5 秒门控兜底），实际等了 {interrupt_elapsed:?}"
    );

    // 迟到的 u2 / u3 撤回回执在中断放行后应继续核对并全部退回排队区标已暂停。
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let q = h.service.queue(&h.c.id).await.unwrap();
            let ids: Vec<String> = q["queuedMessages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["paused"] == true)
                .filter_map(|m| m["id"].as_str().map(str::to_owned))
                .collect();
            if ids.len() == 3 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("T10：1 秒内未等到回执的引导，中断后必须继续核对并退回排队区");
}

/// 阶段 0.6 返工（T10，防发中断报错时丢弃已撤回引导的核对）：
/// 发 interrupt 报错时，已撤回的引导也必须先安排核对，再返回错误。
#[tokio::test]
async fn t10_stop_schedules_reconcile_even_when_interrupt_fails() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-t10-err", "撤回成功但随后中断报错的引导")
        .await;
    let uuid = h.last_cli_user_uuid_for_text("撤回成功但随后中断报错的引导");
    {
        let mut st = h.state.lock().unwrap();
        st.cancellable_uuids.insert(uuid);
        // 撤回返回 cancelled: true 后立刻断开连接（无 host_exit），且随后的 attach_only 回 HostError，
        // 使紧接着的 interrupt 返回 Err。
        st.disconnect_after_cancel = true;
        st.attach_script = std::collections::VecDeque::from([MockAttachOutcome::HostError]);
    }
    let stop_res = h
        .service
        .command("stop", &json!({"threadId": h.c.id}), &h.auth)
        .await;
    assert!(
        stop_res.is_err(),
        "中断在通道断开且接不上宿主时应返回错误：{stop_res:?}"
    );

    // 即便 interrupt 返回错误，已撤回的 S-t10-err 也必须已安排后台核对并退回排队区标已暂停。
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let q = h.service.queue(&h.c.id).await.unwrap();
            let list = q["queuedMessages"].as_array().cloned().unwrap_or_default();
            if list
                .iter()
                .any(|m| m["id"] == "S-t10-err" && m["paused"] == true)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("T10：interrupt 报错前必须先安排好已撤回引导的核对");
}

/// 阶段 0.6 返工（T6 Claude 部分，防跨轮次误用下一条消息时间导致“用时 3小时”）：
/// 只有并进当前轮次的 `queued_command` 引导才把上一轮的 `turnCompletedAtMs` 设成该引导的 `sentAtMs`；
/// 上一轮已有自己的结束时间时不改；跨轮次普通用户消息绝不代填上一轮结束时间。
#[test]
fn t6_claude_only_merged_queued_command_sets_previous_turn_completed_at() {
    let turns = project_shared_history(
        &json!({
            "native_status": {"tempo": "idle"},
            "clients": {"u1": "c1", "u2": "c2", "u3": "c3"},
            "messages": [
                {"type": "user", "uuid": "u1", "timestampMs": 1_000, "message": {"content": "首轮"}},
                {"type": "assistant", "uuid": "a1", "timestampMs": 4_000, "message": {"id": "m1",
                    "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "echo 1"}}]}},
                {"type": "user", "uuid": "r1", "timestampMs": 5_000, "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "content": "1"}]}},
                {"type": "user", "uuid": "u2", "timestampMs": 15_000,
                    "attachment": {"type": "queued_command", "source_uuid": "src-2"},
                    "message": {"role": "user", "content": "并进来的引导"}},
                {"type": "assistant", "uuid": "a2", "timestampMs": 20_000, "message": {"id": "m2",
                    "content": [{"type": "text", "text": "完成"}]}},
                {"type": "user", "uuid": "u3", "timestampMs": 10_820_000,
                    "message": {"content": "三小时后的普通新消息"}}
            ]
        }),
        "t6-test",
    );
    assert_eq!(turns.len(), 3);
    assert_eq!(
        turns[0]["turnCompletedAtMs"], 15_000,
        "T6：被 queued_command 引导截断的上一轮必须将其 turnCompletedAtMs 设为引导的 sentAtMs"
    );
    assert!(
        turns[1]["turnCompletedAtMs"].is_null(),
        "T6：跨轮次普通消息绝不能改写上一轮的 turnCompletedAtMs"
    );

    // 上一轮已有自己的 turnCompletedAtMs（turn_duration）时，不改写。
    let with_existing = project_shared_history(
        &json!({
            "native_status": {"tempo": "idle"},
            "clients": {"u1": "c1", "u2": "c2"},
            "messages": [
                {"type": "user", "uuid": "u1", "timestampMs": 1_000, "message": {"content": "首轮"}},
                {"type": "system", "subtype": "turn_duration", "uuid": "d1", "timestampMs": 12_000, "durationMs": 11_000},
                {"type": "user", "uuid": "u2", "timestampMs": 15_000,
                    "attachment": {"type": "queued_command", "source_uuid": "src-2"},
                    "message": {"role": "user", "content": "引导"}}
            ]
        }),
        "t6-keep",
    );
    assert_eq!(
        with_existing[0]["turnCompletedAtMs"], 12_000,
        "T6：上一轮已有结束时间时不得被引导覆盖"
    );
}

/// 阶段 0.6 返工（T16 Claude 部分，防出字途中点停止时实时正文短暂消失）：
/// 流式出字途中点停止，先到 `status == "interrupted"`（含 T7 标了 `_nativeDone: true` 的快照）且缺正式正文条目时，
/// 仍须完整叠加实时正文且状态标为 `interrupted`（非 `inProgress`）；正式条目到达时平滑接替不重复；
/// 下一轮开始或新进程代次到达时清理旧预览，避免串轮。
#[tokio::test]
async fn t16_claude_interrupted_turn_keeps_live_preview_until_canonical_or_next_turn() {
    let (_dir, _auth_dir, service, mut c, _auth, mut rx) = subscribed_fixture().await;
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;
    let proc = mock_passive_process("preview-t16");
    service.processes.lock().await.insert(c.id.clone(), proc);

    // 1) 流式出字
    let mut frame = json!({
        "native_id": c.native_id,
        "clients": {"u1": "c1"},
        "native_status": {"tempo": "active", "state": "working", "sessionAlive": true},
        "messages": [
            {"type": "user", "uuid": "u1", "timestampMs": 1_000, "message": {"content": "请长回复"}}
        ]
    });
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();
    service
        .ingest_shared_preview(
            &c.id,
            "preview-t16",
            &json!({
                "native_user_id": "u1",
                "message_id": "reply-t16",
                "items": [{"index": 0, "text": "写到一半的流式回答"}]
            }),
        )
        .await
        .unwrap();
    while rx.try_recv().is_ok() {}

    // 2) 停止后先到一份 interrupted 且带有 sdk_turn_interrupted（令 _nativeDone: true）但正式正文尚未落盘的快照
    frame["native_status"] = json!({"tempo": "idle", "state": "idle", "sessionAlive": true});
    frame["sdk_turn_interrupted"] = json!({"userUuids": ["u1"], "atMs": 1_800});
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();

    // 确认该轮内部确实已带 _nativeDone: true，验证 SharedPreview::matches 不会因 _nativeDone 误拒叠加或误删 preview。
    let conv_mid = service.conversation(&c.id).await.unwrap();
    assert_eq!(conv_mid.turns.last().unwrap()["_nativeDone"], true);
    assert!(
        conv_mid.live_preview.is_some(),
        "T16：interrupted 且 _nativeDone == true 时，正式条目未落盘前不得清掉 live_preview"
    );

    let hist_mid = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(hist_mid["data"][0]["status"], "interrupted");
    let mid_items = hist_mid["data"][0]["items"].as_array().unwrap();
    assert_eq!(
        mid_items.len(),
        2,
        "T16：停止后正式正文尚未落盘时，必须保留实时流式正文不消失：{mid_items:?}"
    );
    assert_eq!(mid_items[1]["id"], "reply-t16-0");
    assert_eq!(mid_items[1]["text"], "写到一半的流式回答");
    assert_eq!(
        mid_items[1]["status"], "interrupted",
        "T16：叠加到 interrupted 轮次的预览条目状态必须是 interrupted 而非 inProgress"
    );

    // 3) 0.16s 后正式条目落盘到达 -> 平滑接替不重复，live_preview 清理
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "assistant",
        "uuid": "a1",
        "timestampMs": 2_000,
        "message": {"id": "reply-t16", "content": [{"type": "text", "text": "写到一半的流式回答（正式）"}]}
    }));
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();
    let hist_settled = service.history(&json!({"threadId": c.id})).await.unwrap();
    let settled_items = hist_settled["data"][0]["items"].as_array().unwrap();
    assert_eq!(
        settled_items.len(),
        2,
        "T16：正式条目到达后不得重复出现两条正文"
    );
    assert_eq!(settled_items[1]["text"], "写到一半的流式回答（正式）");
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_none(),
        "T16：同编号正式条目接替后应清理 live_preview"
    );

    // 4) 另一轮流式出字被停止且正式条目未到，随后下一轮 u3 开始 -> 必须清理旧预览不串轮
    frame
        .as_object_mut()
        .unwrap()
        .remove("sdk_turn_interrupted");
    frame["clients"]["u2"] = json!("c2");
    frame["native_status"] = json!({"tempo": "active", "state": "working", "sessionAlive": true});
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "user", "uuid": "u2", "timestampMs": 3_000, "message": {"content": "第二轮"}
    }));
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();
    service
        .ingest_shared_preview(
            &c.id,
            "preview-t16",
            &json!({
                "native_user_id": "u2",
                "message_id": "reply-t16-b",
                "items": [{"index": 0, "text": "第二轮未落盘正文"}]
            }),
        )
        .await
        .unwrap();
    frame["native_status"] = json!({"tempo": "idle", "state": "stopped", "sessionAlive": true});
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_some(),
        "第二轮停止后应先保留预览"
    );

    // 开始第三轮 u3 -> 立刻清理第二轮残留预览
    frame["clients"]["u3"] = json!("c3");
    frame["native_status"] = json!({"tempo": "active", "state": "working", "sessionAlive": true});
    frame["messages"].as_array_mut().unwrap().push(json!({
        "type": "user", "uuid": "u3", "timestampMs": 5_000, "message": {"content": "第三轮"}
    }));
    service
        .ingest_shared(&c.id, "preview-t16", &frame)
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_none(),
        "T16：新轮次开始必须清理上一轮旧预览，避免串轮"
    );
    let hist_u3 = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(hist_u3["data"][0]["id"], "c3");
    assert_eq!(hist_u3["data"][0]["items"].as_array().unwrap().len(), 1);

    // 5) 新 generation 接替进程并到达快照时同样清理旧预览
    service
        .ingest_shared_preview(
            &c.id,
            "preview-t16",
            &json!({
                "native_user_id": "u3",
                "message_id": "reply-t16-c",
                "items": [{"index": 0, "text": "第三轮未落盘正文"}]
            }),
        )
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_some()
    );
    let next_proc = mock_passive_process("preview-t16-new-gen");
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), next_proc);
    frame["native_status"] = json!({"tempo": "idle", "state": "stopped", "sessionAlive": true});
    service
        .ingest_shared(&c.id, "preview-t16-new-gen", &frame)
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .live_preview
            .is_none(),
        "T16：新 generation 到达时必须清理旧代次预览"
    );
}

async fn wait_for_paused_queue_item(
    service: &Arc<Claude>,
    thread_id: &str,
    item_id: &str,
    expect_msg: &str,
) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let q = service.queue(thread_id).await.unwrap();
            let list = q["queuedMessages"].as_array().cloned().unwrap_or_default();
            if list
                .iter()
                .any(|m| m["id"] == item_id && m["paused"] == true)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect(expect_msg);
}

/// R2（只读 #2，防停止时 cancel_async_message 瞬错归为 Uncertain 且 CLI 保持存活后永久卡在正文）：
/// 停止时第 1 次撤回报错归 Uncertain，随后 interrupt 成功且 CLI 保持 Alive，后台必须重试 cancel_async_message，
/// 拿到 cancelled: true 后走两遍核对并退回排队区标“已暂停”。
#[tokio::test]
async fn r2_stop_uncertain_cancel_retries_while_cli_alive_and_returns_paused() {
    let h = SteeringChainHarness::new().await;
    h.steer_direct("S-r2", "首撤瞬错的引导").await;
    let uuid = h.last_cli_user_uuid_for_text("首撤瞬错的引导");
    {
        let mut st = h.state.lock().unwrap();
        st.fail_first_cancel_once.insert(uuid.clone());
        st.cancellable_uuids.insert(uuid);
    }
    h.service
        .command("stop", &json!({"threadId": h.c.id}), &h.auth)
        .await
        .unwrap();

    wait_for_paused_queue_item(
        &h.service,
        &h.c.id,
        "S-r2",
        "R2：首撤 Uncertain 且 CLI 保持存活时，后台必须重试撤回并退回排队区标已暂停",
    )
    .await;
    assert!(
        h.service
            .conversation(&h.c.id)
            .await
            .unwrap()
            .remote_queue
            .pending_steering("S-r2")
            .is_none()
    );
}

fn opt055_billed_completed_turn(id: &str, native_uuid: &str, text: &str, started_at: u64) -> Value {
    json!({
        "id": id,
        "status": "completed",
        "turnStartedAtMs": started_at,
        "_nativeUserId": native_uuid,
        "_metricsVersion": 4,
        "_metricsRequests": {
            format!("req-{id}"): {
                "model": "gpt-6.1-sol",
                "inputTokens": 120,
                "outputTokens": 45,
                "steps": 1,
                "requestDurationMs": 320,
                "billingParts": [{ "model": "gpt-6.1-sol", "kind": "input", "tokens": 120 }, { "model": "gpt-6.1-sol", "kind": "output", "tokens": 45 }]
            }
        },
        "items": [
            { "id": format!("u-{id}"), "type": "userMessage", "content": [{ "type": "text", "text": text }] },
            { "id": format!("a-{id}"), "type": "agentMessage", "text": format!("回复：{text}") }
        ]
    })
}

#[tokio::test]
async fn opt055_b1_claude_saved_lock_readonly_and_eviction_leaves_zero_pinned_view_bytes() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    c.turns = crate::turn_list::TurnList::from(vec![opt055_billed_completed_turn(
        "t-pin-1",
        "u-pin-1",
        &"P".repeat(4096),
        1_700_000_001_000,
    )]);
    let id = c.id.clone();
    insert_conversation(&service, &c).await;
    // 释放测试局部变量 c，避免其自身的 staged 强引用干扰 Weak 归零断言。
    drop(c);

    // 路径 A：持 saved.lock().await 只读访问 turns（dirty == false）钉住 view_pin，
    // 在持锁期间触发驱逐（eviction_hook try_lock 拿不到锁），验证释放写锁瞬间 ClaudeSavedGuard::drop 清零权威存档 view_pin。
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    let weak_a = {
        let saved = service.saved.lock().await;
        let conv = saved.conversations.get(&id).unwrap();
        assert_eq!(conv.turns.len(), 1);
        assert!(conv.turns.has_pinned_view());
        let weak = Arc::downgrade(conv.turns.items_arc());
        assert_eq!(service.turn_cache().evict_idle_to_budget(0), 1);
        assert!(
            conv.turns.pinned_view_bytes() > 4000,
            "持锁期间被驱逐且尚未离开写锁时，pinned_view_bytes 应精确暴露悬空强引用字节"
        );
        weak
    };
    assert!(
        weak_a.upgrade().is_none(),
        "ClaudeSavedGuard::drop 退出写锁后，权威存档与读快照两侧的 SharedTurnVec 强引用必须彻底归零"
    );
    let stats_a = service.memory_stats().await;
    assert_eq!(stats_a["pinnedViewSessions"], json!(0));
    assert_eq!(stats_a["pinnedViewBytes"], json!(0));

    // 路径 B：读快照侧触发只读访问钉住 view_pin 后再驱逐，由 eviction_hook 刷新发布快照彻底释放强引用。
    let weak_b = {
        let snap = service.saved.read_snapshot();
        let conv = snap.get(&id).unwrap();
        assert_eq!(conv.turns.len(), 1);
        assert!(conv.turns.has_pinned_view());
        Arc::downgrade(conv.turns.items_arc())
    };
    assert_eq!(service.turn_cache().evict_idle_to_budget(0), 1);
    assert!(
        weak_b.upgrade().is_none(),
        "驱逐钩子刷新读快照后，SharedTurnVec 强引用必须彻底归零"
    );
    let stats_b = service.memory_stats().await;
    assert_eq!(stats_b["pinnedViewSessions"], json!(0));
    assert_eq!(stats_b["pinnedViewBytes"], json!(0));
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);
}

#[tokio::test]
async fn opt055_b2_claude_readonly_endpoints_and_queue_send_state_zero_cold_hydration() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    c.native_clients
        .insert("u-cold-1".into(), "t-cold-1".into());
    c.native_clients
        .insert("u-cold-2".into(), "t-cold-2".into());
    c.turns = crate::turn_list::TurnList::from(vec![
        opt055_billed_completed_turn("t-cold-1", "u-cold-1", "第一轮问题", 1_700_000_010_000),
        opt055_billed_completed_turn("t-cold-2", "u-cold-2", "第二轮问题", 1_700_000_020_000),
    ]);
    insert_conversation(&service, &c).await;

    // 驱逐全部空闲会话至 0 字节，构造纯冷会话前置态。
    let evicted = service.turn_cache().evict_idle_to_budget(0);
    assert!(evicted >= 1);
    let evictions_before = service.turn_cache().stats().evictions;
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);
    assert_eq!(service.test_is_turns_loaded(&c.id), Some(false));

    // 1) /api/read/history（分页 + 单轮 items）不得水合冷会话。
    let hist = service
        .history(&json!({ "threadId": c.id, "cursor": Value::Null, "limit": 10 }))
        .await
        .unwrap();
    assert_eq!(hist["data"].as_array().unwrap().len(), 2);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);
    let turn_items = service
        .history(&json!({ "threadId": c.id, "turnId": "t-cold-1", "scope": "items" }))
        .await
        .unwrap();
    assert_eq!(turn_items["turnId"], json!("t-cold-1"));
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    // 2) /api/read/conversation (detail) 不得水合冷会话，且 historyFingerprint 准确。
    let detail = service.detail(&c.id).await.unwrap();
    assert_eq!(
        detail["thread"]["historyFingerprint"]["turnCount"],
        json!(2)
    );
    assert_eq!(
        detail["thread"]["historyFingerprint"]["latestTurnId"],
        json!("t-cold-2")
    );
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    // 3) /api/read/sessionMetrics 不得水合冷会话，且能从 SQLite 只读算出完整指标。
    let metrics = service.session_metrics(&c.id).await.unwrap();
    assert_eq!(
        metrics["totalTokens"],
        json!(330),
        "冷会话只读指标应汇总 SQLite 中的两轮总 token 用量（2*(120+45)=330）：{metrics}"
    );
    assert_eq!(metrics["inputTokens"], json!(120));
    assert_eq!(metrics["outputTokens"], json!(45));
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    // 4) /api/read/queueSendState（已落盘命中 + 未知未命中）均不得水合冷会话。
    let send_hit = service
        .queue_send_state(&json!({ "threadId": c.id, "clientUserMessageId": "t-cold-2" }))
        .await
        .unwrap();
    assert_eq!(send_hit["deliveryState"], json!("accepted"));
    assert_eq!(send_hit["confirmed"], json!(true));
    assert_eq!(send_hit["sentAtMs"], json!(1_700_000_020_000u64));
    let send_unknown = service
        .queue_send_state(&json!({ "threadId": c.id, "clientUserMessageId": "never-sent" }))
        .await
        .unwrap();
    assert_eq!(send_unknown["deliveryState"], json!("unknown"));
    assert_eq!(send_unknown["confirmed"], json!(false));
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    // 5) 冷会话存在已落盘的 pending_steering 时，prune_confirmed_pending_targets 核销不得水合 TurnSlot。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut_silent(&c.id).unwrap();
        conv.remote_queue
            .upsert_pending_steering(remote_queue::PendingSteering {
                id: "t-cold-2".into(),
                native_uuid: String::new(),
                payload: json!({"prompt": "第二轮问题"}),
                display_content: json!([]),
                created_at: 1_700_000_020_000,
                sent_at_ms: 1_700_000_020_000,
                device_id: "dev-1".into(),
                key_id: "key-1".into(),
                restore_before_ids: Vec::new(),
                verifying_cancel: true,
                released: false,
                cancel_requested: false,
            });
    }
    let remaining = service
        .prune_confirmed_pending_targets(&c.id, &["t-cold-2".into()])
        .await
        .unwrap();
    assert!(
        remaining.is_empty(),
        "冷会话已落盘引导应通过 SQLite 只读核销"
    );
    assert_eq!(
        service.turn_cache().stats().loaded_sessions,
        0,
        "全部只读接口与冷会话核销结束后 loaded_sessions 必须严格为 0"
    );
    assert_eq!(service.turn_cache().stats().evictions, evictions_before);
    let stats = service.memory_stats().await;
    assert_eq!(stats["pinnedViewSessions"], json!(0));
    assert_eq!(stats["pinnedViewBytes"], json!(0));
}

#[tokio::test]
async fn opt055_b2_claude_cold_session_metrics_backfill_does_not_hydrate_turn_slot() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    // 故意不写 _metricsVersion，强制 session_metrics 走 native_fast_reader 回补路径。
    c.turns = crate::turn_list::TurnList::from(vec![json!({
        "id": "t-backfill-1",
        "status": "completed",
        "items": [
            { "id": "u-bf-1", "type": "userMessage", "content": [{ "type": "text", "text": "旧轮" }] },
            { "id": "a-bf-1", "type": "agentMessage", "text": "旧答" }
        ]
    })]);
    insert_conversation(&service, &c).await;
    let frame = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "messages": [
            { "type": "user", "uuid": "u-bf-1", "timestampMs": 1_700_000_001_000u64, "message": { "content": "旧轮" } },
            {
                "type": "assistant",
                "uuid": "a-bf-1",
                "timestampMs": 1_700_000_002_000u64,
                "message": {
                    "id": "msg-bf-1",
                    "model": "gpt-6.1-sol",
                    "content": [{ "type": "text", "text": "旧答" }],
                    "usage": { "input_tokens": 333, "output_tokens": 77 }
                }
            }
        ],
        "clients": { "u-bf-1": "t-backfill-1" },
        "pending": [],
        "requests": {}
    });
    discovery_fixture(&service, json!([]), frame).await;

    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    let metrics = service.session_metrics(&c.id).await.unwrap();
    assert_eq!(metrics["inputTokens"], json!(333));
    assert_eq!(metrics["outputTokens"], json!(77));
    assert_eq!(metrics["totalTokens"], json!(410));
    assert_eq!(
        service.turn_cache().stats().loaded_sessions,
        0,
        "冷会话经 native_fast_reader 回补指标后，持写锁分支绝不得唤醒 TurnSlot"
    );
    let stats = service.memory_stats().await;
    assert_eq!(stats["pinnedViewSessions"], json!(0));
    assert_eq!(stats["pinnedViewBytes"], json!(0));
}

#[tokio::test]
async fn opt055_b3_claude_reconcile_skips_session_turns_load_for_synced_completed_sessions() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&root).unwrap();
    let dir = tempfile::tempdir_in(root).unwrap();

    let service = Claude::open_for_test(dir.path()).unwrap();
    let mut synced_ids = Vec::new();
    for i in 0..5usize {
        let uuid = format!("33333333-3333-4333-8333-{i:012}");
        let id = format!("claude-{uuid}");
        service
            .test_create_conversation_and_save(
                &id,
                &uuid,
                &format!("已同步完成会话-{i}"),
                opt055_billed_completed_turn(
                    &format!("turn-sync-{i}"),
                    &format!("u-sync-{i}"),
                    &"S".repeat(2048),
                    1_700_000_010_000 + i as u64,
                ),
            )
            .await
            .unwrap();
        synced_ids.push(id);
    }
    drop(service);

    // 1) 常规已同步 completed 共享会话重启对账：读取 session_turns 末轮次数必须严格为 0。
    let bridge_clean =
        Arc::new(crate::session_store_bridge::SessionStoreBridge::open_in_dir(dir.path()).unwrap());
    let reopened_clean =
        Claude::new_with_session_store(dir.path(), Arc::clone(&bridge_clean)).unwrap();
    assert_eq!(
        bridge_clean.recovery_last_turn_loads(),
        0,
        "常规已同步 completed 共享会话重启对账不得读取任何 session_turns 大 JSON"
    );
    for id in &synced_ids {
        assert_eq!(reopened_clean.test_is_turns_loaded(id), Some(false));
    }
    drop(reopened_clean);
    drop(bridge_clean);

    // 2) 注入 3 类需要按需单点读取 session_turns 的崩溃窗口/异常会话：
    //    (a) 仅写入 session-store.db、尚未落入 harness.db 的新建会话；
    //    (b) 已有会话在 harness.db 残留 tempo="active"（需核实终态并清空陈旧活跃态）；
    //    (c) 已有会话在 session-store.db 中有更新的 inProgress 末轮。
    let bridge_inject =
        Arc::new(crate::session_store_bridge::SessionStoreBridge::open_in_dir(dir.path()).unwrap());
    let orphan_id = "claude-44444444-4444-4444-8444-000000000001";
    let orphan_meta = crate::session_store_bridge::SessionMetaInput::new(
        orphan_id.to_owned(),
        "claude",
        "claude:local",
        "44444444-4444-4444-8444-000000000001",
        "崩溃窗口孤儿会话",
        1_700_000_090_000,
        1_700_000_095_000,
    );
    let mut dirty = crate::session_store_bridge::TurnDirtyLog::default();
    dirty.mark_full();
    bridge_inject
        .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
            content_generation: bridge_inject.next_mirror_generation_for(
                orphan_id,
                crate::session_store_bridge::MirrorGenerationKind::Content,
            ),
            meta: orphan_meta,
            turns: crate::turn_cache::wrap_turns(vec![opt055_billed_completed_turn(
                "turn-orphan-1",
                "u-orphan-1",
                "仅落盘 SQLite",
                1_700_000_095_000,
            )]),
            dirty: dirty.clone(),
            prev_active_len: None,
            prev_updated_at_ms: None,
        })
        .await
        .unwrap();

    // (b) 篡改 synced_ids[0] 在 harness.db 中的 native_status 为陈旧 active。
    let mut saved_disk: Saved =
        crate::storage::load(dir.path(), crate::storage::Domain::Claude).unwrap();
    saved_disk
        .conversations
        .get_mut_silent(&synced_ids[0])
        .unwrap()
        .native_status = json!({ "tempo": "active" });
    crate::storage::save(dir.path(), crate::storage::Domain::Claude, &saved_disk).unwrap();

    // (c) 往 synced_ids[1] 写入一条更新的 inProgress 末轮到 session-store.db（模拟写入 SQLite 后崩溃）。
    let inprog_meta = crate::session_store_bridge::SessionMetaInput::new(
        synced_ids[1].clone(),
        "claude",
        "claude:local",
        "33333333-3333-4333-8333-000000000001",
        "已同步完成会话-1",
        1_700_000_010_001,
        1_700_000_999_000,
    );
    bridge_inject
        .commit_incremental_sync(crate::session_store_bridge::IncrementalMirrorInput {
            content_generation: bridge_inject.next_mirror_generation_for(
                &synced_ids[1],
                crate::session_store_bridge::MirrorGenerationKind::Content,
            ),
            meta: inprog_meta,
            turns: crate::turn_cache::wrap_turns(vec![json!({
                "id": "turn-inprog-1",
                "status": "inProgress",
                "items": []
            })]),
            dirty,
            prev_active_len: None,
            prev_updated_at_ms: None,
        })
        .await
        .unwrap();
    drop(bridge_inject);

    let bridge_mixed =
        Arc::new(crate::session_store_bridge::SessionStoreBridge::open_in_dir(dir.path()).unwrap());
    let reopened_mixed =
        Claude::new_with_session_store(dir.path(), Arc::clone(&bridge_mixed)).unwrap();
    assert_eq!(
        bridge_mixed.recovery_last_turn_loads(),
        3,
        "仅 3 个异常/未同步会话应按需单点读取 session_turns，其余 3 个常规 completed 会话零读取"
    );
    assert!(reopened_mixed.conversation(orphan_id).await.is_ok());
    assert!(
        reopened_mixed
            .conversation(&synced_ids[0])
            .await
            .unwrap()
            .native_status
            .is_null(),
        "陈旧活跃态应被单点对账清空"
    );
    assert_eq!(
        reopened_mixed
            .conversation(&synced_ids[1])
            .await
            .unwrap()
            .last_turn_status,
        "inProgress"
    );
}

#[tokio::test]
async fn opt055_review_fixes_hot_metrics_staged_evict_cold_backfill_cache_and_deep_queue_send_state()
 {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    c.turns = crate::turn_list::TurnList::from(vec![json!({
        "id": "t-hot-bf-1",
        "status": "completed",
        "items": [
            { "id": "u-hbf-1", "type": "userMessage", "content": [{ "type": "text", "text": "热回补" }] },
            { "id": "a-hbf-1", "type": "agentMessage", "text": "答" }
        ]
    })]);
    insert_conversation(&service, &c).await;
    let frame = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "messages": [
            { "type": "user", "uuid": "u-hbf-1", "timestampMs": 1_700_000_001_000u64, "message": { "content": "热回补" } },
            {
                "type": "assistant",
                "uuid": "a-hbf-1",
                "timestampMs": 1_700_000_002_000u64,
                "message": {
                    "id": "msg-hbf-1",
                    "model": "gpt-6.1-sol",
                    "content": [{ "type": "text", "text": "答" }],
                    "usage": { "input_tokens": 210, "output_tokens": 40 }
                }
            }
        ],
        "clients": { "u-hbf-1": "t-hot-bf-1" },
        "pending": [],
        "requests": {}
    });
    discovery_fixture(&service, json!([]), frame).await;

    // 1) F-3：热会话经 session_metrics 走 untracked_arcs_mut 回补后，必须 commit_to_slot 归还槽位，
    //    随后驱逐必须使 Weak 强引用彻底归零且 pinnedViewBytes == 0。
    let hot_metrics = service.session_metrics(&c.id).await.unwrap();
    assert_eq!(hot_metrics["totalTokens"], json!(250));
    let weak_after_hot = {
        let saved = service.saved.lock().await;
        let conv = saved.conversations.get(&c.id).unwrap();
        assert!(
            !conv.turns.has_staged(),
            "OPT-055 F-3：热会话 session_metrics 回补后不得遗留未提交 staged"
        );
        Arc::downgrade(conv.turns.items_arc())
    };
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert!(
        weak_after_hot.upgrade().is_none(),
        "OPT-055 F-3：热会话回补后驱逐必须彻底释放 SharedTurnVec 强引用"
    );
    let mem = service.memory_stats().await;
    assert_eq!(mem["pinnedViewBytes"], json!(0));

    // 2) F-6：未封顶冷会话连续调用两次 session_metrics，第 2 次必须命中 cold_metrics_backfill_cache，
    //    即使清空假 fast_reader 也不再跨通道重读 JSONL，且 loaded_sessions == 0。
    let (_dir2, service2, mut c2) = fixture();
    c2.shared = true;
    c2.discovered = false;
    c2.turns = crate::turn_list::TurnList::from(vec![json!({
        "id": "t-cold-bf-1",
        "status": "completed",
        "items": [
            { "id": "u-cbf-1", "type": "userMessage", "content": [{ "type": "text", "text": "冷回补" }] },
            { "id": "a-cbf-1", "type": "agentMessage", "text": "冷答" }
        ]
    })]);
    insert_conversation(&service2, &c2).await;
    let frame2 = json!({
        "type": "shared_snapshot",
        "native_id": c2.native_id,
        "messages": [
            { "type": "user", "uuid": "u-cbf-1", "timestampMs": 1_700_000_001_000u64, "message": { "content": "冷回补" } },
            {
                "type": "assistant",
                "uuid": "a-cbf-1",
                "timestampMs": 1_700_000_002_000u64,
                "message": {
                    "id": "msg-cbf-1",
                    "model": "gpt-6.1-sol",
                    "content": [{ "type": "text", "text": "冷答" }],
                    "usage": { "input_tokens": 500, "output_tokens": 50 }
                }
            }
        ],
        "clients": { "u-cbf-1": "t-cold-bf-1" },
        "pending": [],
        "requests": {}
    });
    discovery_fixture(&service2, json!([]), frame2).await;
    assert!(service2.turn_cache().evict_idle_to_budget(0) >= 1);
    let m1 = service2.session_metrics(&c2.id).await.unwrap();
    assert_eq!(m1["totalTokens"], json!(550));
    // OPT-055（R2-2）：在缓存条目写入哨兵 totalTokens=777 与已过期 cacheExpiresAtMs=1000（旧剩余 299000），
    // 验证：① 第 2 次调用命中缓存（返回哨兵 777，0 重读 JSONL）且按实时 now_ms() 重算 cacheRemainingMs == 0；
    //       ② 切换 model 后缓存立即失效（重新走 fast_reader 返回真实 550，绝不返回旧缓存 777）。
    {
        let mut cache = service2.cold_metrics_backfill_cache.lock().unwrap();
        let entry = cache.get_mut(&c2.id).expect("冷会话回补结果应已写入缓存");
        entry.4["totalTokens"] = json!(777u64);
        entry.4["cacheExpiresAtMs"] = json!(1_000u64);
        entry.4["cacheRemainingMs"] = json!(299_000u64);
    }
    let m2 = service2.session_metrics(&c2.id).await.unwrap();
    assert_eq!(
        m2["totalTokens"],
        json!(777),
        "OPT-055 F-6：冷会话第 2 次轮询必须命中 cold_metrics_backfill_cache 避免重读风暴"
    );
    assert_eq!(
        m2["cacheRemainingMs"],
        json!(0),
        "OPT-055 R2-2：命中冷回补缓存时 cacheRemainingMs 必须按实时墙钟归零，不得冻结为旧正值"
    );
    assert_eq!(service2.turn_cache().stats().loaded_sessions, 0);
    {
        let mut saved = service2.saved.lock().await;
        saved.conversations.get_mut_silent(&c2.id).unwrap().model = "claude-opus-4-6".into();
        saved.conversations.touch();
    }
    let m3 = service2.session_metrics(&c2.id).await.unwrap();
    assert_eq!(
        m3["totalTokens"],
        json!(550),
        "OPT-055 R2-2：切换会话模型后 cold_metrics_backfill_cache 必须立即失效并重算最新统计"
    );
    assert_eq!(service2.turn_cache().stats().loaded_sessions, 0);

    // 3) S-1 & S-2：25 轮冷会话查第 0 轮（超过 20 轮窗口）queue_send_state 必须仍返回 accepted；
    //    且同 ID 已落盘轮次不得被残留 pending_steering 遮蔽。
    let (_dir3, service3, mut c3) = fixture();
    c3.shared = true;
    c3.discovered = false;
    let turns25: Vec<Value> = (0..25usize)
        .map(|i| {
            opt055_billed_completed_turn(
                &format!("t-deep-{i}"),
                &format!("u-deep-{i}"),
                &format!("第 {i} 轮正文"),
                1_700_000_000_000 + i as u64 * 1000,
            )
        })
        .collect();
    c3.turns = crate::turn_list::TurnList::from(turns25);
    insert_conversation(&service3, &c3).await;
    {
        let mut saved = service3.saved.lock().await;
        saved
            .conversations
            .get_mut_silent(&c3.id)
            .unwrap()
            .remote_queue
            .upsert_pending_steering(remote_queue::PendingSteering {
                id: "t-deep-24".into(),
                native_uuid: String::new(),
                payload: json!({ "prompt": "陈旧引导壳" }),
                display_content: json!([]),
                created_at: 1_700_000_024_000,
                sent_at_ms: 1_700_000_024_000,
                device_id: "dev-1".into(),
                key_id: "key-1".into(),
                restore_before_ids: Vec::new(),
                verifying_cancel: false,
                released: false,
                cancel_requested: false,
            });
    }
    assert!(service3.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service3.turn_cache().stats().loaded_sessions, 0);

    let deep_qss = service3
        .queue_send_state(&json!({ "threadId": c3.id, "clientUserMessageId": "t-deep-0" }))
        .await
        .unwrap();
    assert_eq!(
        deep_qss["deliveryState"],
        json!("accepted"),
        "OPT-055 S-2：冷会话超过 20 轮的历史 client_id 应通过全量 turn_ids 索引准确确认"
    );
    let item_resp = service3
        .history(&json!({ "threadId": c3.id, "scope": "items", "turnId": "t-deep-24" }))
        .await
        .unwrap();
    assert_eq!(
        item_resp["data"].as_array().unwrap().len(),
        2,
        "OPT-055 S-1：冷会话查单轮 turnItems 必须返回 SQLite 已落盘完整原生轮，不得被残留 pending_steering 遮蔽"
    );
    assert_eq!(service3.turn_cache().stats().loaded_sessions, 0);

    // 4) R2-3：第 1 遍 `prune_confirmed_pending_targets` 遇 `Syncing` 返回 `Err` 时，
    //    `reconcile_released_pending_steerings_locked` 必须清零 `verifying_cancel` 并返回 `Ok(false)`，绝不锁死后台重试。
    let _seen_r23 = fake_process(&service3, &c3.id, json!({ "ok": true })).await;
    let proc_r23 = service3
        .processes
        .lock()
        .await
        .get(&c3.id)
        .cloned()
        .unwrap();
    // 推进 SQLite 期望代次但不提交，令冷读进入 `FreshReadSource::Syncing` 触发 pass 1 返回 Err。
    let _ = service3.session_store.next_mirror_generation_for(
        &c3.id,
        crate::session_store_bridge::MirrorGenerationKind::Content,
    );
    let settled_r23 = service3
        .reconcile_released_pending_steerings_locked(
            &c3.id,
            &["t-deep-24".to_owned()],
            Some(&proc_r23),
        )
        .await
        .unwrap();
    assert!(
        !settled_r23,
        "OPT-055 R2-3：第 1 遍遇 Syncing 失败必须返回 Ok(false) 供后台退避重试"
    );
    let ps_r23 = service3
        .conversation(&c3.id)
        .await
        .unwrap()
        .remote_queue
        .pending_steering("t-deep-24")
        .cloned()
        .expect("未核销引导应保留在 pending_steerings 中等待后续重试");
    assert!(
        !ps_r23.verifying_cancel,
        "OPT-055 R2-3：第 1 遍失败退出前必须清零 verifying_cancel，严禁永久锁死后台重试循环"
    );
    assert_eq!(service3.turn_cache().stats().loaded_sessions, 0);
}

#[tokio::test]
async fn opt055_rw1_claude_cold_cache_respects_active_state_and_realtime_expiry() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    let future_ts = now_ms().saturating_sub(1_000);
    let mut turn =
        opt055_billed_completed_turn("t-rw1-cl-0", "u-rw1-cl-0", "实时倒计时", future_ts);
    {
        let mut tm = elves_protocol_types::TurnMut::new(&mut turn);
        tm.set_metrics_requests(json!({
            "req-rw1-ttl": {
                "inputTokens": 200,
                "outputTokens": 40,
                "steps": 1,
                "cacheCreationTokens": 100,
                "billingParts": [],
                "requestDurationMs": 80,
                "observedAtMs": future_ts,
                "cacheObservedAtMs": future_ts,
                "cacheExpiry": {
                    "observedAtMs": future_ts,
                    "expiresAtMs": future_ts + 300_000,
                    "ttlMs": 300_000,
                    "source": "response"
                }
            }
        }));
    }
    c.turns = crate::turn_list::TurnList::from(vec![turn]);
    let id = c.id.clone();
    insert_conversation(&service, &c).await;
    drop(c);

    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    let loads0 = service.session_store.unhydrated_session_turns_loads();
    let m1 = service.session_metrics(&id).await.unwrap();
    let loads1 = service.session_store.unhydrated_session_turns_loads();
    assert_eq!(loads1 - loads0, 1, "首次冷统计应读 1 次 unhydrated");
    let rem1 = m1["cacheRemainingMs"].as_u64().unwrap_or(0);
    assert!(rem1 > 0, "首次冷统计应有正向 cacheRemainingMs，实测：{m1}");

    tokio::time::sleep(Duration::from_millis(25)).await;
    let m2 = service.session_metrics(&id).await.unwrap();
    assert_eq!(
        service.session_store.unhydrated_session_turns_loads(),
        loads1,
        "第 2 次非活跃冷统计必须命中冷缓存（+0 次 SQLite 读取）"
    );
    let rem2 = m2["cacheRemainingMs"].as_u64().unwrap_or(u64::MAX);
    assert!(
        rem2 < rem1,
        "命中冷缓存后 cacheRemainingMs 必须随实时墙钟递减（rem1={rem1}, rem2={rem2}）"
    );

    // 切入活跃态（shared + tempo == active -> active() == true）后，绝不得误用非活跃冷缓存。
    {
        let mut saved = service.saved.lock().await;
        let conv = saved.conversations.get_mut(&id).unwrap();
        conv.native_status = json!({ "tempo": "active" });
        assert!(conv.active());
    }
    let _m_active = service.session_metrics(&id).await.unwrap();
    assert_eq!(
        service.session_store.unhydrated_session_turns_loads(),
        loads1 + 1,
        "活跃态会话必须绕过冷缓存重读，绝不复用非活跃静态基线"
    );
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);
}

#[tokio::test]
async fn opt055_rw_review_fixes_claude_synthetic_turn_same_updated_at_and_blocked_active() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.discovered = false;
    let base_ts = 1_700_200_000_000u64;

    // 1) F-6（B3）：25 轮会话第 0 轮与第 24 轮为无 userMessage 的非用户合成事件轮，第 1 轮为真实用户轮；
    //    无论近 20 轮还是深历史，冷态 queue_send_state 与热态必须 100% 一致（绝不对合成轮误判 accepted）。
    let mut turns = Vec::with_capacity(25);
    for idx in 0..25usize {
        let ts = base_ts + idx as u64 * 1000;
        let turn = if idx == 0 || idx == 24 {
            json!({
                "id": if idx == 0 { "syn-deep-0" } else { "syn-recent-24" },
                "status": "completed",
                "turnStartedAtMs": ts,
                "items": [{
                    "id": format!("a-syn-{idx}"),
                    "type": "agentMessage",
                    "text": format!("合成事件轮 {idx}")
                }]
            })
        } else {
            opt055_billed_completed_turn(
                &format!("real-turn-{idx}"),
                &format!("u-real-{idx}"),
                &format!("真实用户消息 {idx}"),
                ts,
            )
        };
        turns.push(turn);
    }
    c.turns = crate::turn_list::TurnList::from(turns);
    let id = c.id.clone();
    insert_conversation(&service, &c).await;
    drop(c);

    // 热态基准 vs 冷态校验。
    for syn_id in ["syn-deep-0", "syn-recent-24"] {
        let hot = service
            .queue_send_state(&json!({ "threadId": id, "clientUserMessageId": syn_id }))
            .await
            .unwrap();
        assert_eq!(hot["deliveryState"], json!("unknown"));
    }
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    for syn_id in ["syn-deep-0", "syn-recent-24"] {
        let cold = service
            .queue_send_state(&json!({ "threadId": id, "clientUserMessageId": syn_id }))
            .await
            .unwrap();
        assert_eq!(
            cold["confirmed"],
            json!(false),
            "合成事件轮 {syn_id} 冷态绝不得误判 confirmed=true：{cold}"
        );
        assert_eq!(
            cold["deliveryState"],
            json!("unknown"),
            "合成事件轮 {syn_id} 冷态必须与热态一致返回 unknown：{cold}"
        );
    }
    let cold_real = service
        .queue_send_state(&json!({ "threadId": id, "clientUserMessageId": "real-turn-1" }))
        .await
        .unwrap();
    assert_eq!(cold_real["confirmed"], json!(true));
    assert_eq!(cold_real["deliveryState"], json!("accepted"));
    assert_eq!(cold_real["sentAtMs"], json!(base_ts + 1000));
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    // 2) F-3（A2+B4）：先写入冷缓存，随后保持 updated_at 不变追加新 500-token 轮并驱逐回冷态，
    //    content_generation / turns_rev 必须击穿旧缓存反映新总计。
    let (_dir2, service2, mut c2) = fixture();
    c2.shared = true;
    c2.discovered = false;
    c2.turns = crate::turn_list::TurnList::from(vec![opt055_billed_completed_turn(
        "t-same-ts-0",
        "u-same-ts-0",
        "首轮",
        base_ts,
    )]);
    let id2 = c2.id.clone();
    insert_conversation(&service2, &c2).await;
    drop(c2);
    assert!(service2.turn_cache().evict_idle_to_budget(0) >= 1);

    let m_before = service2.session_metrics(&id2).await.unwrap();
    let total_before = m_before["totalTokens"].as_u64().unwrap();
    assert!(total_before > 0);
    {
        let mut t_extra =
            opt055_billed_completed_turn("t-same-ts-1", "u-same-ts-1", "同时间戳新轮", base_ts);
        elves_protocol_types::TurnMut::new(&mut t_extra).set_metrics_requests(json!({
            "req-extra-500": {
                "inputTokens": 400,
                "outputTokens": 100,
                "steps": 1,
                "billingParts": [],
                "requestDurationMs": 90
            }
        }));
        service2
            .change(|saved| {
                let conv = saved.conversations.get_mut(&id2).unwrap();
                let frozen_ts = conv.updated_at;
                conv.turns.push(t_extra);
                conv.updated_at = frozen_ts;
                Ok(())
            })
            .await
            .unwrap();
    }
    assert!(service2.turn_cache().evict_idle_to_budget(0) >= 1);
    let m_after = service2.session_metrics(&id2).await.unwrap();
    assert_eq!(
        m_after["totalTokens"].as_u64().unwrap(),
        total_before + 500,
        "同 updated_at 下追加轮次必须因内容代次推进击穿冷缓存，实测：{m_after}"
    );

    // 3) F-4（A3）：共享会话在冷态（turns 未加载）收到外部 tempo == "blocked" 且末轮 inProgress 时，
    //    绝不得误写入静态冷缓存，且连续两次调用间 durationMs 持续递增不冻结。
    let (_dir3, service3, mut c3) = fixture();
    c3.shared = true;
    c3.discovered = false;
    c3.native_status = json!({ "tempo": "idle" });
    c3.last_turn_status = "inProgress".into();
    let started_ms = now_ms().saturating_sub(2_000);
    let mut blocked_turn = json!({
        "id": "t-blocked-live",
        "status": "inProgress",
        "turnStartedAtMs": started_ms,
        "items": [{
            "id": "u-blocked-live",
            "type": "userMessage",
            "content": [{ "type": "text", "text": "等待审批" }]
        }]
    });
    {
        let mut tm = elves_protocol_types::TurnMut::new(&mut blocked_turn);
        tm.set_metrics_version(4);
        tm.set_metrics_requests(json!({
            "req-blocked": {
                "inputTokens": 100,
                "outputTokens": 20,
                "steps": 1,
                "billingParts": [],
                "requestDurationMs": 80
            }
        }));
    }
    c3.turns = crate::turn_list::TurnList::from(vec![blocked_turn]);
    let id3 = c3.id.clone();
    insert_conversation(&service3, &c3).await;
    drop(c3);
    assert!(service3.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service3.turn_cache().stats().loaded_sessions, 0);
    {
        let mut saved = service3.saved.lock().await;
        let conv = saved.conversations.get_mut(&id3).unwrap();
        conv.native_status = json!({ "tempo": "blocked", "needs": "permission prompt" });
        conv.last_turn_status = "inProgress".into();
        // 关键前置：冷态下 conv.active() 因 loaded_arc() == None 返回 false，正依赖冷态活跃判定守住不误缓存。
        assert!(!conv.active());
    }

    let bl0 = service3.session_store.unhydrated_session_turns_loads();
    let bm1 = service3.session_metrics(&id3).await.unwrap();
    let d1 = bm1["durationMs"].as_u64().unwrap_or(0);
    assert!(d1 >= 1_500, "审批等待冷态应实时计算 durationMs：{bm1}");
    tokio::time::sleep(Duration::from_millis(30)).await;
    let bm2 = service3.session_metrics(&id3).await.unwrap();
    let d2 = bm2["durationMs"].as_u64().unwrap_or(0);
    assert!(
        d2 > d1,
        "审批等待冷态 durationMs 必须随时间递增不冻结（d1={d1}, d2={d2}）"
    );
    assert_eq!(
        service3.session_store.unhydrated_session_turns_loads() - bl0,
        2,
        "tempo==blocked + inProgress 冷态绝不得命中或写入静态冷缓存"
    );
    assert_eq!(service3.turn_cache().stats().loaded_sessions, 0);
}

#[derive(Default)]
struct Opt046CountingBackend {
    spawn_cli_calls: std::sync::atomic::AtomicUsize,
    spawn_reader_calls: std::sync::atomic::AtomicUsize,
    host_alive: std::sync::atomic::AtomicBool,
    retired_usage_on_close: std::sync::Mutex<Option<Value>>,
}

#[async_trait::async_trait]
impl sdk::Backend for Opt046CountingBackend {
    async fn spawn_cli(&self, _spec: &sdk::CliSpec) -> anyhow::Result<sdk::Io> {
        self.spawn_cli_calls
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let (peer_to_cli, mut cli_in) = tokio::io::duplex(64 * 1024);
        let (mut cli_out, cli_to_peer) = tokio::io::duplex(64 * 1024);
        let alive = self.host_alive.load(std::sync::atomic::Ordering::Acquire);
        tokio::spawn(async move {
            let mut reader = BufReader::new(&mut cli_in);
            let mut line = String::new();
            if alive {
                let _ = tokio::io::AsyncWriteExt::write_all(
                    &mut cli_out,
                    b"{\"type\":\"host_hello\",\"pid\":4242,\"state\":\"idle\"}\n",
                )
                .await;
                let _ = tokio::io::AsyncWriteExt::flush(&mut cli_out).await;
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    if let Ok(frame) = serde_json::from_str::<Value>(&line) {
                        if frame["type"] == "host_stop" || frame["type"] == "host_kill" {
                            let _ = tokio::io::AsyncWriteExt::write_all(
                                &mut cli_out,
                                b"{\"type\":\"host_exit\",\"code\":0,\"error\":\"\"}\n",
                            )
                            .await;
                            let _ = tokio::io::AsyncWriteExt::flush(&mut cli_out).await;
                            break;
                        }
                        if frame["type"] == "control_request" {
                            let req_id = frame["request_id"].as_str().unwrap_or("");
                            let sub = frame["request"]["subtype"].as_str().unwrap_or("");
                            let payload = match sub {
                                "initialize" => {
                                    json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]}],"commands":[]})
                                }
                                _ => json!({}),
                            };
                            let resp = json!({"type":"control_response","response":{"subtype":"success","request_id":req_id,"response":payload}});
                            let _ = tokio::io::AsyncWriteExt::write_all(
                                &mut cli_out,
                                format!("{resp}\n").as_bytes(),
                            )
                            .await;
                            let _ = tokio::io::AsyncWriteExt::flush(&mut cli_out).await;
                        }
                    }
                    line.clear();
                }
            } else {
                let _ = tokio::io::AsyncWriteExt::write_all(
                    &mut cli_out,
                    b"{\"type\":\"host_exit\",\"code\":0,\"error\":\"\"}\n",
                )
                .await;
                let _ = tokio::io::AsyncWriteExt::flush(&mut cli_out).await;
            }
        });
        Ok(sdk::Io {
            writer: Box::new(peer_to_cli),
            reader: Box::new(cli_to_peer),
            stderr: None,
            guard: Box::new(()),
        })
    }

    async fn spawn_reader(
        &self,
        native_id: &str,
        _last_offset: u64,
        _last_inode: u64,
    ) -> anyhow::Result<sdk::ReaderTransport> {
        self.spawn_reader_calls
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let (peer_to_reader, mut reader_in) = tokio::io::duplex(64 * 1024);
        let (mut reader_out, reader_to_peer) = tokio::io::duplex(64 * 1024);
        let nid = native_id.to_owned();
        let retired = self.retired_usage_on_close.lock().unwrap().clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(&mut reader_in);
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line).await {
                if n == 0 {
                    if let Some(usage_row) = retired.clone() {
                        opt046_write_json_line(
                            &mut reader_out,
                            &opt046_idle_shared_snapshot(&nid, Some(usage_row)),
                        )
                        .await;
                    }
                    break;
                }
                if let Ok(frame) = serde_json::from_str::<Value>(&line)
                    && frame["type"] == "control_request"
                {
                    let req_id = frame["request_id"].as_str().unwrap_or("");
                    let sub = frame["request"]["subtype"].as_str().unwrap_or("");
                    if sub == "shared_sync" {
                        opt046_write_json_line(
                            &mut reader_out,
                            &opt046_idle_shared_snapshot(&nid, None),
                        )
                        .await;
                    }
                    let resp = json!({"type":"control_response","response":{"subtype":"success","request_id":req_id,"response":{"contextConfiguration":{}}}});
                    opt046_write_json_line(&mut reader_out, &resp).await;
                }
                line.clear();
            }
        });
        Ok(sdk::ReaderTransport::Pipe(sdk::Io {
            writer: Box::new(peer_to_reader),
            reader: Box::new(reader_to_peer),
            stderr: None,
            guard: Box::new(()),
        }))
    }
}

fn opt046_idle_shared_snapshot(nid: &str, retired: Option<Value>) -> Value {
    let mut snap = json!({
        "type": "shared_snapshot",
        "native_id": nid,
        "native_status": {"tempo": "idle", "sessionAlive": false, "sessionStatus": "idle"},
        "messages": [],
        "clients": {},
        "pending": [],
        "requests": {},
        "updated_at": 2000
    });
    if let Some(usage_row) = retired {
        snap["retired_usage"] = json!([usage_row]);
    }
    snap
}

async fn opt046_write_json_line(out: &mut tokio::io::DuplexStream, frame: &Value) {
    let _ = tokio::io::AsyncWriteExt::write_all(out, format!("{frame}\n").as_bytes()).await;
    let _ = tokio::io::AsyncWriteExt::flush(out).await;
}

fn opt046_prepare_idle_managed_conv(c: &mut Conversation, turns: Vec<Value>) {
    c.shared = true;
    c.resumed = true;
    c.discovered = false;
    c.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    c.last_turn_status = "completed".into();
    c.turns = turns.into();
}

#[tokio::test]
async fn opt046_1b1_reconnect_level_based_zero_idle_activation_and_zero_stopped_wake() {
    let (directory, service, template) = fixture();
    let backend = Arc::new(Opt046CountingBackend::default());
    *service.sdk_backend_override.lock().unwrap() = Some(backend.clone());
    *service.test_configured_claude_mode.lock().unwrap() = Some("default".into());
    *service.test_running_wsl.lock().unwrap() = Some(vec![TEST_WSL_DISTRIBUTION.into()]);
    let catalog_key = format!("{}\n{}", template.config.instance_id(), template.linux_cwd);
    service.sdk_catalogs.lock().await.insert(
        catalog_key,
        (
            Instant::now(),
            json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]}],"commands":[]}),
        ),
    );
    for idx in 0..100 {
        let mut c = template.clone();
        c.id = format!("claude-{}", uuid::Uuid::new_v4());
        c.native_id = uuid::Uuid::new_v4().to_string();
        opt046_prepare_idle_managed_conv(
            &mut c,
            vec![json!({
                "id": format!("turn-{idx}"),
                "status": "completed",
                "items": [
                    {"id": format!("u-{idx}"), "type": "userMessage", "content": [{"type":"text","text":"hi"}]},
                    {"id": format!("a-{idx}"), "type": "agentMessage", "text": "ok", "status": "completed"}
                ]
            })],
        );
        insert_conversation(&service, &c).await;
    }
    service.flush().await.unwrap();
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 100);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);

    let writes_before = crate::storage::test_changes(directory.path());
    service.reconcile_startup_now().await;
    service.flush().await.unwrap();

    assert_eq!(
        service.processes.lock().await.len(),
        0,
        "A1-4：100 条已完成托管历史会话（discovered=false）reconnect 激活进程必须为 0"
    );
    assert_eq!(
        backend
            .spawn_reader_calls
            .load(std::sync::atomic::Ordering::Acquire),
        0,
        "A1-4：已完成历史会话不得启动任何 SdkReader"
    );
    assert_eq!(
        service.turn_cache().stats().loaded_sessions,
        0,
        "A1-4：reconnect 期间冷会话 TurnSlot 加载数必须为 0"
    );
    assert_eq!(
        crate::storage::test_changes(directory.path()),
        writes_before,
        "A1-4：100 条已完成历史会话 reconnect 后 SQLite/主存档写入必须为 0"
    );

    // 场景 2：Running 实例中存在遗留 running 会话但宿主已退出（HostExited）→ 尾同步后立即钝化归零。
    let mut exited_conv = template.clone();
    exited_conv.id = format!("claude-{}", uuid::Uuid::new_v4());
    exited_conv.native_id = uuid::Uuid::new_v4().to_string();
    exited_conv.shared = true;
    exited_conv.resumed = true;
    exited_conv.discovered = false;
    exited_conv.native_status =
        json!({"tempo":"active","sessionAlive":true,"sessionStatus":"busy"});
    exited_conv.last_turn_status = "inProgress".into();
    exited_conv.compaction_model_restore = Some(CompactionModelRestore {
        original_model: "opus-restored".into(),
        original_effort: "high".into(),
        compaction_model: "haiku-temp".into(),
        command_id: "cmd-restore".into(),
    });
    exited_conv.model = "haiku-temp".into();
    exited_conv.turns.clear();
    insert_conversation(&service, &exited_conv).await;

    backend
        .host_alive
        .store(false, std::sync::atomic::Ordering::Release);
    service.reconcile_startup_now().await;
    assert!(
        backend
            .spawn_reader_calls
            .load(std::sync::atomic::Ordering::Acquire)
            >= 1,
        "Running WSL 中遗留活跃会话必须执行 attach_only 探测"
    );
    assert_eq!(
        service.processes.lock().await.len(),
        0,
        "A1-4：HostExited 会话完成尾同步与恢复结算后必须立即钝化归零"
    );
    assert_eq!(
        service.actor_state(&exited_conv.id),
        reclaim::ClaudeActorState::Passivated
    );
    let settled_exited = service.conversation(&exited_conv.id).await.unwrap();
    assert_eq!(settled_exited.model, "opus-restored");
    assert!(settled_exited.compaction_model_restore.is_none());

    // 场景 3：Stopped WSL 中存在遗留 active 会话 → 零唤醒，离线结算为 idle 并标 external_transcript_dirty = true。
    let mut stopped_conv = template.clone();
    stopped_conv.id = format!("claude-{}", uuid::Uuid::new_v4());
    stopped_conv.native_id = uuid::Uuid::new_v4().to_string();
    stopped_conv.shared = true;
    stopped_conv.resumed = true;
    stopped_conv.discovered = false;
    stopped_conv.config = WslConfig {
        distribution: "opt046-stopped-reconcile".into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    stopped_conv.native_status =
        json!({"tempo":"active","sessionAlive":true,"sessionStatus":"busy"});
    stopped_conv.last_turn_status = "inProgress".into();
    stopped_conv.turns.clear();
    insert_conversation(&service, &stopped_conv).await;

    let spawn_before = backend
        .spawn_reader_calls
        .load(std::sync::atomic::Ordering::Acquire);
    let wake_before =
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test("opt046-stopped-reconcile");
    service.reconcile_startup_now().await;
    assert_eq!(
        backend
            .spawn_reader_calls
            .load(std::sync::atomic::Ordering::Acquire),
        spawn_before,
        "Stopped WSL 启动对账绝不得拉起任何进程"
    );
    assert_eq!(
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test("opt046-stopped-reconcile"),
        wake_before,
        "Stopped WSL 启动对账 wake_count 增量必须为 0"
    );
    let settled_stopped = service.conversation(&stopped_conv.id).await.unwrap();
    assert_eq!(settled_stopped.native_status["tempo"], "idle");
    assert!(settled_stopped.external_transcript_dirty);
}

#[tokio::test]
async fn opt046_1b2_apply_shared_snapshot_ignores_process_generation_and_preserves_cold_turn_slot()
{
    let (directory, service, mut c) = fixture();
    opt046_prepare_idle_managed_conv(&mut c, Vec::new());
    insert_conversation(&service, &c).await;

    let frame = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "native_status": {"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"},
        "messages": [
            {"type":"user","uuid":"u-1","timestamp":1000,"message":{"content":"hello"}},
            {"type":"assistant","uuid":"a-1","timestamp":1500,"message":{"id":"msg-1","model":"test-model","content":[{"type":"text","text":"world"}]}},
            {"type":"system","subtype":"turn_duration","timestamp":1600,"durationMs":600}
        ],
        "clients": {},
        "pending": [],
        "requests": {},
        "updated_at": 1600
    });
    service
        .apply_shared_snapshot(&c.id, "gen-old", &frame, json!({}), false)
        .await
        .unwrap();
    service.flush().await.unwrap();

    // 1) 驱逐为冷会话（0 字节 TurnSlot）后，以新 generation 重放同一份原生快照：零击穿 TurnSlot、零重写 SQLite。
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert_eq!(service.turn_cache().stats().loaded_sessions, 0);
    let writes_before = crate::storage::test_changes(directory.path());
    service
        .apply_shared_snapshot(&c.id, "gen-restarted-new", &frame, json!({}), false)
        .await
        .unwrap();
    service.flush().await.unwrap();

    assert_eq!(
        service.turn_cache().stats().loaded_sessions,
        0,
        "1-b2：相同历史快照（仅新 generation _process 变化）不得击穿冷会话 TurnSlot"
    );
    assert_eq!(
        crate::storage::test_changes(directory.path()),
        writes_before,
        "1-b2：仅 _process 代次变化不得触发重写 SQLite 或主存档"
    );

    // 2) 热会话状态下再以第三个 generation 重放同一份历史快照：turns.rev 不递增、不标脏重写。
    let rev_before = {
        let saved = service.saved.lock().await;
        let conv = saved.conversations.get(&c.id).unwrap();
        assert_eq!(conv.turns.len(), 1);
        conv.turns.policy().rev
    };
    service
        .apply_shared_snapshot(&c.id, "gen-restarted-third", &frame, json!({}), false)
        .await
        .unwrap();
    let rev_after = service
        .saved
        .lock()
        .await
        .conversations
        .get(&c.id)
        .unwrap()
        .turns
        .policy()
        .rev;
    assert_eq!(
        rev_after, rev_before,
        "1-b2：热会话仅 _process 代次差异不得标脏 turns 触发重写 SQLite"
    );
}

#[tokio::test]
async fn opt046_1b3_1b4_passivation_drains_tail_retired_usage_settles_compaction_and_reactivates_safely()
 {
    let (_dir, _auth_dir, service, mut c, auth, _events) = subscribed_fixture().await;
    let backend = Arc::new(Opt046CountingBackend::default());
    backend
        .host_alive
        .store(true, std::sync::atomic::Ordering::Release);
    *backend.retired_usage_on_close.lock().unwrap() = Some(json!({
        "type": "assistant",
        "uuid": "tail-retired-answer-1",
        "message": {
            "id": "req-tail-retired-1",
            "model": "test-model",
            "usage": {
                "input_tokens": 321,
                "output_tokens": 123
            }
        }
    }));
    *service.sdk_backend_override.lock().unwrap() = Some(backend.clone());
    *service.test_configured_claude_mode.lock().unwrap() = Some("default".into());
    *service.test_running_wsl.lock().unwrap() = Some(vec![TEST_WSL_DISTRIBUTION.into()]);
    let catalog_key = format!("{}\n{}", c.config.instance_id(), c.linux_cwd);
    service.sdk_catalogs.lock().await.insert(
        catalog_key,
        (
            Instant::now(),
            json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]},{"value":"opus-orig","supportedEffortLevels":["high"]}],"commands":[]}),
        ),
    );

    c.shared = true;
    c.resumed = true;
    c.discovered = false;
    c.model = "haiku-temp".into();
    c.effort = "low".into();
    c.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    c.last_turn_status = "completed".into();
    c.compaction_model_restore = Some(CompactionModelRestore {
        original_model: "opus-orig".into(),
        original_effort: "high".into(),
        compaction_model: "haiku-temp".into(),
        command_id: "cmp-tail".into(),
    });
    c.turns.clear();
    insert_conversation(&service, &c).await;
    service.flush().await.unwrap();

    // 1) 激活会话：因残留 compaction_model_restore（HardPin ④），常规 30s 巡检绝不误钝化。
    let proc = {
        let lock = crate::keyed_locks::keyed_lock(&service.locks, &c.id).await;
        let _guard = lock.lock().await;
        let (p, _) = service
            .ensure_active_process_locked(
                &c.id,
                &c,
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            )
            .await
            .unwrap();
        p
    };
    service.set_actor_idle_for_test(
        &c.id,
        &c.config.instance_id(),
        true,
        Duration::from_secs(600),
    );
    assert_eq!(
        service.reclaim_passivation_tick().await,
        0,
        "A1-5：存在 compaction_model_restore（HardPin ④）时巡检不得误钝化"
    );

    // 2) 进入 Draining 尾帧排空并验证并发请求在同把会话锁上安全衔接单飞重激活。
    let lock = crate::keyed_locks::keyed_lock(&service.locks, &c.id).await;
    let drain_guard = lock.lock_owned().await;
    let svc_concurrent = service.clone();
    let tid_concurrent = c.id.clone();
    let auth_concurrent = auth.clone();
    let concurrent_send = tokio::spawn(async move {
        // 并发请求进入同一把会话锁：必然等待 Draining 完整收口落回 Passivated 后再单飞重激活，绝不写向半关旧连接。
        let _ = svc_concurrent
            .command(
                "warmSession",
                &json!({"threadId": tid_concurrent}),
                &auth_concurrent,
            )
            .await
            .unwrap();
    });
    tokio::task::yield_now().await;

    let passivated = service
        .drain_and_passivate_locked(
            &c.id,
            &proc,
            reclaim::PassivationReason::HotStandbyTtl,
            false,
        )
        .await
        .unwrap();
    assert!(passivated);
    assert_eq!(
        service.actor_state(&c.id),
        reclaim::ClaudeActorState::Passivated
    );
    assert!(!service.processes.lock().await.contains_key(&c.id));

    let after_drain = service.conversation(&c.id).await.unwrap();
    assert!(
        after_drain
            .spent_requests
            .contains_key("req-tail-retired-1"),
        "A1-5：钝化等待读泵自然 EOF 必须完整计入末帧 retired_usage，实测：{:?}",
        after_drain.spent_requests
    );
    assert!(
        after_drain.compaction_model_restore.is_none(),
        "A1-5：Draining 必须离线落盘结清 compaction_model_restore"
    );
    assert_eq!(
        after_drain.model, "opus-orig",
        "A1-5：离线结清后会话模型必须已还原为原模型"
    );
    assert_eq!(after_drain.effort, "high");

    // 释放会话锁，放行等待中的并发重激活请求。
    drop(drain_guard);
    concurrent_send.await.unwrap();
    assert!(
        service.processes.lock().await.contains_key(&c.id),
        "A1-5：Draining 释放会话锁后并发请求必须安全单飞重激活新连接"
    );
    assert_eq!(
        service.actor_state(&c.id),
        reclaim::ClaudeActorState::Active
    );
}

#[tokio::test]
async fn opt046_1b5_release_clears_processes_and_terminal_release_passivates_session() {
    let (_directory, service, c, _calls) = shared_discovery_fixture(Some(
        json!({"tempo":"idle","sessionAlive":true,"sessionStatus":"idle"}),
    ))
    .await;
    let _idle =
        scripted_process(&service, &c.id, json!({"shared_shutdown":{"stopped":true}})).await;

    service.test_holders.lock().unwrap().clear();
    service.release_for_terminal(&c.id).await.unwrap();
    assert!(
        !service.processes.lock().await.contains_key(&c.id),
        "A1-6：release_for_terminal 成功后必须从 self.processes 摘除会话"
    );
    assert_eq!(
        service.actor_state(&c.id),
        reclaim::ClaudeActorState::Passivated,
        "A1-6：release_for_terminal 成功后会话必须回落 Passivated"
    );

    // release() 必须清空 self.processes 并置进程失活。
    let proc_live = mock_passive_process("live-before-release");
    service
        .processes
        .lock()
        .await
        .insert(c.id.clone(), proc_live.clone());
    service.release().await;
    assert!(
        service.processes.lock().await.is_empty(),
        "A1-6：release() 必须清空 self.processes"
    );
    assert!(
        !proc_live.channel.live.load(Ordering::Acquire),
        "A1-6：release() 必须停止并标记全部会话进程失活"
    );
    assert!(
        !service.accepting(),
        "A1-6：release() 后 accepting() 为 false 以退出 750ms drain_remote_queues 循环"
    );
}

#[tokio::test]
async fn opt046_1b5_stopped_wsl_reads_sqlite_without_wake_and_metrics_skip_backfill() {
    let (_dir, service, mut c) = fixture();
    let stopped_distro = "opt046-stopped-claude-1b5";
    let _override_guard =
        crate::wsl_gateway::wake_policy::override_wsl_running_for_test(stopped_distro, false);
    c.shared = true;
    c.resumed = true;
    c.discovered = false;
    c.config = WslConfig {
        distribution: stopped_distro.into(),
        user: "elves-test".into(),
        executable: "/home/elves-test/.local/bin/claude".into(),
    };
    c.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    c.last_turn_status = "completed".into();
    c.turns = vec![json!({
        "id": "turn-cached-1",
        "status": "completed",
        "items": [
            {"id": "u-1", "type": "userMessage", "content": [{"type":"text","text":"离线问题"}]},
            {"id": "a-1", "type": "agentMessage", "text": "离线缓存回答", "status": "completed"}
        ]
    })]
    .into();
    insert_conversation(&service, &c).await;
    service.flush().await.unwrap();
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);

    let wake_before =
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(stopped_distro);
    let hist = service
        .history(&json!({"threadId": c.id}))
        .await
        .expect("Stopped WSL 有 SQLite 缓存时读历史必须直接成功");
    assert_eq!(hist["data"].as_array().unwrap().len(), 1);
    assert_eq!(
        hist["wslStopped"],
        json!(true),
        "A1-7：Stopped WSL 直读 SQLite 时必须携带 wslStopped: true 离线提示"
    );

    let detail = service
        .detail(&c.id)
        .await
        .expect("Stopped WSL 读 detail 必须直接成功且零唤醒");
    assert_eq!(detail["thread"]["wslStopped"], json!(true));

    let metrics = service
        .session_metrics(&c.id)
        .await
        .expect("Stopped WSL 冷会话 session_metrics 不得尝试拉起 WSL 补读");
    assert_eq!(metrics["wslStopped"], json!(true));
    assert_eq!(
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(stopped_distro),
        wake_before,
        "A1-7：Stopped WSL 读历史/详情/统计全程 wake_count 增量必须为 0"
    );
}

#[tokio::test]
async fn opt046_1b5_discovered_false_passivated_session_syncs_external_update_and_keeps_custom_title()
 {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.resumed = true;
    c.discovered = false;
    c.title = "我的自定义标题".into();
    c.native_title = String::new();
    c.updated_at = 1000;
    c.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    c.last_turn_status = "completed".into();
    c.turns = vec![json!({
        "id": "u-1",
        "status": "completed",
        "items": [
            {"id": "u-1", "type": "userMessage", "content": [{"type":"text","text":"首轮"}]},
            {"id": "a-1", "type": "agentMessage", "text": "首轮回复", "status": "completed"}
        ]
    })]
    .into();
    insert_conversation(&service, &c).await;

    let external_rows = json!([{
        "nativeId": c.native_id,
        "cwd": c.linux_cwd,
        "title": "外部 CLI 试图覆盖的新标题",
        "createdAt": 1000,
        "updatedAt": 5000,
        "model": "test-model",
        "effort": "low",
        "nativeStatus": {"tempo": "idle"}
    }]);
    let updated_snapshot = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "native_status": {"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"},
        "messages": [
            {"type":"user","uuid":"u-1","timestamp":1000,"message":{"content":"首轮"}},
            {"type":"assistant","uuid":"a-1","timestamp":1200,"message":{"id":"m-1","model":"test-model","content":[{"type":"text","text":"首轮回复"}]}},
            {"type":"system","subtype":"turn_duration","timestamp":1300,"durationMs":300},
            {"type":"user","uuid":"u-2","timestamp":4000,"message":{"content":"外部 CLI 续聊"}},
            {"type":"assistant","uuid":"a-2","timestamp":4900,"message":{"id":"m-2","model":"test-model","content":[{"type":"text","text":"外部 CLI 回复"}]}},
            {"type":"system","subtype":"turn_duration","timestamp":5000,"durationMs":900}
        ],
        "clients": {},
        "pending": [],
        "requests": {},
        "updated_at": 5000
    });
    let calls = discovery_fixture(&service, external_rows.clone(), updated_snapshot).await;
    let sidebar = json!({"recent":[],"pinnedThreads":[],"projects":[]});

    // 1) discover 扫到外部更新：对 discovered=false 钝化会话标 external_transcript_dirty=true 且绝不覆盖自定义标题。
    service
        .register_native_sessions(&c.config, external_rows.as_array().unwrap(), &sidebar)
        .await
        .unwrap();
    let marked = service.conversation(&c.id).await.unwrap();
    assert!(
        marked.external_transcript_dirty,
        "A1-7：发现外部更新时必须为 discovered=false 钝化会话标记 external_transcript_dirty"
    );
    assert_eq!(
        marked.title, "我的自定义标题",
        "自定义标题不得被原生发现覆盖"
    );

    // 2) 打开 history 按需同步外部新轮次，同步后清零 external_transcript_dirty 且自定义标题不丢。
    let hist = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(
        hist["data"].as_array().unwrap().len(),
        2,
        "A1-7：discovered=false 钝化会话打开 history 必须按需同步到外部新增轮次"
    );
    let synced = service.conversation(&c.id).await.unwrap();
    assert_eq!(synced.title, "我的自定义标题");
    assert!(!synced.external_transcript_dirty);
    let read_calls_after_sync = calls
        .lock()
        .await
        .iter()
        .filter(|req| req["subtype"] == "read_history")
        .count();
    assert_eq!(read_calls_after_sync, 1);

    // 3) 再次打开 history 且无外部新变更：不得重复触发 read_history。
    let _ = service.history(&json!({"threadId": c.id})).await.unwrap();
    let read_calls_second = calls
        .lock()
        .await
        .iter()
        .filter(|req| req["subtype"] == "read_history")
        .count();
    assert_eq!(read_calls_second, 1);
}

async fn cold_shared_fixture() -> (tempfile::TempDir, Arc<Claude>, Conversation) {
    let (dir, service, mut c) = fixture();
    c.shared = true;
    c.resumed = true;
    c.turns.clear();
    c.last_turn_status = "completed".into();
    c.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    insert_conversation(&service, &c).await;
    (dir, service, c)
}

#[tokio::test]
async fn opt046_review_cold_digest_catches_prior_turn_change_and_handles_deferred_output() {
    let (_dir, service, c) = cold_shared_fixture().await;

    let big_output = "Z".repeat(8192);
    let make_frame = |first_reply: &str, second_output: &str| {
        json!({
            "type": "shared_snapshot",
            "native_id": c.native_id,
            "native_status": {"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"},
            "messages": [
                {"type":"user","uuid":"u-1","timestamp":1000,"message":{"content":"第一轮"}},
                {"type":"assistant","uuid":"a-1","timestamp":1100,"message":{"id":"m-1","model":"test-model","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":first_reply}]}},
                {"type":"system","subtype":"turn_duration","timestamp":1200,"durationMs":100},
                {"type":"user","uuid":"u-2","timestamp":2000,"message":{"content":"第二轮"}},
                {"type":"assistant","uuid":"a-2","timestamp":2100,"message":{"id":"m-2","model":"test-model","content":[{"type":"tool_use","id":"tool-1","name":"Bash","input":{"command":"echo hi"}}]}},
                {"type":"user","uuid":"u-2-res","timestamp":2200,"message":{"content":[{"type":"tool_result","tool_use_id":"tool-1","content":second_output}]}},
                {"type":"assistant","uuid":"a-2-end","timestamp":2300,"message":{"id":"m-3","model":"test-model","content":[{"type":"text","text":"完成"}]}},
                {"type":"system","subtype":"turn_duration","timestamp":2400,"durationMs":200}
            ],
            "clients": {},
            "pending": [],
            "requests": {},
            "updated_at": 2400
        })
    };

    // 1) 首帧同步（含末轮 >4KB 拆离大输出 + 实时 first_tokens 写入 firstTokenMs）落盘并驱逐 TurnSlot 为冷态。
    let mut frame1_with_ft = make_frame("初版第一轮回答", &big_output);
    frame1_with_ft["first_tokens"] = json!({
        "session_id": c.native_id,
        "messages": [{"message_id": "m-1", "first_token_ms": 420}]
    });
    service
        .apply_shared_snapshot(&c.id, "gen-1", &frame1_with_ft, json!({}), false)
        .await
        .unwrap();
    let stored_ft = service
        .conversation(&c.id)
        .await
        .unwrap()
        .turns
        .first()
        .and_then(|t| {
            elves_protocol_types::TurnRef::new(t)
                .metrics_request("m-1")
                .and_then(|req| req["firstTokenMs"].as_u64())
        });
    assert_eq!(
        stored_ft,
        Some(420),
        "首帧 first_tokens 必须真实写入首轮请求指标 firstTokenMs=420"
    );
    service.flush().await.unwrap();
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .projected_turns_digest
            != 0,
        "首次同步必须写入裸盘面全轮次内容摘要"
    );

    // 2) 新代次 gen-2 相同磁盘内容到达（不含 first_tokens、且末轮含拆离大输出）：必须命中冷摘要快路径，零击穿 TurnSlot。
    let frame1 = make_frame("初版第一轮回答", &big_output);
    service
        .apply_shared_snapshot(&c.id, "gen-2", &frame1, json!({}), false)
        .await
        .unwrap();
    assert_eq!(
        service.turn_cache().stats().loaded_sessions,
        0,
        "含 firstTokenMs 与拆离大输出的未变冷会话换代重连不得击穿 TurnSlot"
    );

    // 3) 仅修改第 1 轮（非末轮）正文、末轮完全不变：全轮次摘要变化，必须回退同步并持久化更新，绝不静默丢数据！
    let frame_prior_changed = make_frame("更新后的第一轮回答", &big_output);
    service
        .apply_shared_snapshot(&c.id, "gen-3", &frame_prior_changed, json!({}), false)
        .await
        .unwrap();
    let hist = service.history(&json!({"threadId": c.id})).await.unwrap();
    let first_turn = hist["data"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == "u-1")
        .expect("历史分页应包含第一轮 u-1");
    let first_turn_str = first_turn.to_string();
    assert!(
        first_turn_str.contains("更新后的第一轮回答"),
        "前序轮次变更必须被全轮次摘要捕获并落盘，实际：{first_turn_str}"
    );
}

#[tokio::test]
async fn opt046_review_stale_background_over_4h_passivates_via_peer_shutdown() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.resumed = true;
    c.turns.clear();
    c.last_turn_status = "completed".into();
    // 模拟一个已僵死 >4h 的后台任务（HardPin ⑤ 已放行，但底层 peer 仍有 background_work 标记）。
    let stale_start = now_ms().saturating_sub(4 * 3600 * 1000 + 60_000);
    c.native_status = json!({
        "tempo": "idle",
        "sessionStatus": "idle",
        "sessionAlive": true,
        "backgroundTasks": 1,
        "backgroundTaskItems": [{"id": "bg-stale", "startedAtMs": stale_start}]
    });
    insert_conversation(&service, &c).await;
    service.flush().await.unwrap();

    // 构造模拟 Peer 通道：普通 shared_shutdown 返回 background_work 拒绝，仅收到 allowStaleBackground=true 时放行停止。
    let (host_w, peer_r) = tokio::io::duplex(4096);
    let (mut peer_w, host_r) = tokio::io::duplex(4096);
    let saw_allow_stale = Arc::new(AtomicBool::new(false));
    let saw_flag = Arc::clone(&saw_allow_stale);
    tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let mut lines = BufReader::new(peer_r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if v["type"] == "control_request" {
                let subtype = v["request"]["subtype"].as_str().unwrap_or("");
                let response = match subtype {
                    "initialize" => json!({"models":[],"commands":[]}),
                    "shared_shutdown" => {
                        let allow = v["request"]["allowStaleBackground"] == true;
                        saw_flag.store(allow, Ordering::Release);
                        if allow {
                            json!({"stopped": true})
                        } else {
                            json!({"stopped": false, "reason": "background_work"})
                        }
                    }
                    _ => json!({}),
                };
                let resp = json!({
                    "type": "control_response",
                    "response": {"subtype": "success", "request_id": v["request_id"], "response": response}
                });
                let _ = peer_w.write_all(format!("{resp}\n").as_bytes()).await;
                let _ = peer_w.flush().await;
            }
        }
    });
    let catalog = json!({"models":[{"value":"test-model","supportedEffortLevels":["low"]}],"commands":[],"permissionModes":["default"]});
    let proc = service
        .launch_io(&c, host_w, host_r, None, None, Some(catalog), true)
        .await
        .unwrap();
    service.processes.lock().await.insert(c.id.clone(), proc);
    service.set_actor_idle_for_test(
        &c.id,
        &c.config.instance_id(),
        true,
        Duration::from_secs(360),
    );

    let passivated = service.reclaim_passivation_tick().await;
    assert_eq!(
        passivated, 1,
        "超过 4h 的僵死后台任务必须成功钝化，不得陷入无限拒绝死循环"
    );
    assert!(
        saw_allow_stale.load(Ordering::Acquire),
        "应向 shared_shutdown 传递 allowStaleBackground=true"
    );
    assert!(!service.processes.lock().await.contains_key(&c.id));
}

#[tokio::test]
async fn opt046_must1_stopped_wsl_models_and_skills_degrade_without_wake() {
    let distro = "opt046-must1-claude-stopped";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let (dir, service, mut c) = fixture();
    // 注入已建档停机 WSL 环境（含 claude_home），使 model_visibility -> is_claude_instance_api_mode
    // 真实走到 target.path（\\wsl.localhost\<distro>\...\settings.json），彻底杜绝 404 短路假绿。
    let wsl_env = crate::preferences::test_wsl_environment(distro);
    crate::preferences::fixture_environments(dir.path(), vec![wsl_env.clone()]).await;
    c.config = WslConfig {
        distribution: distro.into(),
        user: "elves-test".into(),
        executable: "/usr/local/bin/claude".into(),
    };
    c.shared = true;
    c.resumed = true;
    c.model = "claude-sonnet-4-5".into();
    c.effort = "high".into();
    c.turns.set(vec![json!({
        "id": "turn-m1",
        "status": "completed",
        "items": [{"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "hello"}]}]
    })]);
    insert_conversation(&service, &c).await;
    service.flush().await.unwrap();

    let before_wakes = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let before_blocked =
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    // 0) 验证 is_claude_instance_api_mode 在已建档停机 WSL 下必经 read_file_with_policy(RequireRunning) 拦截，零 9P 穿透。
    let inst_id = c.config.instance_id();
    let b_pre_api =
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    assert!(!crate::instance_settings::is_claude_instance_api_mode(
        &[wsl_env],
        &inst_id
    ));
    assert!(
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro)
            > b_pre_api,
        "is_claude_instance_api_mode 必须经 guard_wsl_unc_path_sync(RequireRunning) 门控 9P 读取"
    );
    // 1) 无缓存停机 WSL：detail / history / session_models(true, true) / models_in(true) / skills_in(true) 全部 Ok + wslStopped=true + 0 唤醒。
    let detail = service.detail(&c.id).await.unwrap();
    let history = service.history(&json!({"threadId": c.id})).await.unwrap();
    assert_eq!(detail["thread"]["wslStopped"], true);
    assert_eq!(history["wslStopped"], true);

    let sm = service.session_models(&c.id, true, true).await.unwrap();
    assert_eq!(sm["ok"], true);
    assert_eq!(sm["wslStopped"], true);
    assert_eq!(sm["catalogComplete"], false);
    assert_eq!(sm["defaultModel"], "claude-sonnet-4-5");

    let mi = service
        .models_in(c.config.clone(), &c.cwd, true)
        .await
        .unwrap();
    assert_eq!(mi["ok"], true);
    assert_eq!(mi["wslStopped"], true);
    assert_eq!(mi["catalogComplete"], false);

    let sk_err = service
        .skills_in(c.config.clone(), &c.cwd, true)
        .await
        .unwrap_err();
    assert_eq!(
        sk_err.downcast_ref::<ApiError>().map(ApiError::status_code),
        Some(503),
        "无缓存停机 WSL 调用 skills_in 必须返回 503 避免毒化前端 1h/7d 缓存"
    );
    assert!(
        service.skill_metadata.lock().await.is_empty(),
        "停机降级不得写入 5 分钟成功缓存"
    );

    // 1b) 命中合法内存缓存时返回缓存并标 wslStopped=true，不唤醒 WSL。
    let sk_key = super::skills::catalog_key(&c.config, &c.cwd);
    service.skill_metadata.lock().await.insert(
        sk_key,
        (
            Instant::now(),
            json!({"ok": true, "backend": "claude", "data": [{"name": "review"}]}),
        ),
    );
    let sk_cached = service
        .skills_in(c.config.clone(), &c.cwd, true)
        .await
        .unwrap();
    assert_eq!(sk_cached["wslStopped"], true);
    assert_eq!(sk_cached["data"][0]["name"], "review");

    // 2) 有 L2 持久化模型缓存时优先返回缓存并标 catalogComplete=false + wslStopped=true，不触发后台刷新唤醒。
    let inst_id = c.config.instance_id();
    let cached_models = json!({
        "ok": true,
        "backend": "claude",
        "data": [{"id": "claude-opus-4-1", "model": "claude-opus-4-1", "displayName": "Opus 4.1"}]
    });
    let epoch = service.catalog_store.epoch();
    service
        .catalog_store
        .commit_fresh(&inst_id, epoch, cached_models, |v| {
            crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
                &inst_id,
                "claude",
                v,
                crate::model_catalog_cache::PersistedCatalogExtras::default(),
            )
        })
        .await;
    let sm_cached = service.session_models(&c.id, true, true).await.unwrap();
    assert_eq!(sm_cached["wslStopped"], true);
    assert_eq!(sm_cached["catalogComplete"], false);
    assert_eq!(sm_cached["data"][0]["id"], "claude-opus-4-1");

    // 3) 网关计数真源：底层 spawn_supervised_wsl_command 在 RequireRunning 下必被拦住，绝不绕过网关。
    let cmd = Claude::wsl(&c.config).unwrap();
    assert!(
        Claude::spawn_supervised_wsl_command(
            &c.config,
            cmd,
            "must1-gate-probe",
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .is_err()
    );

    crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(
        distro,
        before_wakes,
        before_blocked,
        6,
    );
}

#[tokio::test]
async fn opt046_r2_must2_claude_active_send_and_create_allow_wake_and_passive_stays_blocked() {
    use crate::wsl_gateway::{WakePolicy, WakeReason};
    let distro = "opt046-r2m2-claude-active";
    let _stopped = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
    let (_dir, service, mut c) = fixture();
    c.config = WslConfig {
        distribution: distro.into(),
        user: "elves-test".into(),
        executable: "/usr/local/bin/claude".into(),
    };
    c.linux_cwd = "/home/elves-test/proj".into();

    let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
    let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    let err_cat_ro = service
        .probe_sdk_catalog_with_policy(&c, WakePolicy::RequireRunning)
        .await
        .unwrap_err();
    assert!(
        err_cat_ro
            .chain()
            .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>())
    );
    let err_reader_ro = match service
        .native_fast_reader_with_policy(&c.config, WakePolicy::RequireRunning)
        .await
    {
        Err(err) => err,
        Ok(_) => panic!("被动 native_fast_reader_with_policy 停机时不得放行"),
    };
    assert!(
        err_reader_ro
            .chain()
            .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>())
    );
    crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 2);

    // 1b) 启动对账 spawn_for_reconcile 在 sdk_catalogs 命中缓存且 WSL 停机时，
    //     claude_modes / sdk_scripts / spawn_reader / configured_claude_mode 全链路必须严格 0 唤醒。
    service.sdk_catalogs.lock().await.insert(
        format!("{}\n{}", c.config.instance_id(), c.linux_cwd),
        (Instant::now(), json!({"models": []})),
    );
    let _ = service.spawn_for_reconcile(&c).await;
    assert_eq!(
        crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro),
        w0,
        "被动 spawn_for_reconcile 绝不得唤醒停机 WSL"
    );

    let b1 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
    let active = WakePolicy::AllowWake(WakeReason::UserSendOrCreate);
    if let Err(err) = service.probe_sdk_catalog_with_policy(&c, active).await {
        assert!(
            !err.chain()
                .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>()),
            "主动 probe_sdk_catalog 不得返回 WslStoppedError：{err:#}"
        );
    }
    let active_reader = service
        .native_fast_reader_with_policy(&c.config, active)
        .await
        .expect("主动 native_fast_reader_with_policy 应返回 WslSidecar 句柄而非 WslStoppedError");
    if let Err(err) = active_reader
        .control(
            json!({"subtype": "holders", "native_id": c.native_id, "own": []}),
            None,
        )
        .await
    {
        assert!(
            !err.chain()
                .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>()),
            "主动 WslSidecar 快通道不得返回 WslStoppedError：{err:#}"
        );
    }
    assert_eq!(
        crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro),
        b1
    );
    assert!(crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro) >= w0 + 1);
}

#[tokio::test]
async fn opt046_must5_cold_snapshot_distinguishes_deferred_output_from_background_flag() {
    let (_dir, service, c) = cold_shared_fixture().await;

    // 1) 存量单轮（projected_turns_digest == 0）含 >4KB 拆离大输出（StoredTurn.has_deferred_output == true）：
    //    即使单轮且 turn_id 一致，也必须退出冷快路径回退完整比对（避免把拆离预览误当未变或漏补摘要）。
    let big_output = "D".repeat(8192);
    let deferred_frame = json!({
        "type": "shared_snapshot",
        "native_id": c.native_id,
        "native_status": {"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"},
        "messages": [
            {"type":"user","uuid":"u-defer","timestamp":1000,"message":{"content":"查大输出"}},
            {"type":"assistant","uuid":"a-defer-1","timestamp":1100,"message":{"id":"md-1","model":"test-model","content":[{"type":"tool_use","id":"td-1","name":"Bash","input":{"command":"cat big"}}]}},
            {"type":"user","uuid":"u-defer-res","timestamp":1200,"message":{"content":[{"type":"tool_result","tool_use_id":"td-1","content":big_output}]}},
            {"type":"assistant","uuid":"a-defer-2","timestamp":1300,"message":{"id":"md-2","model":"test-model","content":[{"type":"text","text":"ok"}]}},
            {"type":"system","subtype":"turn_duration","timestamp":1400,"durationMs":100}
        ],
        "clients": {},
        "pending": [],
        "requests": {},
        "updated_at": 1400
    });
    service
        .apply_shared_snapshot(&c.id, "gen-d1", &deferred_frame, json!({}), false)
        .await
        .unwrap();
    service.flush().await.unwrap();
    // 模拟历史存量会话（projected_turns_digest == 0）并驱逐为冷态：
    // 即使传入与存储裁剪视图完全一致的 projected，因 StoredTurn.has_deferred_output == true 也必须退出冷快路径。
    service
        .change(|saved| {
            saved
                .conversations
                .get_mut_silent(&c.id)
                .unwrap()
                .projected_turns_digest = 0;
            Ok(())
        })
        .await
        .unwrap();
    assert!(service.turn_cache().evict_idle_to_budget(0) >= 1);
    let deferred_page = service
        .session_store
        .query_history_page(c.id.clone(), None, 1, false)
        .await
        .unwrap();
    assert!(
        deferred_page.turns_desc[0].has_deferred_output,
        "前置校验：>4KB 大输出必须触发 StoredTurn.has_deferred_output == true"
    );
    let same_as_stored_stub = vec![deferred_page.turns_desc[0].clone().into_internal_turn()];
    let deferred_conv = service.conversation(&c.id).await.unwrap();
    assert!(
        service
            .check_cold_snapshot_unchanged(
                &c.id,
                &deferred_conv,
                &deferred_frame,
                &same_as_stored_stub,
                1,
            )
            .await
            .is_none(),
        "has_deferred_output == true 的存量单轮（即使与裁剪视图相等）必须退出冷快路径"
    );
    service
        .apply_shared_snapshot(&c.id, "gen-d2", &deferred_frame, json!({}), false)
        .await
        .unwrap();
    assert!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .projected_turns_digest
            != 0,
        "含 has_deferred_output 的存量单轮回退完整比对后必须补写摘要"
    );

    // 2) 存量单轮（projected_turns_digest == 0）仅含后台任务普通回执字段 `outputTruncated: true`（无拆离大输出）：
    //    必须正常命中冷快路径，零击穿 TurnSlot。
    let (_dir2, service2, mut c2) = fixture();
    c2.shared = true;
    c2.resumed = true;
    c2.last_turn_status = "completed".into();
    c2.native_status = json!({"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"});
    let bg_frame = json!({
        "type": "shared_snapshot",
        "native_id": c2.native_id,
        "native_status": {"tempo":"idle","sessionAlive":false,"sessionStatus":"idle"},
        "messages": [
            {"type":"user","uuid":"u-bg","timestamp":1000,"message":{"content":"后台任务"}},
            {"type":"assistant","uuid":"a-bg","timestamp":1100,"message":{"id":"mb-1","model":"test-model","content":[{"type":"text","text":"已完成"}]}},
            {"type":"system","subtype":"turn_duration","timestamp":1200,"durationMs":100}
        ],
        "clients": {},
        "pending": [],
        "requests": {},
        "updated_at": 1200
    });
    insert_conversation(&service2, &c2).await;
    service2
        .apply_shared_snapshot(&c2.id, "gen-b1", &bg_frame, json!({}), false)
        .await
        .unwrap();
    // 给落盘的普通条目挂上后台任务回执字段 `outputTruncated: true`（非 `_outputTruncated` 拆离标记）并清零摘要。
    service2
        .change(|saved| {
            let conv = saved.conversations.get_mut_silent(&c2.id).unwrap();
            let mut turns = conv
                .turns
                .as_arcs()
                .iter()
                .map(|t| (**t).clone())
                .collect::<Vec<_>>();
            turns[0]["items"][1]["outputTruncated"] = json!(true);
            conv.turns.set(turns);
            conv.projected_turns_digest = 0;
            Ok(())
        })
        .await
        .unwrap();
    service2.flush().await.unwrap();
    assert!(service2.turn_cache().evict_idle_to_budget(0) >= 1);
    // 构造与存储完全一致的 projected：校验冷快路径不被普通 `outputTruncated: true` 误拦截。
    let stored_page = service2
        .session_store
        .query_history_page(c2.id.clone(), None, 1, false)
        .await
        .unwrap();
    assert!(!stored_page.turns_desc[0].has_deferred_output);
    let projected_same = vec![stored_page.turns_desc[0].clone().into_internal_turn()];
    let conv_snap = service2.conversation(&c2.id).await.unwrap();
    assert!(
        service2
            .check_cold_snapshot_unchanged(&c2.id, &conv_snap, &bg_frame, &projected_same, 1,)
            .await
            .is_some(),
        "仅含后台任务普通 outputTruncated=true 的存量单轮必须命中冷快路径"
    );
    assert_eq!(service2.turn_cache().stats().loaded_sessions, 0);
}

#[tokio::test]
async fn opt046_2b3_runtime_ingest_shared_delta_merges_and_resyncs_on_mismatch() {
    let (_dir, service, mut c) = fixture();
    c.shared = true;
    c.turns.clear();
    insert_conversation(&service, &c).await;

    let calls = scripted_process(&service, &c.id, json!({"shared_sync": {}})).await;
    let generation = service
        .processes
        .lock()
        .await
        .get(&c.id)
        .unwrap()
        .channel
        .generation
        .clone();

    // 1) 首帧 FullSnapshot 建立 (offset=100, inode=555) 基线
    service
        .ingest(
            &c.id,
            &generation,
            json!({
                "type": "shared_snapshot",
                "native_id": c.native_id,
                "offset": 100,
                "inode": 555,
                "native_status": {"tempo":"idle","sessionAlive":true,"sessionStatus":"idle"},
                "messages": [
                    {"type":"user","uuid":"u-d1","timestamp":1000,"message":{"content":"第一问"}},
                    {"type":"assistant","uuid":"a-d1","timestamp":1100,"message":{"id":"m1","model":"test-model","content":[{"type":"text","text":"第一答"}]}},
                    {"type":"system","subtype":"turn_duration","timestamp":1200,"durationMs":100}
                ],
                "history_head": "head-1",
                "clients": {},
                "pending": [],
                "requests": {},
                "updated_at": 1200
            }),
        )
        .await
        .unwrap();
    assert_eq!(service.conversation(&c.id).await.unwrap().turns.len(), 1);

    // 2) 衔接的 shared_delta (100 -> 260, inode=555)：增量追加第 2 轮
    service
        .ingest(
            &c.id,
            &generation,
            json!({
                "type": "shared_delta",
                "base_offset": 100,
                "new_offset": 260,
                "inode": 555,
                "appended_messages": [
                    {"type":"user","uuid":"u-d2","timestamp":2000,"message":{"content":"第二问"}},
                    {"type":"assistant","uuid":"a-d2","timestamp":2100,"message":{"id":"m2","model":"test-model","content":[{"type":"text","text":"第二答"}]}},
                    {"type":"system","subtype":"turn_duration","timestamp":2200,"durationMs":100}
                ],
                "tail_meta": {
                    "native_id": c.native_id,
                    "history_head": "head-2",
                    "updated_at": 2200
                }
            }),
        )
        .await
        .unwrap();
    let after_delta = service.conversation(&c.id).await.unwrap();
    assert_eq!(after_delta.turns.len(), 2);
    assert_eq!(after_delta.native_history_head, "head-2");

    // 3) 偏移失配的 shared_delta (base_offset=999 != 260)：不脏改历史，异步发送 shared_sync(full_snapshot=true)
    service
        .ingest(
            &c.id,
            &generation,
            json!({
                "type": "shared_delta",
                "base_offset": 999,
                "new_offset": 1200,
                "inode": 555,
                "appended_messages": [
                    {"type":"user","uuid":"u-bad","timestamp":3000,"message":{"content":"坏数据"}}
                ],
                "tail_meta": {"history_head": "head-bad"}
            }),
        )
        .await
        .unwrap();
    assert_eq!(service.conversation(&c.id).await.unwrap().turns.len(), 2);
    assert_eq!(
        service
            .conversation(&c.id)
            .await
            .unwrap()
            .native_history_head,
        "head-2"
    );
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if calls
            .lock()
            .await
            .iter()
            .any(|req| req["subtype"] == "shared_sync" && req["full_snapshot"] == true)
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "偏移失配后必须在 2s 内触发 shared_sync(full_snapshot=true) 重同步"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[test]
fn opt046_d13_map_sidecar_cold_passive_skipped_preserves_error_chain_and_http_status() {
    let mapped = super::discovery::map_sidecar_claude_error(
        crate::wsl_sidecar::SidecarError::ColdPassiveSkipped {
            distro: "wsl-d13".to_owned(),
        },
    );
    assert!(
        mapped
            .chain()
            .any(|e| e.is::<super::discovery::SidecarColdPassiveSkippedError>()),
        "D-13：ColdPassiveSkipped 必须保留类型化标记供 external_writers 静默短路"
    );
    let api = mapped
        .downcast_ref::<ApiError>()
        .expect("外层仍应保留 ApiError 供非静默路径映射状态码");
    assert_eq!(api.status_code(), 503);
}
