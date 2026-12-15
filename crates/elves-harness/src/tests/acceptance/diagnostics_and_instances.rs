#[cfg(windows)]
#[tokio::test]
#[ignore = "显式运行：需要项目指定的独立 Claude 测试发行版已配置测试 API"]
async fn claude_wsl_api_end_to_end() {
    struct SharedProjects {
        cwd: String,
    }
    #[async_trait]
    impl TestRemoteBackend for SharedProjects {
        async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
            match action {
                "workspaceContext" => Ok(json!({"ok":true,"hostId":"local",
                    "projectId":payload["projectId"],"cwd":self.cwd})),
                "sidebar" => Ok(json!({"ok":true,"nativeBridge":"harness","complete":true,
                    "recent":[],"pinnedThreads":[],"sideThreadIds":[],
                    "projects":[{"id":"shared-project","name":"Claude 隔离测试项目","cwd":self.cwd,
                        "roots":[self.cwd],"threads":[]}],
                    "preferences":{"mode":"project","chats":"updated_at","projects":"updated_at","pinned":"manual"}})),
                "models" => Ok(json!({"ok":true,"data":[{"model":"codex-fixture",
                    "displayName":"Codex 隔离样例","supportedReasoningEfforts":[]}]})),
                "skills" => Ok(json!({"ok":true,"data":[],"errors":[]})),
                "events" => Ok(json!({"ok":true,"events":[],"writeAvailable":true})),
                _ => anyhow::bail!("Claude 测试不允许进入 Codex 执行入口：{action}"),
            }
        }
    }
    async fn idle(controller: &HarnessController, id: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(150), async {
            loop {
                let detail = controller.engines.claude().detail(id).await.unwrap();
                if detail["thread"]["status"]["type"] == "idle" {
                    return controller
                        .engines
                        .claude()
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap();
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("Claude 测试轮次超时")
    }
    async fn pending(controller: &HarnessController, id: &str, method: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(100), async {
            loop {
                let detail = controller.engines.claude().detail(id).await.unwrap();
                if let Some(request) = detail["thread"]["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|r| r["method"] == method)
                {
                    return request.clone();
                }
                assert_ne!(
                    detail["thread"]["status"]["type"],
                    "idle",
                    "Claude 没有发出预期请求 {method}：{}",
                    controller
                        .engines
                        .claude()
                        .history(&json!({"threadId":id}))
                        .await
                        .unwrap()
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        })
        .await
        .expect("等待 Claude 原生交互请求超时")
    }
    let (directory, old_state) = login_lock_test_state();
    drop(old_state);
    let fixture = directory.path().join("shared-project");
    std::fs::create_dir_all(fixture.join(".claude")).unwrap();
    std::fs::write(
        fixture.join(".claude/settings.local.json"),
        br#"{"permissions":{"ask":["Bash","Write","Edit"]}}"#,
    )
    .unwrap();
    let native = Arc::new(SharedProjects {
        cwd: fixture.to_string_lossy().into_owned(),
    });
    let controller =
        HarnessController::with_test_backend(native, directory.path().to_path_buf()).unwrap();
    let settings = RemoteAccessSettings {
        enabled: true,
        allow_approvals: true,
        ..RemoteAccessSettings::default()
    };
    controller.publish_access_policy(&settings);
    controller.tunnel.set_running(true);
    let device = register_test_device(
        &controller,
        "claude-fixture-device",
        "Claude 隔离联调",
        "claude-fixture-cookie",
        3_600_000,
    )
    .await;
    let authorization = controller.authorization(device.clone(), Some("create"));
    let catalog = controller
        .call_backend(
            "models",
            json!({"backend":"claude","projectId":"shared-project"}),
            &authorization,
        )
        .await
        .unwrap();
    let models = catalog["data"].as_array().unwrap();
    assert!(!models.is_empty());
    // 用户已添加 GPT 供手动验收；自动工具联调仍显式选择 Haiku，不能依赖选项顺序。
    let model = models
        .iter()
        .find(|m| m["model"] == "claude-haiku-5-5")
        .expect("测试环境必须提供 Haiku")["model"]
        .clone();
    let phrase = format!("elves-{}", uuid::Uuid::new_v4().simple());
    let payload = json!({"backend":"claude","projectId":"shared-project","model":model,
        "reasoningEffort":"low","prompt":format!("记住测试短语 {phrase}，只回复已记住，不使用工具。")});
    let receipt = "claude-fixture-create".to_owned();
    let created = controller
        .execute(
            device.clone(),
            receipt.clone(),
            "create".into(),
            payload.clone(),
        )
        .await
        .unwrap();
    assert_eq!(created["result"]["ok"], true, "{created}");
    let result = created["result"].clone();
    let id = result["threadId"].as_str().unwrap().to_owned();
    let repeated = controller
        .execute(device.clone(), receipt, "create".into(), payload)
        .await
        .unwrap();
    assert_eq!(
        repeated["result"]["threadId"], id,
        "同一回执不能重复创建会话"
    );
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    let sidebar = controller
        .call_backend("sidebar", json!({"includeClaude":true}), &authorization)
        .await
        .unwrap();
    assert!(
        sidebar["recent"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == id && t["backend"] == "claude")
    );
    assert_eq!(sidebar["projects"][0]["id"], "shared-project");
    assert_eq!(sidebar["projects"][0]["threads"][0]["id"], id);
    assert!(
        controller
            .call_backend(
                "send",
                json!({"threadId":id,"backend":"codex","prompt":"禁止切换"}),
                &authorization
            )
            .await
            .is_err()
    );
    println!("真实 CLI 创建、共享项目、两种列表、类型锁定和幂等创建通过");

    controller.execute(device.clone(), "claude-fixture-write".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请只使用 Write 工具在当前项目目录创建 approval.txt，内容严格为 ELVES_APPROVAL_OK，不运行其他工具，完成后简短回复。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/commandExecution/requestApproval").await;
    // OPT-007 WP-A：对外公开请求必须剥离原始控制请求体 `_claude`，断言改为校验公开命令字段。
    assert!(
        request.get("_claude").is_none(),
        "公开审批请求不得泄露内部 _claude 字段: {request}"
    );
    let command = request["params"]["command"]
        .as_str()
        .expect("公开审批请求应包含 params.command");
    assert!(
        command.contains("Write"),
        "命令应含 Write 工具名: {command}"
    );
    assert!(
        command.contains("/approval.txt"),
        "命令应含目标文件路径: {command}"
    );
    assert!(
        command.contains("ELVES_APPROVAL_OK"),
        "命令应含写入内容: {command}"
    );
    let approved = controller
        .execute(
            device.clone(),
            "claude-fixture-approve".into(),
            "approve".into(),
            json!({"threadId":id,"requestId":request["id"],"decision":"accept"}),
        )
        .await
        .unwrap();
    assert_eq!(approved["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert_eq!(
        std::fs::read_to_string(fixture.join("approval.txt"))
            .unwrap()
            .trim(),
        "ELVES_APPROVAL_OK"
    );
    println!("真实 CLI 工具请求经远程批准后写入隔离文件通过");

    controller.execute(device.clone(), "claude-fixture-question".into(), "send".into(),
        json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请立即调用 AskUserQuestion 工具询问我选择方案一还是方案二，收到我的选择后复述选择。不使用文字代替工具询问。"}))
        .await.unwrap();
    let request = pending(&controller, &id, "item/tool/requestUserInput").await;
    let question = &request["params"]["questions"][0];
    let choice = question["options"][0]["label"].as_str().unwrap();
    let answered = controller
        .execute(
            device.clone(),
            "claude-fixture-answer".into(),
            "answer".into(),
            json!({"threadId":id,"requestId":request["id"],"response":{"answers":{
                question["id"].as_str().unwrap():{"answers":[choice]}
            }}}),
        )
        .await
        .unwrap();
    assert_eq!(answered["result"]["ok"], true);
    let history = idle(&controller, &id).await;
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    println!("真实 AskUserQuestion 经远程回答后继续执行通过");

    controller
        .execute(
            device.clone(),
            "claude-fixture-stream".into(),
            "send".into(),
            json!({"threadId":id,"model":model,"reasoningEffort":"low",
            "prompt":"请逐行输出从 1 到 2000 的全部整数，每行一个数字，不省略，不使用工具。"}),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(100), async {
        loop {
            let history = controller
                .engines
                .claude()
                .history(&json!({"threadId":id}))
                .await
                .unwrap();
            if history["data"][0]["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| {
                    item["type"] == "agentMessage"
                        && item["text"].as_str().is_some_and(|s| !s.is_empty())
                })
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("等待首个真实流式输出超时");
    let stopped = controller
        .execute(
            device.clone(),
            "claude-fixture-stop".into(),
            "stop".into(),
            json!({"threadId":id}),
        )
        .await
        .unwrap();
    assert_eq!(stopped["result"]["ok"], true);
    let history = tokio::time::timeout(Duration::from_secs(20), idle(&controller, &id))
        .await
        .unwrap();
    assert_eq!(history["data"][0]["status"], "interrupted", "{history}");
    println!("真实流式生成被远程停止通过");

    // 关闭本后端启动的进程，重新加载持久记录；下一轮必须由 Claude --resume 恢复上下文。
    controller.engines.claude().release().await;
    let restored = claude::Claude::open_for_test(directory.path()).unwrap();
    let sent = restored
        .command(
            "send",
            &json!({"threadId":id,"model":model,"reasoningEffort":"low",
        "prompt":"刚才让你记住的测试短语是什么？只回复该短语，不使用工具。"}),
            &authorization,
        )
        .await
        .unwrap();
    assert_eq!(sent["ok"], true);
    tokio::time::timeout(Duration::from_secs(150), async {
        while restored.detail(&id).await.unwrap()["thread"]["status"]["type"] != "idle" {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .unwrap();
    let history = restored.history(&json!({"threadId":id})).await.unwrap();
    assert_eq!(history["data"][0]["status"], "completed", "{history}");
    assert!(
        history["data"][0]["items"].to_string().contains(&phrase),
        "必须恢复 Claude 原生上下文：{history}"
    );
    restored.release().await;
    println!("重建后端后由原版 Claude --resume 恢复真实上下文通过");

    // 可选本机 UI 验收入口，使用隔离项目和测试访问密钥，不连接当前桌面会话。
    if let Ok(port) = std::env::var("ELVES_CLAUDE_UI_PORT") {
        let port = port.parse::<u16>().unwrap();
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        let router = web_router(
            controller.clone(),
            RemoteAccessSettings { port, ..settings },
        );
        println!("Claude 隔离 UI：http://127.0.0.1:{port}；测试访问密钥：{LOGIN_TEST_KEY}");
        println!(
            "关闭验收：创建 {}",
            directory.path().join("finish-ui").display()
        );
        let service = tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        let stop = directory.path().join("finish-ui");
        while !stop.is_file() {
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        service.abort();
    }
    controller.engines.claude().release().await;
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "需要指定测试实例中事先创建的隔离配置；不访问真实用户配置"]
async fn claude_recap_native_wsl_file_preserves_linux_permissions() {
    let root = std::env::var("ELVES_RECAP_TEST_ROOT")
        .expect("请设置 ELVES_RECAP_TEST_ROOT 指向测试实例的隔离配置目录");
    assert!(root.starts_with("/home/elves-test/workspaces/temp/elves-recap-"));
    assert!(!root.split('/').any(|part| part == ".."));
    let inspect = || {
        let output = crate::process::hidden_command("wsl.exe")
            .args([
                "-d", claude::TEST_WSL_DISTRIBUTION, "-u", "elves-test", "--", "python3", "-c",
                "import json,sys;from pathlib import Path;p=Path(sys.argv[1]);s=p.stat();print(json.dumps({'mode':s.st_mode&0o777,'uid':s.st_uid,'gid':s.st_gid}))",
                &format!("{root}/settings.json"),
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let before = inspect();
    assert_eq!(
        before["mode"], 0o600,
        "原生夹具必须从仅本人可读写的权限开始"
    );
    let (directory, mut state) = login_lock_test_state();
    state.settings.read_only = false;
    state
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
    let environment: preferences::Environment = serde_json::from_value(json!({
        "id":"native-recap-test", "label":"test", "distribution":claude::TEST_WSL_DISTRIBUTION, "user":"elves-test",
        "home":"/home/elves-test", "claudeExecutable":"/home/elves-test/.local/bin/claude",
        "executables":{"claude":"/home/elves-test/.local/bin/claude"}, "configured":true, "error":null,
        "codexHome":"", "claudeHome":root
    })).unwrap();
    preferences::fixture_environments(directory.path(), vec![environment]).await;
    let instance = instances::id("claude", claude::TEST_WSL_DISTRIBUTION, "elves-test");
    let (_cookie, headers) = login_cookie_headers(&state).await;
    let detected = preferences::environments(
        State(state.clone()),
        headers.clone(),
        Json(json!({"force":true})),
    )
    .await
    .unwrap();
    let detected = read_response_json(detected, 64 * 1024).await;
    assert!(
        detected["claudeRecapDefaults"][0].get("error").is_none(),
        "{detected}"
    );
    assert_eq!(inspect(), before);
    for enabled in [true, false] {
        let read = permissions::claude_recap_settings(
            State(state.clone()),
            headers.clone(),
            Json(json!({"instanceId":instance})),
        )
        .await
        .unwrap();
        let read = read_response_json(read, 16 * 1024).await;
        let saved = permissions::claude_recap_settings(State(state.clone()), headers.clone(), Json(json!({
            "instanceId":instance,"operation":"save","enabled":enabled,"expectedRevision":read["revision"]
        }))).await.unwrap();
        let saved = read_response_json(saved, 16 * 1024).await;
        assert_eq!(saved["enabled"], enabled);
        assert_eq!(inspect(), before, "原生 Linux 文件的权限和所有者必须保留");
    }
}
