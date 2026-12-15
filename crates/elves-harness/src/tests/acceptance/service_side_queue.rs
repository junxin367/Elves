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
    controller.engines.codex().release().await;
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
    let (listener, address) = bind_loopback_tokio_listener().await;
    let port = address.port();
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
    install_codex_process(controller, &mut command).await;
    controller.engines.codex().prepare().await.unwrap();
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
    let main = call_ok(
        &authorization,
        "create",
        json!({"prompt":"PARENT_NATIVE_CONTEXT","model":"gpt-6-astra"}),
    )
    .await;
    let parent = main["threadId"].as_str().unwrap();
    completed(&authorization, parent).await;
    controller
        .engines
        .codex()
        .start_test_turn(
            json!({"threadId":parent,"input":[{"type":"text","text":"PARENT_PLAN_MODE"}],
                "collaborationMode":{"mode":"plan","settings":{"model":"gpt-6-astra",
                    "reasoning_effort":"low","developer_instructions":null}}}),
            &authorization,
        )
        .await
        .unwrap();
    completed(&authorization, parent).await;
    let id = create_side_thread_ok(&authorization, parent).await;
    send_message_ok(
        &authorization,
        &id,
        "SIDE_NATIVE_INPUT",
        Some("native-side-send"),
    )
    .await;
    let history = completed(&authorization, &id).await;
    assert!(history.to_string().contains("SIDE_NATIVE_INPUT"));
    assert!(history.to_string().contains("SIDE_NATIVE_REPLY"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    let side_usage = call_ok(&authorization, "sessionMetrics", json!({"threadId": id})).await;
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
                    && item["tools"]
                        .as_array()
                        .is_some_and(|tools| tools.iter().any(|tool| tool["name"] == "functions"))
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
    call_ok(&authorization, "compact", json!({"threadId": id})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    read_history_ok(&authorization, &id).await;
    delay.store(5000, Ordering::SeqCst);
    send_message_ok(
        &authorization,
        &id,
        "CLOSE_RUNNING_SIDE",
        Some("native-side-stop"),
    )
    .await;
    let closed = close_side_ok(&authorization, &id, parent).await;
    assert_eq!(closed["closed"], true);
    let gone = call_err(&authorization, "thread", json!({"threadId": id})).await;
    assert_eq!(api_error_status(&gone), 410);
    let _ = read_thread_ok(&authorization, parent).await;
    delay.store(0, Ordering::SeqCst);
    write_persistent_sides_pref(directory.path(), true);
    if controller
        .engines
        .codex()
        .require_persistent_sides()
        .await
        .is_err()
    {
        let failure = call_err(
            &authorization,
            "createSideThread",
            json!({"threadId": parent}),
        )
        .await;
        assert!(failure.to_string().contains("升级"), "{failure}");
        disable_and_release_codex(controller).await;
        server.abort();
        let _ = server.await;
        eprintln!("原生侧边验收：旧引擎临时侧边通过，持久侧边在创建前提示升级");
        return;
    }
    let persistent = call_ok(
        &authorization,
        "createSideThread",
        json!({"threadId": parent}),
    )
    .await;
    let persistent_id = persistent["threadId"].as_str().unwrap();
    assert_eq!(persistent["thread"]["ephemeral"], false);
    send_message_ok(
        &authorization,
        persistent_id,
        "PERSISTENT_NATIVE_INPUT",
        Some("persistent-native-first"),
    )
    .await;
    let persistent_history = completed(&authorization, persistent_id).await;
    assert!(
        persistent_history
            .to_string()
            .contains("PERSISTENT_NATIVE_INPUT")
    );
    assert!(
        !persistent_history
            .to_string()
            .contains("PARENT_NATIVE_CONTEXT")
    );
    let unsent_id = create_side_thread_ok(&authorization, parent).await;
    let closed = close_side_ok(&authorization, persistent_id, parent).await;
    assert_eq!(closed["historyRetained"], true);
    disable_and_release_codex(controller).await;
    eprintln!("原生侧边验收：重启独立服务，恢复已发送和未发送的持久侧边");
    let (recovered, recovered_auth) = recover_codex_controller(
        directory.path(),
        &authorization.device,
        "persistent-restart",
    )
    .await;
    install_codex_process(&recovered, &mut command).await;
    let related = related_threads_ok(&recovered_auth, parent).await;
    assert!(
        related["sideThreads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == persistent_id)
    );
    assert!(
        related["sideThreads"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == unsent_id)
    );
    let history = read_history_ok(&recovered_auth, persistent_id).await;
    assert!(history.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    assert!(!history.to_string().contains("PARENT_NATIVE_CONTEXT"));
    assert_eq!(
        read_history_ok(&recovered_auth, &unsent_id).await["data"],
        json!([])
    );
    send_message_ok(
        &recovered_auth,
        &unsent_id,
        "UNSENT_AFTER_RESTART",
        Some("unsent-after-restart"),
    )
    .await;
    completed(&recovered_auth, &unsent_id).await;
    {
        let captured = requests.lock().await;
        for marker in ["PERSISTENT_NATIVE_INPUT", "UNSENT_AFTER_RESTART"] {
            let request = captured
                .iter()
                .find(|request| request["input"].to_string().contains(marker))
                .unwrap();
            let input = request["input"].to_string();
            assert!(
                input.contains("PARENT_NATIVE_CONTEXT"),
                "持久侧边丢失父参考上下文"
            );
            assert!(
                input.contains("Side conversation boundary."),
                "重启后丢失侧边任务边界"
            );
            assert!(latest_mode(request).contains("# Plan Mode"));
            for name in ["get_goal", "create_goal", "update_goal"] {
                assert!(
                    effective_tools(request).contains(name),
                    "持久侧边未注册 {name}"
                );
            }
        }
    }
    let metrics = call_ok(
        &recovered_auth,
        "sessionMetrics",
        json!({"threadId": persistent_id}),
    )
    .await;
    assert_eq!(metrics["metrics"]["source"], "codex-side");
    assert_eq!(
        metrics["metrics"]["totalTokens"], 20,
        "持久侧边统计不能累加父会话用量"
    );
    // 重启后只读不会加载线程；先明确执行一轮，确保下面验收的确是“加载后闲置退订”，而非原本就 notLoaded。
    send_message_ok(
        &recovered_auth,
        persistent_id,
        "PERSISTENT_BEFORE_IDLE",
        Some("persistent-before-idle"),
    )
    .await;
    completed(&recovered_auth, persistent_id).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    let before_idle = read_thread_ok(&recovered_auth, persistent_id).await;
    assert_eq!(before_idle["thread"]["status"]["type"], "idle");
    age_and_release_idle_sides(&recovered_auth, persistent_id, 10801).await;
    let unloaded = read_thread_ok(&recovered_auth, persistent_id).await;
    assert_eq!(unloaded["thread"]["status"]["type"], "notLoaded");
    assert_ne!(unloaded["thread"]["sideThreadExpired"], true);
    send_message_ok(
        &recovered_auth,
        persistent_id,
        "PERSISTENT_AFTER_IDLE",
        Some("persistent-after-idle"),
    )
    .await;
    let resumed = completed(&recovered_auth, persistent_id).await;
    assert!(resumed.to_string().contains("PERSISTENT_AFTER_IDLE"));
    assert!(resumed.to_string().contains("PERSISTENT_NATIVE_INPUT"));
    call_ok(&recovered_auth, "deleteThread", json!({"threadId": parent})).await;
    disable_and_release_codex(&recovered).await;
    server.abort();
    let _ = server.await;
    eprintln!("原生侧边验收：临时及持久侧边、重启恢复和删除均已通过");
}
