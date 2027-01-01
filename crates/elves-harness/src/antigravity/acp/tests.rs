use super::*;

// 上游 HTTP 状态、会话内展示和对外响应是三条不同的边界，尤其不能把实例未登录当成设备掉线。
#[rstest::rstest]
#[case::quota(-32603, "RESOURCE_EXHAUSTED: Weekly quota exhausted.", None, 503, None, false)]
#[case::rate_limit(429, "Too Many Requests", None, 429, Some(429), false)]
#[case::overloaded(-32603, "Overloaded", Some(json!({"statusCode":529,"details":"Upstream busy"})), 529, Some(529), false)]
#[case::http_auth(401, "Unauthorized", None, 401, Some(401), false)]
#[case::rpc_auth(-32000, "Authentication required", None, 401, None, false)]
#[case::data_auth(-32603, "Upstream rejected", Some(json!({"statusCode":401})), 401, Some(401), false)]
// agy 1.5.20/1.5.23 的标准 -32002 与旧版 trajectory 文案都表示会话缺失，模型 404 不表示会话缺失。
#[case::session(-32002, "session not found", None, 404, None, true)]
#[case::trajectory(-32603, "Trajectory not found for id", None, 404, None, true)]
#[case::model(-32603, "models/foo not found", Some(json!({"statusCode":404})), 404, Some(404), false)]
#[case::http_not_found(404, "Not Found", None, 404, Some(404), false)]
#[case::auth_before_session(-32002, "Authentication required", None, 401, None, false)]
fn turn_error_marks_local_fallback_vs_upstream_http_code(
    #[case] code: i64,
    #[case] message: &str,
    #[case] data: Option<Value>,
    #[case] display: u16,
    #[case] upstream: Option<u16>,
    #[case] missing: bool,
) {
    let failure = map_acp_rpc_error(code, message, data.as_ref());
    let api = failure.downcast_ref::<ApiError>().unwrap();
    let projected = turn_error(&failure);
    let login = display == 401;
    assert_eq!(needs_login(&failure), login);
    assert_eq!(api.is_backend_auth_required(), login);
    assert_eq!(
        api.status_code(),
        if login {
            crate::BACKEND_AUTH_REQUIRED_STATUS
        } else {
            display
        }
    );
    assert_eq!(is_session_not_found(&failure), missing);
    assert_eq!(projected["source"], "antigravity");
    assert_eq!(projected["code"], code);
    assert_eq!(projected["nativeMessage"], message);
    assert_eq!(projected["statusCode"], display);
    assert_eq!(
        projected.get("backendAuthRequired"),
        login.then_some(&Value::Bool(true))
    );
    assert_eq!(
        projected.get("upstreamStatusCode"),
        upstream.map(Value::from).as_ref()
    );
    assert_eq!(
        projected["statusCodeSource"],
        if upstream.is_some() {
            "upstream"
        } else {
            "localFallback"
        }
    );
}

#[test]
fn turn_error_keeps_device_auth_distinct_from_backend_login() {
    let bare_backend_auth = anyhow::Error::new(ApiError::backend_auth_required("Please sign in"));
    let projected_bare_auth = turn_error(&bare_backend_auth);
    assert_eq!(projected_bare_auth["statusCode"], 401);
    assert_eq!(projected_bare_auth["backendAuthRequired"], true);

    // 出口硬防线：antigravity::api_error 与 claude::api_error 必须放行合法 Elves DeviceAuth (401)，
    // 且动态传入 401 的 ApiError::new(401, ...) 经出口与构造期双重隔离后恒为 424（保留 outcome_unknown）。
    let device_401 =
        ApiError::device_unauthorized("设备授权已撤销或过期").with_outcome_unknown(true);
    assert!(
        !needs_login(&anyhow::Error::new(device_401.clone())),
        "Elves 设备授权 401 绝不能被误判为 AGY 未登录"
    );
    let projected_device = turn_error(&anyhow::Error::new(device_401.clone()));
    assert!(projected_device.get("backendAuthRequired").is_none());
    let kept_agy = crate::antigravity::api_error(anyhow::Error::new(device_401.clone()));
    let kept_agy_api = kept_agy.downcast_ref::<ApiError>().expect("应为 ApiError");
    assert!(kept_agy_api.is_device_auth());
    assert_eq!(kept_agy_api.status_code(), 401);
    let kept_claude = crate::claude::api_error(anyhow::Error::new(device_401));
    let kept_claude_api = kept_claude
        .downcast_ref::<ApiError>()
        .expect("应为 ApiError");
    assert!(kept_claude_api.is_device_auth());
    assert_eq!(kept_claude_api.status_code(), 401);

    let dynamic_401 = ApiError::new(401, "Authentication required").with_outcome_unknown(true);
    let sanitized = crate::antigravity::api_error(anyhow::Error::new(dynamic_401.clone()));
    let sanitized_api = sanitized.downcast_ref::<ApiError>().expect("应为 ApiError");
    assert_eq!(
        sanitized_api.status_code(),
        crate::BACKEND_AUTH_REQUIRED_STATUS
    );
    assert!(sanitized_api.is_backend_auth_required());
    assert!(!sanitized_api.is_device_auth());
    assert!(sanitized_api.outcome_unknown);
    let sanitized_claude = crate::claude::api_error(anyhow::Error::new(dynamic_401));
    let sanitized_claude_api = sanitized_claude
        .downcast_ref::<ApiError>()
        .expect("应为 ApiError");
    assert_eq!(
        sanitized_claude_api.status_code(),
        crate::BACKEND_AUTH_REQUIRED_STATUS
    );
    assert!(sanitized_claude_api.is_backend_auth_required());
    assert!(!sanitized_claude_api.is_device_auth());
    assert!(sanitized_claude_api.outcome_unknown);

    // 单源错误序列化（HTTP / WS / 回执）与 native_result 桥接一致性。
    let backend_auth = ApiError::backend_auth_required("Authentication required");
    let payload = backend_auth.error_payload(true);
    assert_eq!(payload["ok"], false);
    assert_eq!(payload["code"], crate::BACKEND_AUTH_REQUIRED_STATUS);
    assert_eq!(payload["backendAuthRequired"], true);
    assert_eq!(payload["notSent"], true);
    let bridged = crate::native_result(json!({
        "ok": false,
        "code": 401,
        "backendAuthRequired": true,
        "message": "Authentication required"
    }))
    .unwrap_err();
    assert_eq!(bridged.status_code(), crate::BACKEND_AUTH_REQUIRED_STATUS);
    assert!(bridged.is_backend_auth_required());
}

#[test]
fn turn_error_without_rpc_context_does_not_invent_an_upstream_or_missing_session() {
    let generic = anyhow::anyhow!("Antigravity CLI exited unexpectedly");
    let projected_generic = turn_error(&generic);
    assert_eq!(projected_generic["source"], "antigravity");
    assert_eq!(projected_generic["statusCodeSource"], "localFallback");

    let bare_model_404 = anyhow::Error::new(ApiError::new(404, "models/bar not found"));
    assert!(!is_session_not_found(&bare_model_404));
    let bare_session_404 = anyhow::Error::new(ApiError::new(404, "conversation \"abc\" not found"));
    assert!(is_session_not_found(&bare_session_404));
}

// ---- 更新治理：启动参数与租约（用户要求 2026-12-05，见 agy_update）----

fn command_args(command: &Command) -> Vec<String> {
    command
        .as_std()
        .get_args()
        .map(|a| a.to_string_lossy().into_owned())
        .collect()
}

fn command_env(command: &Command, key: &str) -> Option<Option<String>> {
    command
        .as_std()
        .get_envs()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value.map(|v| v.to_string_lossy().into_owned()))
}

#[test]
fn acp_command_disables_auto_update_but_keeps_the_other_launch_options() {
    let local = EnvConfig {
        executable: std::env::temp_dir()
            .join("agy.exe")
            .to_string_lossy()
            .into_owned(),
        ..Default::default()
    };
    let plain = AcpClient::acp_command(&local, "", "", None, false, None).unwrap();
    // 值必须是 `true`：T3 Code 的实机注释指出 `1` 仍会让 agy 自更新。
    assert_eq!(
        command_env(&plain, "AGY_CLI_DISABLE_AUTO_UPDATE"),
        Some(Some("true".into()))
    );
    assert_eq!(command_env(&plain, "AGY_CLI_AUTO_COMPACT_OVERRIDE"), None);
    assert_eq!(command_args(&plain), vec!["acp"]);
    // 不再强制缩短后台唤醒间隔，也不清空用户自行配置的环境变量。
    assert_eq!(
        command_env(&plain, "AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS"),
        None
    );
    // 用户要求（2026-12-23）：命令加速只供 Harness 内部使用，agent 进程不得带上 Elves 工具变量或被改写 PATH。
    let injected: Vec<_> = plain
        .as_std()
        .get_envs()
        .map(|(key, _)| key.to_string_lossy().to_ascii_uppercase())
        .filter(|key| key.starts_with("ELVES_") || key == "PATH")
        .collect();
    assert!(
        injected.is_empty(),
        "Antigravity 进程环境被注入：{injected:?}"
    );

    let full = AcpClient::acp_command(
        &local,
        "",
        "",
        Some("antigravity-cli"),
        true,
        Some("570000"),
    )
    .unwrap();
    assert_eq!(
        command_env(&full, "AGY_CLI_DISABLE_AUTO_UPDATE"),
        Some(Some("true".into()))
    );
    assert_eq!(
        command_env(&full, "AGY_CLI_AUTO_COMPACT_OVERRIDE"),
        Some(Some("570000".into()))
    );
    assert_eq!(
        command_args(&full),
        vec![
            "acp",
            "--dangerously-skip-permissions",
            "--app-data-dir",
            "antigravity-cli"
        ]
    );

    if cfg!(windows) {
        let wsl = EnvConfig {
            distribution: "acp-cmd-test".into(),
            user: "tester".into(),
            executable: "/home/tester/.local/bin/agy".into(),
        };
        let args = command_args(
            &AcpClient::acp_command(&wsl, "", "/work", None, true, Some("95%")).unwrap(),
        );
        let env_at = args
            .iter()
            .position(|a| a == "env")
            .expect("WSL 命令必须经 env 传递环境变量");
        assert_eq!(
            &args[env_at..],
            [
                "env",
                "AGY_CLI_DISABLE_AUTO_UPDATE=true",
                "AGY_CLI_AUTO_COMPACT_OVERRIDE=95%",
                "/home/tester/.local/bin/agy",
                "acp",
                "--dangerously-skip-permissions",
            ]
        );
        // 没有压缩阈值时也必须禁用自更新。
        let bare = command_args(&AcpClient::acp_command(&wsl, "", "", None, false, None).unwrap());
        let env_at = bare.iter().position(|a| a == "env").unwrap();
        assert_eq!(
            &bare[env_at..],
            [
                "env",
                "AGY_CLI_DISABLE_AUTO_UPDATE=true",
                "/home/tester/.local/bin/agy",
                "acp"
            ]
        );
    }
}

#[cfg(windows)]
fn fixture_command(path: &std::path::Path) -> Command {
    let mut command = crate::process::hidden_tokio_command(path);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

/// 注意必须用真正的 `.exe`：Windows 下 `.cmd` 会经 `cmd.exe` 启动，文件不存在时 `spawn` 照样成功，测不到启动失败。
#[cfg(windows)]
fn copy_of_cmd_exe(target: &std::path::Path) {
    let cmd_exe = std::env::var_os("ComSpec").expect("Windows 总有 ComSpec");
    std::fs::copy(cmd_exe, target).unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn spawn_retries_briefly_while_an_update_replaces_the_executable() {
    // 用户要求启动会话不能被更新影响：更新替换 agy 的瞬间可执行文件短暂不存在，启动会失败，
    // 此时应在更新进行中重试几次，而不是把一次失败的会话启动交给用户。
    struct UpdatingFlagGuard {
        config: EnvConfig,
    }
    impl UpdatingFlagGuard {
        fn activate(config: EnvConfig) -> Self {
            super::super::agy_update::set_updating_for_test(&config, true);
            Self { config }
        }
    }
    impl Drop for UpdatingFlagGuard {
        fn drop(&mut self) {
            super::super::agy_update::set_updating_for_test(&self.config, false);
        }
    }

    struct AbortOnDrop(Option<tokio::task::AbortHandle>);
    impl AbortOnDrop {
        fn new(handle: tokio::task::AbortHandle) -> Self {
            Self(Some(handle))
        }
        fn disarm(&mut self) {
            self.0 = None;
        }
    }
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            if let Some(handle) = self.0.take() {
                handle.abort();
            }
        }
    }

    struct ResumeTimeOnDrop(bool);
    impl ResumeTimeOnDrop {
        fn pause() -> Self {
            tokio::time::pause();
            Self(true)
        }
        fn resume(&mut self) {
            if self.0 {
                self.0 = false;
                tokio::time::resume();
            }
        }
    }
    impl Drop for ResumeTimeOnDrop {
        fn drop(&mut self) {
            self.resume();
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join("late-agy.exe");
    let config = EnvConfig {
        distribution: "spawn-retry-test".into(),
        user: "tester".into(),
        executable: "/home/tester/.local/bin/agy".into(),
    };
    let _updating_guard = UpdatingFlagGuard::activate(config.clone());

    // 1) 更新进行中可执行文件短暂缺失 -> 首次 spawn 失败后进入 1s 重试等待，文件恢复后在下一次重试窗口内成功。
    let lease = super::super::agy_update::lease(&config);
    let mut command = fixture_command(&exe);
    command.args(["/c", "ping", "-n", "20", "127.0.0.1"]);
    let mut time_guard = ResumeTimeOnDrop::pause();
    let mut spawn_task = tokio::spawn(AcpClient::spawn_command_leased(command, Some(lease)));
    let mut spawn_abort = AbortOnDrop::new(spawn_task.abort_handle());
    // 推进 500ms：spawn_task 同步跑完第 1 次失败的 command.spawn() 并停在 1s 重试定时器上。
    tokio::time::advance(Duration::from_millis(500)).await;
    assert!(
        !spawn_task.is_finished(),
        "文件出现之前首次启动失败必须进入重试等待，不能提前报错返回"
    );
    copy_of_cmd_exe(&exe);
    // 再推进 600ms 越过第 1 次 1s 重试定时器，确认文件恢复后重试立即成功。
    tokio::time::advance(Duration::from_millis(600)).await;
    tokio::task::yield_now().await;
    time_guard.resume();
    let (client, _channels) = tokio::time::timeout(Duration::from_secs(5), &mut spawn_task)
        .await
        .expect("可执行文件恢复后应在重试周期内成功启动，不能拖住会话启动")
        .unwrap()
        .expect("更新进行中的启动失败应被重试");
    spawn_abort.disarm();
    assert!(client.is_live());
    client.close().await;

    // 2) 更新进行中若可执行文件始终未恢复，达到重试上限（3 次 × 1s）后必须立刻失败返回，不能无限拖住会话启动。
    let missing_lease = super::super::agy_update::lease(&config);
    let missing_cmd = fixture_command(&dir.path().join("never-appears-agy.exe"));
    let mut cap_time_guard = ResumeTimeOnDrop::pause();
    let mut capped_task = tokio::spawn(AcpClient::spawn_command_leased(
        missing_cmd,
        Some(missing_lease),
    ));
    let mut capped_abort = AbortOnDrop::new(capped_task.abort_handle());
    // 须按 1s 周期逐轮步进，避免单次大跨度 advance 使后续 sleep(1s) 叠加在更高虚拟时刻上。
    for step in 1..=2 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert!(
            !capped_task.is_finished(),
            "第 {step} 次更新重试后窗口（3 次 × 1s）未耗尽，不应提前放弃"
        );
    }
    tokio::time::advance(Duration::from_millis(500)).await;
    tokio::task::yield_now().await;
    assert!(
        !capped_task.is_finished(),
        "第 3 次更新重试等待（1s）尚未到期前不应提前放弃"
    );
    tokio::time::advance(Duration::from_millis(600)).await;
    tokio::task::yield_now().await;
    cap_time_guard.resume();
    let capped_res = tokio::time::timeout(Duration::from_secs(2), &mut capped_task)
        .await
        .expect("达到重试上限后必须立即失败返回，不能拖住会话启动")
        .unwrap();
    capped_abort.disarm();
    assert!(capped_res.is_err(), "文件始终未恢复时最终必须返回启动错误");
}

#[cfg(windows)]
#[tokio::test]
async fn spawn_failure_without_an_update_is_reported_immediately() {
    // 没有更新时的启动失败是真故障（路径错误、被删除），必须立刻如实返回，不能靠重试掩盖。
    let dir = tempfile::tempdir().unwrap();
    let config = EnvConfig {
        distribution: "spawn-no-retry-test".into(),
        user: "tester".into(),
        executable: "/home/tester/.local/bin/agy".into(),
    };
    let lease = super::super::agy_update::lease(&config);
    let started = std::time::Instant::now();
    let result = AcpClient::spawn_command_leased(
        fixture_command(&dir.path().join("missing-agy.exe")),
        Some(lease),
    )
    .await;
    assert!(result.is_err(), "不存在的可执行文件必须启动失败");
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "没有更新时不应等待重试"
    );
}

#[tokio::test]
async fn running_acp_process_holds_the_update_lease_until_it_exits() {
    let config = EnvConfig {
        distribution: "acp-lease-test".into(),
        user: "tester".into(),
        executable: "/home/tester/.local/bin/agy".into(),
    };
    let lease = super::super::agy_update::lease(&config);
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", "process.stdin.resume();"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (client, _channels) = AcpClient::spawn_command_leased(command, Some(lease))
        .await
        .unwrap();
    assert!(
        super::super::agy_update::in_use(&config),
        "进程存活期间不能更新"
    );
    client.close().await;
    // 进程被结束后读帧任务收到 EOF 并释放租约。
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while super::super::agy_update::in_use(&config) {
        assert!(std::time::Instant::now() < deadline, "进程退出后租约应释放");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

// ---- 整棵进程树终止（用户要求 2026-12-05：回收或关闭 agy 时不能留下它拉起的子进程）----
// Windows 没有进程树概念：实测只结束根进程时，agy 的 MCP 子进程（不读 stdin）会继续存活，
// 因此用作业对象整树结束。用 node 子进程模拟“根进程再拉起一个不读 stdin 的子进程”。
// 注意：libuv 在 Windows 上会把 `child_process.spawn` 的子进程放进自己的 KILL_ON_JOB_CLOSE 作业，
// 根进程一死就被它自己清掉；必须用 `detached: true` 让子进程脱离，才能像真实 agy 的 MCP 子进程那样遗留，
// 否则即使关闭逻辑什么都不做测试也会通过（已用“临时禁用 terminate”的反向验证确认过这一点）。

#[cfg(windows)]
async fn process_alive(pid: u64) -> bool {
    let mut command = crate::process::hidden_tokio_command("node");
    command.args([
        "-e",
        &format!(
            "try{{process.kill({pid},0);console.log('alive')}}catch(e){{console.log('dead')}}"
        ),
    ]);
    let output = command.output().await.unwrap();
    String::from_utf8_lossy(&output.stdout).trim() == "alive"
}

#[cfg(windows)]
async fn wait_until_dead(pid: u64) -> bool {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while std::time::Instant::now() < deadline {
        if !process_alive(pid).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// 根进程拉起一个长期存活且不读 stdin 的子进程，并通过通知帧告知其 PID。
#[cfg(windows)]
async fn spawn_process_tree_fixture(exit_when_stdin_ends: bool) -> (Arc<AcpClient>, u64) {
    let exit = if exit_when_stdin_ends {
        "process.stdin.on('end',()=>process.exit(0));"
    } else {
        ""
    };
    let script = format!(
        "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{{}},1000)'],{{stdio:'ignore',detached:true}});\
             console.log(JSON.stringify({{jsonrpc:'2.0',method:'fixture/child',params:{{pid:c.pid}}}}));\
             process.stdin.resume();{exit}"
    );
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", &script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (client, mut channels) = AcpClient::spawn_command(command).await.unwrap();
    let frame = tokio::time::timeout(Duration::from_secs(10), channels.updates.recv())
        .await
        .expect("应收到子进程 PID 通知")
        .unwrap();
    let pid = frame["params"]["pid"].as_u64().unwrap();
    assert!(process_alive(pid).await, "关闭前子进程应在运行");
    (client, pid)
}

#[cfg(windows)]
#[tokio::test]
async fn close_terminates_the_whole_process_tree() {
    let (client, child_pid) = spawn_process_tree_fixture(false).await;
    client.close().await;
    assert!(
        wait_until_dead(child_pid).await,
        "强制关闭后根进程拉起的子进程也必须结束"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn graceful_close_waits_for_the_root_then_cleans_leftover_children() {
    let (client, child_pid) = spawn_process_tree_fixture(true).await;
    client.close_gracefully(Duration::from_secs(10)).await;
    assert!(!client.is_live());
    assert!(
        wait_until_dead(child_pid).await,
        "根进程自行退出后遗留的子进程必须被清理"
    );
}

#[cfg(windows)]
#[tokio::test]
async fn graceful_close_falls_back_to_killing_the_tree_when_the_root_ignores_stdin_eof() {
    // 根进程不会因 stdin 结束而退出：超时后必须强制结束整棵进程树，而不是一直挂着。
    let (client, child_pid) = spawn_process_tree_fixture(false).await;
    let started = std::time::Instant::now();
    client.close_gracefully(Duration::from_millis(300)).await;
    assert!(started.elapsed() < Duration::from_secs(8));
    assert!(
        wait_until_dead(child_pid).await,
        "超时回退强杀后，子进程也必须结束"
    );
}

// ---- 顺序屏障：客户端层（真实 stdout 读取任务 + 自定义消费者）----

/// 用 node 模拟 agy：收到 `fixture/emit` 就把 `frames` 逐行写到 stdout，再答复空结果。
fn build_node_acp_command(script: &str) -> tokio::process::Command {
    let mut command = crate::process::hidden_tokio_command("node");
    command
        .args(["-e", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn spawn_node_acp_with_ping(script: &str) -> (Arc<AcpClient>, AcpChannels) {
    let (client, channels) = AcpClient::spawn_command(build_node_acp_command(script))
        .await
        .unwrap();
    client
        .request_with_timeout("fixture/ping", json!({}), Some(Duration::from_secs(10)))
        .await
        .unwrap();
    (client, channels)
}

fn spawn_update_pump(
    order: Arc<OrderBarriers>,
    mut updates: mpsc::UnboundedReceiver<Value>,
    log: EventLog,
    per_update_delay: Duration,
    prefix: Option<&'static str>,
    mut entered: Option<oneshot::Sender<()>>,
    mut release: Option<oneshot::Receiver<()>>,
) {
    let guard = order.attach();
    tokio::spawn(async move {
        let _guard = guard;
        while let Some(frame) = updates.recv().await {
            if let Some(id) = crate::antigravity::order_barrier::barrier_id(&frame) {
                order.release(id);
            } else {
                if let Some(tx) = entered.take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = release.take() {
                    let _ = rx.await;
                }
                // 延迟为零时不进定时器：Windows 上 sleep(0) 仍按定时器粒度等待，会把 3000 帧的突发用例拖成数十秒。
                if !per_update_delay.is_zero() {
                    tokio::time::sleep(per_update_delay).await;
                }
                if let Some(prefix) = prefix {
                    let text = frame["params"]["update"]["content"]["text"]
                        .as_str()
                        .unwrap_or("?")
                        .to_owned();
                    log.lock().unwrap().push(format!("{prefix}{text}"));
                } else if let Some(text) = frame["params"]["update"]["content"]["text"].as_str() {
                    log.lock().unwrap().push(text.to_owned());
                }
            }
        }
    });
}

async fn order_fixture() -> (Arc<AcpClient>, AcpChannels) {
    order_fixture_with("").await
}

/// `extra` 是在默认答复之前执行的脚本片段（可用 `q`），用于模拟进程中途退出等场景。
async fn order_fixture_with(extra: &str) -> (Arc<AcpClient>, AcpChannels) {
    let script = format!(
        "require('readline').createInterface({{input:process.stdin}}).on('line',line=>{{\
            const q=JSON.parse(line);if(q.id===undefined)return;\
            if(q.method==='fixture/emit')for(const f of q.params.frames)console.log(JSON.stringify(f));\
            {extra}\
            console.log(JSON.stringify({{id:q.id,result:{{}}}}));}});"
    );
    spawn_node_acp_with_ping(script.as_str()).await
}

#[tokio::test]
async fn replay_unauthenticated_acp_session_load() {
    // 2026-12-15，Windows 官方 agy acp 1.5.31，空用户目录。握手只留版本与加载能力，
    // 两条 session/load 错误保留原文；通过 stdin 送入夹具，响应 id 跟随当前请求。
    let frames = json!({
        "initialize": {"jsonrpc":"2.0","result":{"protocolVersion":1,
            "agentInfo":{"name":"Antigravity ACP Server","version":"1.5.31"},
            "agentCapabilities":{"loadSession":true}}},
        "load": {"jsonrpc":"2.0","error":{"code":-32000,"message":"Authentication required"}},
        "missing": {"jsonrpc":"2.0","error":{"code":-32602,"message":"Missing sessionId"}}
    });
    let (client, _channels) = order_fixture_with(r#"
        if (q.method === 'fixture/replay') globalThis.frames = q.params;
        if (q.method === 'initialize' || q.method === 'session/load') {
            const key = q.method === 'initialize' ? 'initialize' : q.params.sessionId ? 'load' : 'missing';
            console.log(JSON.stringify({...frames[key], id:q.id}));
            return;
        }
    "#).await;
    let timeout = Duration::from_secs(5);
    client
        .request_with_timeout("fixture/replay", frames, Some(timeout))
        .await
        .unwrap();
    let init = client.initialize_with_timeout(timeout).await.unwrap();
    assert_eq!(init["protocolVersion"], 1);
    assert_eq!(
        client.initialize_result.lock().await["agentCapabilities"]["loadSession"],
        true
    );
    let auth = client
        .session_open(SessionOpenMethod::Load, "test", ".", None)
        .await
        .unwrap_err();
    let invalid = client
        .request_with_timeout("session/load", json!({}), Some(timeout))
        .await
        .unwrap_err();
    client.close().await;

    assert!(needs_login(&auth));
    assert_eq!(
        auth.downcast_ref::<ApiError>().unwrap().status_code(),
        crate::BACKEND_AUTH_REQUIRED_STATUS
    );
    assert_eq!(turn_error(&auth)["code"], -32000);
    assert_eq!(
        turn_error(&auth)["nativeMessage"],
        "Authentication required"
    );
    assert!(!needs_login(&invalid));
    assert!(!is_session_not_found(&invalid));
    assert_eq!(
        invalid.downcast_ref::<ApiError>().unwrap().status_code(),
        400
    );
    assert_eq!(turn_error(&invalid)["code"], -32602);
    assert_eq!(turn_error(&invalid)["nativeMessage"], "Missing sessionId");
}

fn chunk_frame(text: &str) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{
        "sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}})
}

fn permission_frame(id: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"method":"session/request_permission","params":{"toolCall":{"toolCallId":"t"}}})
}

type EventLog = Arc<std::sync::Mutex<Vec<String>>>;

/// 模拟生产里的两个消费者：通知泵按序处理（每帧可人为变慢）并放行屏障；请求消费者先等屏障再记录。
fn spawn_consumers(
    client: &Arc<AcpClient>,
    channels: AcpChannels,
    per_update_delay: Duration,
    log: EventLog,
) {
    let AcpChannels {
        updates,
        mut requests,
    } = channels;
    spawn_update_pump(
        client.order().clone(),
        updates,
        log.clone(),
        per_update_delay,
        Some("u:"),
        None,
        None,
    );
    tokio::spawn(async move {
        while let Some(OrderedRequest { request, order }) = requests.recv().await {
            if let Some(order) = order {
                order.wait("request").await;
            }
            log.lock()
                .unwrap()
                .push(format!("req:{}", request.id.as_str().unwrap_or("?")));
        }
    });
}

async fn emit(client: &AcpClient, frames: Vec<Value>) {
    client
        .request_with_timeout(
            "fixture/emit",
            json!({"frames": frames}),
            Some(Duration::from_secs(10)),
        )
        .await
        .unwrap();
}

async fn wait_log_len(log: &EventLog, len: usize) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while log.lock().unwrap().len() < len {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("消费者未在预期时间内处理完");
}

// 用户要求（AGY-009）：审批/问答卡不能早于它所属的工具卡出现。通知泵故意很慢时，
// 排在请求之前的两帧通知也必须先处理完，请求才交给登记逻辑。
#[tokio::test]
async fn request_is_handled_only_after_preceding_updates() {
    let (client, channels) = order_fixture().await;
    let log: EventLog = Arc::default();
    spawn_consumers(&client, channels, Duration::from_millis(200), log.clone());
    emit(
        &client,
        vec![chunk_frame("u1"), chunk_frame("u2"), permission_frame("r1")],
    )
    .await;
    wait_log_len(&log, 3).await;
    assert_eq!(*log.lock().unwrap(), ["u:u1", "u:u2", "req:r1"]);
    client.close().await;
}

// 响应性：通知泵不等任何请求；请求消费者一直不处理（卡住）时，后续通知照常处理。
#[tokio::test]
async fn update_pump_keeps_running_while_a_request_is_unhandled() {
    let (client, channels) = order_fixture().await;
    let AcpChannels {
        mut updates,
        requests,
    } = channels;
    let guard = client.order().attach();
    let pump_client = client.clone();
    let processed = Arc::new(AtomicU64::new(0));
    let counter = processed.clone();
    tokio::spawn(async move {
        let _guard = guard;
        while let Some(frame) = updates.recv().await {
            match crate::antigravity::order_barrier::barrier_id(&frame) {
                Some(id) => pump_client.order().release(id),
                None => {
                    counter.fetch_add(1, Ordering::AcqRel);
                }
            }
        }
    });
    let mut frames = vec![permission_frame("stuck")];
    frames.extend((0..50).map(|n| chunk_frame(&format!("c{n}"))));
    emit(&client, frames).await;
    tokio::time::timeout(Duration::from_secs(3), async {
        while processed.load(Ordering::Acquire) < 50 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("请求没有被处理时，通知泵不应被卡住");
    drop(requests);
    client.close().await;
}

// 响应性：请求前堆了大量通知时，请求在它们全部处理完之后才交付，且不会被饿死。
#[tokio::test]
async fn request_after_large_burst_is_handled_after_all_updates_without_starvation() {
    let (client, channels) = order_fixture().await;
    let log: EventLog = Arc::default();
    spawn_consumers(&client, channels, Duration::ZERO, log.clone());
    let mut frames: Vec<Value> = (0..3000).map(|n| chunk_frame(&n.to_string())).collect();
    frames.push(permission_frame("tail"));
    let started = std::time::Instant::now();
    emit(&client, frames).await;
    wait_log_len(&log, 3001).await;
    {
        let log = log.lock().unwrap();
        assert_eq!(
            log.last().map(String::as_str),
            Some("req:tail"),
            "请求必须排在 3000 帧通知之后"
        );
        assert_eq!(
            log.iter().filter(|entry| entry.starts_with("u:")).count(),
            3000
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "突发后请求不应被拖慢，实际 {:?}",
            started.elapsed()
        );
    }
    client.close().await;
}

// 响应性：没有积压时请求立即交付，不会因屏障多等到超时上限。
#[tokio::test]
async fn request_without_backlog_is_handled_promptly() {
    let (client, channels) = order_fixture().await;
    let log: EventLog = Arc::default();
    spawn_consumers(&client, channels, Duration::ZERO, log.clone());
    let started = std::time::Instant::now();
    emit(&client, vec![permission_frame("solo")]).await;
    wait_log_len(&log, 1).await;
    assert!(
        started.elapsed() < Duration::from_millis(1000),
        "无积压时应立即交付，实际 {:?}",
        started.elapsed()
    );
    client.close().await;
}

// 握手阶段通知泵尚未挂载：请求不带等待句柄，原样交付，不能白等超时。
#[tokio::test]
async fn request_before_pump_attach_carries_no_order_wait() {
    let (client, channels) = order_fixture().await;
    let AcpChannels {
        updates: _updates,
        mut requests,
    } = channels;
    emit(&client, vec![permission_frame("early")]).await;
    let received = tokio::time::timeout(Duration::from_secs(3), requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(received.order.is_none());
    assert_eq!(received.request.id, json!("early"));
    client.close().await;
}

// 用户要求（AGY-009）：进程在输出最后几帧通知后退出时，合成的 503 回包也要排在这些通知之后，
// 否则轮次先以错误收尾，随后处理的文字帧会落成已结束轮次之后的新消息。
#[tokio::test]
async fn disconnect_error_reply_waits_for_updates_queued_before_exit() {
    let tail = chunk_frame("tail").to_string();
    let script = format!(
        "const rl = require('readline').createInterface({{ input: process.stdin }});\
         rl.on('line', (line) => {{\
           const q = JSON.parse(line);\
           if (q.method === 'fixture/exit') {{ process.exit(0); }}\
           if (q.method === 'session/prompt') {{ console.log({}); return; }}\
           if (q.id !== undefined) {{ console.log(JSON.stringify({{ id: q.id, result: {{}} }})); }}\
         }});",
        serde_json::to_string(&tail).unwrap()
    );
    let (client, channels) = spawn_node_acp_with_ping(script.as_str()).await;

    let log: EventLog = Arc::default();
    let (tail_entered_tx, tail_entered_rx) = oneshot::channel::<()>();
    let (release_tail_tx, release_tail_rx) = oneshot::channel::<()>();
    let AcpChannels {
        updates,
        requests: _requests,
    } = channels;
    spawn_update_pump(
        client.order().clone(),
        updates,
        log.clone(),
        Duration::ZERO,
        Some("u:"),
        Some(tail_entered_tx),
        Some(release_tail_rx),
    );

    let mut exited = client.exited_watch();
    let prompt_client = client.clone();
    let prompt_task = tokio::spawn(async move {
        prompt_client
            .request_with_timeout("session/prompt", json!({}), Some(Duration::from_secs(10)))
            .await
    });

    // 1) 确定性等到 tail 通知已入队并停在通知泵处理中，再发出控制信号让子进程退出。
    tokio::time::timeout(Duration::from_secs(5), tail_entered_rx)
        .await
        .expect("通知泵应在超时前收到退出前发出的 tail 通知")
        .expect("tail 通知观测通道不应提前关闭");
    client
        .notify("fixture/exit", json!({}))
        .await
        .expect("发送确定性退出信号失败");

    // 2) 等到读帧循环已跑完 finalize_disconnect（发出 503 与屏障帧）并置位 exited_watch。
    tokio::time::timeout(Duration::from_secs(5), exited.wait_for(|done| *done))
        .await
        .expect("子进程收到退出信号后应迅速退出并触发 finalize_disconnect")
        .unwrap();
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert!(
        !prompt_task.is_finished(),
        "断开前入队的 tail 通知尚未处理完前，合成 503 回包必须等待顺序屏障，不得提前返回"
    );
    assert!(
        log.lock().unwrap().is_empty(),
        "放行通知泵前 tail 通知尚未完成处理"
    );

    // 3) 放行通知泵后，tail 先落 log 再释放屏障，随后 prompt 以 503 错误收尾。
    let _ = release_tail_tx.send(());
    let result = tokio::time::timeout(Duration::from_secs(5), prompt_task)
        .await
        .expect("放行通知泵后 prompt 应在屏障释放后立即返回")
        .unwrap();
    let at_return = log.lock().unwrap().clone();
    assert!(result.is_err(), "进程退出时未答复的 prompt 应以错误结束");
    assert_eq!(
        at_return,
        ["u:tail"],
        "错误回包返回时，断开前入队的通知必须已处理"
    );
    client.close().await;
}

// Agent 发来与屏障帧同名的帧不能进入通知队列，否则可凭递增编号提前放行真正的屏障。
#[tokio::test]
async fn agent_cannot_forge_a_barrier_frame() {
    let (client, channels) = order_fixture().await;
    let AcpChannels {
        mut updates,
        requests: _requests,
    } = channels;
    emit(
        &client,
        vec![
            json!({"jsonrpc":"2.0","method":"$/elves/order_barrier","params":{"barrierId":1}}),
            chunk_frame("real"),
        ],
    )
    .await;
    let first = tokio::time::timeout(Duration::from_secs(3), updates.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first["params"]["update"]["content"]["text"], "real",
        "伪造的屏障帧应被丢弃"
    );
    client.close().await;
}

#[tokio::test]
async fn dropping_acp_client_without_close_immediately_terminates_child_and_releases_lease() {
    // 故意忽略 stdin EOF（用定时保活句柄），验证不调用 close() 直接 drop(client) 仍能立刻终止子进程，
    // 不会因为读帧任务持有强 Arc 而破坏 kill_on_drop / KILL_ON_JOB_CLOSE。
    let command = build_node_acp_command("setInterval(() => {}, 60000);");
    let config = EnvConfig {
        distribution: "drop-kill-test".into(),
        user: "tester".into(),
        executable: "/usr/bin/agy".into(),
    };
    let lease = super::super::agy_update::lease(&config);
    let (client, mut channels) = AcpClient::spawn_command_leased(command, Some(lease))
        .await
        .unwrap();
    assert!(super::super::agy_update::in_use(&config));
    drop(client);
    // 子进程被立即终止后，stdout 关闭，updates 通道在短时间内返回 None 且更新租约释放。
    let ended = tokio::time::timeout(Duration::from_secs(3), channels.updates.recv())
        .await
        .expect("直接 drop AcpClient 必须在 3 秒内终止忽略 stdin EOF 的子进程");
    assert!(ended.is_none());
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while super::super::agy_update::in_use(&config) {
        assert!(
            std::time::Instant::now() < deadline,
            "drop AcpClient 后读帧任务持有的更新租约必须及时释放"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[test]
fn acp_command_with_conn_id_injects_wsl_env_without_affecting_local() {
    let local = EnvConfig {
        distribution: String::new(),
        user: String::new(),
        executable: if cfg!(windows) {
            r"C:\agy\agy.exe".into()
        } else {
            "/usr/bin/agy".into()
        },
    };
    let local_cmd =
        AcpClient::acp_command_with_conn_id(&local, "", "", None, false, None, Some("host-abc"))
            .unwrap();
    let local_envs: HashMap<String, Option<String>> = local_cmd
        .as_std()
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|x| x.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert!(!local_envs.contains_key(ELVES_ACP_CONN_ID_ENV));

    if cfg!(windows) {
        let wsl = EnvConfig {
            distribution: "Ubuntu".into(),
            user: "alice".into(),
            executable: "/usr/bin/agy".into(),
        };
        let wsl_cmd = AcpClient::acp_command_with_conn_id(
            &wsl,
            "",
            "/work",
            None,
            true,
            Some("95%"),
            Some("host-xyz"),
        )
        .unwrap();
        let args: Vec<String> = wsl_cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.iter().any(|a| a == "ELVES_ACP_CONN_ID=host-xyz"),
            "WSL 多路复用命令须通过 env 注入 ELVES_ACP_CONN_ID，实际参数: {args:?}"
        );
    }
}

async fn spawn_node_multiplexed_script(script: &str) -> Arc<AcpClient> {
    AcpClient::spawn_command_multiplexed(build_node_acp_command(script))
        .await
        .unwrap()
}

async fn spawn_node_multiplexed_json_handler(handler_body: &str) -> Arc<AcpClient> {
    let script = format!(
        "const rl = require('readline').createInterface({{ input: process.stdin }});\
         rl.on('line', (line) => {{\
           let q; try {{ q = JSON.parse(line); }} catch {{ return; }}\
           {handler_body}\
         }});"
    );
    spawn_node_multiplexed_script(&script).await
}

#[tokio::test]
async fn multiplexed_client_isolates_sessions_barriers_early_frames_and_cancel_requests() {
    let client = spawn_node_multiplexed_script(
        r#"
                const rl = require('readline').createInterface({ input: process.stdin });
                rl.on('line', (line) => {
                  const q = JSON.parse(line);
                  if (q.method === 'session/new') {
                    const sid = q.params.cwd === 'c1' ? 's-1' : 's-2';
                    // 模拟 session/new 返回前提前推送 available_commands_update
                    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'goal'}]}} }));
                    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{sessionId:sid}}));
                    return;
                  }
                  if (q.method === 'session/prompt') {
                    const sid = q.params.sessionId;
                    const text = q.params.prompt[0].text;
                    if (text === 'elicit') {
                      console.log(JSON.stringify({jsonrpc:'2.0',id:'elicit-s1',method:'elicitation/create',params:{sessionId:sid,mode:'form',message:'q',requestedSchema:{type:'object',properties:{}}}}));
                      console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                      return;
                    }
                    if (text === 'cancel_elicit') {
                      // 故意不带 sessionId，验证按 request_owners 反查路由到 s-1
                      console.log(JSON.stringify({jsonrpc:'2.0',method:'$/cancel_request',params:{requestId:'elicit-s1'}}));
                      console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                      return;
                    }
                    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:sid+':'+text}}}}));
                    console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:{stopReason:'end_turn'}}));
                  }
                });
                "#,
    )
    .await;
    assert!(client.os_pid().is_some());

    // 1. session/new 返回前提前到达的早到帧应被精确缓冲并在 attach_session 后按所属会话交付。
    let r1 = client.session_new("c1").await.unwrap();
    assert_eq!(r1["sessionId"], "s-1");
    let mut s1 = client.attach_session("s-1");
    let early1 = tokio::time::timeout(Duration::from_secs(2), s1.channels.updates.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(early1["params"]["sessionId"], "s-1");
    assert_eq!(
        early1["params"]["update"]["sessionUpdate"],
        "available_commands_update"
    );

    let r2 = client.session_new("c2").await.unwrap();
    assert_eq!(r2["sessionId"], "s-2");
    let mut s2 = client.attach_session("s-2");
    let early2 = tokio::time::timeout(Duration::from_secs(2), s2.channels.updates.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(early2["params"]["sessionId"], "s-2");

    // 2. s-1 通知泵通过确定性门控停在慢处理点，验证在 s-1 尚未放行前 s-2 的 prompt 回执可直接完成、不被 s-1 屏障阻塞，且双方帧互不串台。
    let s1_log: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let s2_log: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    let (s1_entered_tx, s1_entered_rx) = oneshot::channel::<()>();
    let (s1_release_tx, s1_release_rx) = oneshot::channel::<()>();
    spawn_update_pump(
        s1.order.clone(),
        s1.channels.updates,
        s1_log.clone(),
        Duration::ZERO,
        None,
        Some(s1_entered_tx),
        Some(s1_release_rx),
    );
    spawn_update_pump(
        s2.order.clone(),
        s2.channels.updates,
        s2_log.clone(),
        Duration::ZERO,
        None,
        None,
        None,
    );

    let c_a = client.clone();
    let t_a = tokio::spawn(async move {
        c_a.session_prompt("s-1", vec![json!({"type":"text","text":"slow"})])
            .await
            .unwrap();
    });
    tokio::time::timeout(Duration::from_secs(5), s1_entered_rx)
        .await
        .expect("s-1 通知泵应先收到 slow 帧并停在慢处理点")
        .expect("s-1 通知泵观测通道不应提前关闭");

    // 在 s-1 尚未放行前执行 s-2：若跨会话串行阻塞则此处必超时，直接完成即可确定性证明并发非阻塞。
    tokio::time::timeout(
        Duration::from_secs(5),
        client.session_prompt("s-2", vec![json!({"type":"text","text":"fast"})]),
    )
    .await
    .expect("s-2 回执不应被停滞中的 s-1 通知泵屏障拖住")
    .unwrap();
    assert!(
        !t_a.is_finished(),
        "s-1 通知泵未放行前，s-1 自身回执仍应被 s-1 顺序屏障拦住"
    );
    assert!(s1_log.lock().unwrap().is_empty());
    assert_eq!(s2_log.lock().unwrap().as_slice(), ["s-2:fast"]);

    let _ = s1_release_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), t_a)
        .await
        .expect("放行 s-1 通知泵后回执应立即完成")
        .unwrap();
    assert_eq!(s1_log.lock().unwrap().as_slice(), ["s-1:slow"]);
    assert_eq!(s2_log.lock().unwrap().as_slice(), ["s-2:fast"]);

    // 3. s-1 收到 elicitation/create 仅阻塞 s-1 的后续 prompt，不阻塞 s-2；
    //    且不带 sessionId 的 $/cancel_request 经 request_owners 精准路由到 s-1。
    client
        .session_prompt("s-1", vec![json!({"type":"text","text":"elicit"})])
        .await
        .unwrap();
    let req = tokio::time::timeout(Duration::from_secs(2), s1.channels.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(req.request.method, "elicitation/create");
    assert!(client.session_has_pending_elicitation("s-1"));
    assert!(!client.session_has_pending_elicitation("s-2"));
    assert!(
        client
            .session_prompt("s-1", vec![json!({"type":"text","text":"blocked"})])
            .await
            .is_err(),
        "s-1 等待表单期间应拒绝 s-1 的普通 prompt"
    );
    // s-2 仍能正常发送 prompt
    client
        .session_prompt("s-2", vec![json!({"type":"text","text":"cancel_elicit"})])
        .await
        .unwrap();
    let cancel_req = tokio::time::timeout(Duration::from_secs(2), s1.channels.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancel_req.request.method, "$/cancel_request");
    assert_eq!(cancel_req.request.id, json!("elicit-s1"));
    assert!(
        s2.channels.requests.try_recv().is_err(),
        "属于 s-1 的 $/cancel_request 不得串发给 s-2"
    );

    let mut exited = client.exited_watch();
    client.close().await;
    assert!(*exited.borrow_and_update());
}

#[tokio::test]
async fn multiplexed_cancel_cleans_pending_reply_respond_touches_activity_and_eviction_cleans_elicitation()
 {
    let client = spawn_node_multiplexed_json_handler(
        r#"
  if (!q.method) return;
  if (q.method === 'fixture/hang') {
    // 故意不回复，测试外层 timeout 取消后 PendingReplyGuard 立即清理 pending 表
    return;
  }
  if (q.method === 'fixture/elicit') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: q.params.rpcId,
      method: 'elicitation/create',
      params: { sessionId: q.params.sessionId, mode: 'form', message: 'q', requestedSchema: { type: 'object', properties: {} } }
    }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
    return;
  }
  if (q.method === 'fixture/flood_early') {
    const sid = q.params.sessionId;
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: 'early-elicit',
      method: 'elicitation/create',
      params: { sessionId: sid, mode: 'form', message: 'q', requestedSchema: { type: 'object', properties: {} } }
    }));
    for (let i = 0; i < 320; i++) {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(i) } } }
      }));
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
    return;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
"#,
    )
    .await;
    let mut s1 = client.attach_session("s-1");

    // 1) 先经 written 通道确定挂起 RPC 已真实登记进 pending 表并写出 stdin，再主动取消外层任务，
    //    验证 PendingReplyGuard 立即清理 pending 条目。
    let (written_tx, written_rx) = oneshot::channel();
    let hang_client = client.clone();
    let hang_task = tokio::spawn(async move {
        hang_client
            .request_observing_write("fixture/hang", json!({}), None, Some(written_tx))
            .await
    });
    tokio::time::timeout(Duration::from_secs(5), written_rx)
        .await
        .expect("fixture/hang 应在超时前完成入表与写入")
        .expect("fixture/hang 写入观测通道不应提前关闭");
    assert!(
        client.has_in_flight_requests().await,
        "取消前挂起请求必须已真实登记在 pending 表中"
    );
    hang_task.abort();
    let join_err = hang_task
        .await
        .expect_err("主动取消挂起 RPC 任务后应返回 Cancelled");
    assert!(join_err.is_cancelled());
    assert!(
        !client.has_in_flight_requests().await,
        "外层取消后 pending 表不得残留幽灵条目锁死宿主回收"
    );

    // 2) respond 必须刷新所属会话的 last_activity_ms 并清除待答表单。
    trigger_test_elicitation(
        &client,
        &mut s1,
        "s-1",
        json!("e-1"),
        "elicit_before_respond",
    )
    .await;
    s1.last_activity_ms.store(1_000, Ordering::Release);
    client
        .respond(
            json!("e-1"),
            Ok(json!({ "action": "accept", "content": {} })),
        )
        .await
        .unwrap();
    assert!(!client.session_has_pending_elicitation("s-1"));
    assert!(
        s1.last_activity_ms.load(Ordering::Acquire) > 1_000,
        "答复审批/表单后必须刷新会话活跃时间戳"
    );

    // 3) 未挂载会话早到帧被 EARLY_BUFFER_CAP 淘汰时，必须同步清理对应的 elicitation 状态。
    client
        .request_with_timeout(
            "fixture/flood_early",
            json!({ "sessionId": "s-orphan" }),
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
    // 同步发一条普通请求确保 stdout 已读完前面所有 flood 帧
    client
        .request_with_timeout("fixture/ping", json!({}), Some(Duration::from_secs(2)))
        .await
        .unwrap();
    assert!(
        !client.session_has_pending_elicitation("s-orphan"),
        "早到队列淘汰 elicitation 帧后必须同步清理 elicitations_by_session，不得永久锁死宿主回收"
    );

    // 4) 进程关闭且读帧任务退出（router.closed == true）后，再调用 attach_session 不得往 by_session 插入孤儿通道。
    client.close().await;
    assert!(client.has_exited());
    // close() 只等待 OS 进程退出，通过事件通道等待独立 stdout 读帧任务执行完 fail_pending()（先置 router.closed = true 再清空 by_session）。
    assert!(
        tokio::time::timeout(Duration::from_secs(2), s1.channels.updates.recv())
            .await
            .expect("reader 任务应在进程退出后及时关闭会话路由发送端")
            .is_none(),
        "reader 退出后已有会话通道必须关闭"
    );
    let _late = client.attach_session("s-after-close");
    assert!(
        !client
            .router
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .by_session
            .contains_key("s-after-close"),
        "reader 退出后 attach_session 不得向已关闭路由器注册新通道"
    );
}

#[tokio::test]
async fn multiplexed_concurrent_write_frame_serializes_via_write_gate_without_false_503() {
    let client = spawn_node_multiplexed_json_handler(
        r#"
  if (q.id === undefined) return;
  if (q.method === 'session/prompt') {
    const sid = q.params.sessionId;
    const text = q.params.prompt[0].text;
    setTimeout(() => {
      console.log(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sid + ':' + text } } }
      }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { stopReason: 'end_turn', echo: sid + ':' + text } }));
    }, 5);
    return;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: {} }));
"#,
    )
    .await;
    let sessions: Vec<_> = (0..4)
        .map(|i| {
            let sid = format!("s-conc-{i}");
            let attached = client.attach_session(&sid);
            (sid, attached)
        })
        .collect();

    // 同时向共享 ACP 进程发起 16 个并发写入（远超底层 channel(1) 槽位）：
    // `write_gate` 必须串行化写入，绝不因 try_send 撞满而返回假性 503 `写入队列不可用`。
    let barrier = Arc::new(tokio::sync::Barrier::new(16));
    let mut handles = Vec::with_capacity(16);
    for i in 0..16usize {
        let c = client.clone();
        let b = barrier.clone();
        let sid = format!("s-conc-{}", i % 4);
        let msg = format!("m-{i}");
        handles.push(tokio::spawn(async move {
            b.wait().await;
            c.session_prompt(&sid, vec![json!({ "type": "text", "text": msg })])
                .await
        }));
    }
    for (i, h) in handles.into_iter().enumerate() {
        let res = h
            .await
            .unwrap()
            .unwrap_or_else(|e| panic!("并发请求 #{i} 不得因写入队列竞争失败：{e:#}"));
        assert_eq!(res["stopReason"], "end_turn");
        assert_eq!(res["echo"], format!("s-conc-{}:m-{i}", i % 4));
    }

    drop(sessions);
    client.close().await;
}

#[tokio::test]
async fn writer_broken_marks_client_unhealthy_and_pool_evicts_poisoned_host() {
    let spawn_live_client = || {
        spawn_node_multiplexed_json_handler(
            r#"
  if (q.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { ok: true } }));
"#,
        )
    };

    let notify = Arc::new(tokio::sync::Notify::new());
    let pool = super::super::acp_pool::AcpPool::new(notify);
    let key = super::super::acp_pool::HostKey {
        instance_id: "antigravity:local".into(),
        executable: "agy".into(),
        cwd_key: "e:/poison-host-test".into(),
        app_data_dir: None,
        dangerously_skip_permissions: false,
        auto_compact_override: None,
    };

    let c1 = spawn_live_client().await;
    let (res1, cold1) = pool
        .acquire_or_spawn_for_session(key.clone(), None, None, None, || {
            let k = key.clone();
            let c = c1.clone();
            async move {
                Ok(super::super::acp_pool::ReadyHostBundle {
                    key: k,
                    client: c,
                    init: json!({}),
                    auth: json!({}),
                    gemini_root: None,
                    account: None,
                })
            }
        })
        .await
        .unwrap();
    assert!(cold1);
    let host1 = res1.host().clone();
    drop(res1);
    assert!(c1.is_live());
    assert!(c1.is_healthy_for_pool());

    // 模拟写入任务异常退出但 stdout 仍保持打开（is_live == true, is_writer_broken == true）：
    // 1) write_frame 必须快速失败并返回 DispatchFailure { dispatched: false }；
    // 2) AcpPool::acquire_or_spawn_for_session 必须立即驱逐坏宿主并冷启动健康新宿主，绝不毒化 HostKey。
    c1.mark_writer_broken();
    assert!(c1.is_live(), "stdout 未断时 is_live 仍为 true");
    assert!(c1.is_writer_broken());
    assert!(!c1.is_healthy_for_pool());

    let resume_err = c1
        .session_open(SessionOpenMethod::Resume, "s-broken", ".", None)
        .await
        .unwrap_err();
    let dispatch_failure = resume_err
        .downcast_ref::<crate::service_transport::DispatchFailure>()
        .expect("坏写入器在 session_open(Resume) 快速失败必须返回原始 DispatchFailure");
    assert!(
        !dispatch_failure.dispatched,
        "未写出管道前快速失败必须标记 dispatched = false"
    );

    let prompt_err = c1
        .session_prompt("s-broken", vec![json!({ "type": "text", "text": "hi" })])
        .await
        .unwrap_err();
    let api_err = prompt_err.downcast_ref::<ApiError>().expect(
        "session_prompt 应经 map_mutating_rpc_error 将写前 DispatchFailure 映射为 ApiError",
    );
    assert_eq!(api_err.status_code(), 503);
    assert!(
        !api_err.outcome_unknown,
        "坏写入器写前快速失败必须保持 outcome_unknown = false，不阻断可靠重试"
    );

    let (res2, cold_start) = pool
        .acquire_or_spawn_for_session(key.clone(), None, None, None, || {
            let k = key.clone();
            async move {
                let c2 = spawn_live_client().await;
                Ok(super::super::acp_pool::ReadyHostBundle {
                    key: k,
                    client: c2,
                    init: json!({}),
                    auth: json!({}),
                    gemini_root: None,
                    account: None,
                })
            }
        })
        .await
        .unwrap();
    assert!(
        cold_start,
        "遇到坏宿主时必须冷启动全新健康宿主而非复用坏宿主"
    );
    let host2 = res2.host().clone();
    assert_ne!(host2.id, host1.id);
    assert!(host2.client.is_healthy_for_pool());
    assert_ne!(
        host1.state(),
        super::super::acp_pool::HostState::Active,
        "被驱逐的坏宿主不得继续停留在 Active 状态"
    );

    // 空置的坏宿主应被异步关闭退出，释放进程资源。
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    while host1.client.is_live() {
        assert!(
            std::time::Instant::now() < deadline,
            "被驱逐的空坏宿主必须在短时间内退出"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 验证持槽位期间写入器损坏时，HostSlotReservation::drop 同样自动将宿主标为非 Active 并触发关闭。
    host2.client.mark_writer_broken();
    drop(res2);
    assert_ne!(
        host2.state(),
        super::super::acp_pool::HostState::Active,
        "预占槽位释放时若写入器已损坏，必须立即退出 Active 并安排关闭"
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    while host2.client.is_live() {
        assert!(
            std::time::Instant::now() < deadline,
            "reservation drop 触发的坏宿主关闭必须及时退出"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn cancelled_write_frame_does_not_poison_healthy_shared_host() {
    let client = spawn_node_multiplexed_json_handler(
        r#"
  if (q.id === undefined) return;
  console.log(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: { ok: true, m: q.method } }));
"#,
    )
    .await;

    // 确定性占满底层容量-1 writer 通道的唯一槽位，分别验证：
    // 1) 写任务阻塞在 `writer.reserve()` 上后被取消，会正确释放 `write_gate` 且绝不错误置位 `writer_broken`；
    // 2) 当通道槽位被占用时，后续正常请求会在 `writer.reserve()` 等待槽位腾空而非 `try_send` 撞满毒死健康共享宿主。
    let large_text = "x".repeat(64 * 1024);
    for round in 0..3usize {
        // 1) 先占满容量-1 通道唯一槽位，确定性让写任务持有 write_gate 并阻塞在 writer.reserve()，随后取消。
        let hold_for_cancel = client
            .writer
            .reserve()
            .await
            .expect("健康宿主 writer 通道应可预留");
        let c1 = client.clone();
        let payload = large_text.clone();
        let cancelled = tokio::spawn(async move {
            let _ = c1
                .notify(
                    "session/cancel",
                    json!({ "sessionId": format!("c-{round}"), "pad": payload }),
                )
                .await;
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while client.write_gate.try_lock().is_ok() {
                assert!(
                    !cancelled.is_finished(),
                    "第 {round} 轮通道满槽时写任务应阻塞在 writer.reserve()，不得直接撞满失败退出"
                );
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("被取消写任务应在超时前持锁进入 writer.reserve()");
        tokio::task::yield_now().await;
        assert!(
            !cancelled.is_finished(),
            "第 {round} 轮通道槽位尚未释放前，写任务应停留在 writer.reserve()"
        );
        assert!(
            client.is_healthy_for_pool(),
            "第 {round} 轮阻塞在 writer.reserve() 期间不得错误标坏宿主"
        );
        cancelled.abort();
        let cancel_err = cancelled
            .await
            .expect_err("取消阻塞中的写任务应返回 Cancelled");
        assert!(cancel_err.is_cancelled());
        assert!(
            client.write_gate.try_lock().is_ok(),
            "第 {round} 轮写任务取消后必须释放 write_gate"
        );
        assert!(
            client.is_healthy_for_pool(),
            "第 {round} 轮写取消不得误把健康共享宿主标为 writer_broken"
        );
        drop(hold_for_cancel);

        // 2) 模拟通道短暂满槽（如残留帧待写入器消费），验证后续正常请求在 writer.reserve() 等待并在腾槽后成功返回。
        let hold_for_survivor = client
            .writer
            .reserve()
            .await
            .expect("健康宿主 writer 通道应可再次预留");
        let c2 = client.clone();
        let survivor = tokio::spawn(async move {
            c2.request_with_timeout(
                "fixture/ping",
                json!({ "round": round }),
                Some(Duration::from_secs(5)),
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while client.write_gate.try_lock().is_ok() {
                assert!(
                    !survivor.is_finished(),
                    "第 {round} 轮通道满槽时后续正常请求应等待 writer.reserve()，不得因 try_send 撞满提前失败"
                );
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("后续正常请求应在超时前持锁进入 writer.reserve()");
        tokio::task::yield_now().await;
        assert!(
            !survivor.is_finished(),
            "第 {round} 轮槽位释放前正常请求应停在 writer.reserve() 等待"
        );
        assert!(client.is_healthy_for_pool());
        drop(hold_for_survivor);

        let res = tokio::time::timeout(Duration::from_secs(5), survivor)
            .await
            .expect("释放通道槽位后正常请求应在超时前完成")
            .unwrap()
            .unwrap_or_else(|e| panic!("第 {round} 轮取消竞态后健康宿主写入失败：{e:#}"));
        assert_eq!(res["ok"], true);
        assert!(
            client.is_healthy_for_pool(),
            "第 {round} 轮写取消不得误把健康共享宿主标为 writer_broken"
        );
    }

    client.close().await;
}

#[tokio::test]
async fn auth_stdout_prefix_fails_pending_with_424_and_terminates_child() {
    let command = build_node_acp_command(
        r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let q; try { q = JSON.parse(line); } catch { return; }
  if (q.method === 'authenticate') {
    console.log('Open the following link to authenticate the ACP server: https://example.invalid/oauth');
    setInterval(() => {}, 60_000);
  }
});
"#,
    );
    let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
    let err = client
        .request_with_timeout("authenticate", json!({}), Some(Duration::from_secs(5)))
        .await
        .expect_err("打印 OAuth 链接后应立即失败返回 424");
    let api_err = err
        .downcast_ref::<crate::ApiError>()
        .expect("错误应保留 ApiError 类型");
    assert_eq!(api_err.status_code(), crate::BACKEND_AUTH_REQUIRED_STATUS);
    assert_eq!(api_err.error_payload(false)["backendAuthRequired"], true);

    let mut exited = client.exited_watch();
    if !*exited.borrow() {
        tokio::time::timeout(Duration::from_secs(5), exited.changed())
            .await
            .expect("未登录主动中断后子进程应自动退出")
            .unwrap();
    }
    assert!(!client.is_live());
}

#[tokio::test]
async fn non_json_exit_includes_stderr_detail_and_extracts_authenticated_email() {
    let command = build_node_acp_command(
        r#"
console.error('I1211 10:00:00.123456 12345 server_oauth.go:42] OAuth: authenticated successfully as alice@example.com');
console.error('fatal transport error');
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', () => {
  setTimeout(() => process.exit(2), 30);
});
"#,
    );
    let (client, _channels) = AcpClient::spawn_command(command).await.unwrap();
    let err = client
        .request_with_timeout("initialize", json!({}), Some(Duration::from_secs(5)))
        .await
        .expect_err("子进程异常退出时在途请求应收到 503 错误");
    assert!(
        err.to_string().contains("fatal transport error"),
        "退出报错应附带 stderr 摘要，实际：{err:#}"
    );
    let email = client.login_email().await;
    assert_eq!(email.as_deref(), Some("alice@example.com"));
}

async fn trigger_test_elicitation(
    client: &AcpClient,
    session: &mut AttachedSession,
    session_id: &str,
    rpc_id: Value,
    label: &str,
) {
    client
        .request_with_timeout(
            "fixture/elicit",
            json!({ "sessionId": session_id, "rpcId": rpc_id }),
            Some(Duration::from_secs(2)),
        )
        .await
        .unwrap();
    let _req = tokio::time::timeout(Duration::from_secs(2), session.channels.requests.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        client.session_has_pending_elicitation(session_id),
        "{label}"
    );
}

#[tokio::test]
async fn supervised_wsl_child_stdin_eof_exits_under_200ms_during_concurrent_breakaway_spawn() {
    use elves_core::process::{
        DetachedChild, DetachedSpawnOptions, IsolatedStdio, hidden_command, hidden_tokio_command,
        spawn_hidden_detached,
    };
    use std::process::Stdio;
    use tokio::io::AsyncBufReadExt;

    const STAGE_VAR: &str = "ELVES_TEST_SUPERVISED_BREAKAWAY_EOF_STAGE";
    const TEST_NAME: &str = "antigravity::acp::tests::supervised_wsl_child_stdin_eof_exits_under_200ms_during_concurrent_breakaway_spawn";
    const SENTINEL: &str = "supervised-breakaway-eof-under-200ms-ok";

    // 在独占子测试进程内运行，避免并行 cargo test 中其他普通 Stdio::piped() 子进程误继承
    // 本测试显式标为可继承的 SupervisedWslChild stdin 写端句柄，既零抖动又确保破坏性自检 100% 有效。
    #[cfg(windows)]
    if std::env::var(STAGE_VAR).ok().as_deref() != Some("isolated_child") {
        let output = hidden_command(std::env::current_exe().unwrap())
            .args(["--exact", TEST_NAME, "--nocapture"])
            .env(STAGE_VAR, "isolated_child")
            .stdin(Stdio::null())
            .output()
            .expect("启动句柄隔离联测子测试进程失败");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains(SENTINEL),
            "SupervisedWslChild 与 breakaway 并发句柄隔离联测失败: status={:?}\nstdout={}\nstderr={}",
            output.status,
            stdout,
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }

    struct CleanupDetachedOnDrop(Vec<DetachedChild>);
    impl Drop for CleanupDetachedOnDrop {
        fn drop(&mut self) {
            for child in &mut self.0 {
                let _ = child.start_kill();
                let _ = child.wait();
            }
        }
    }

    let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
    let before = crate::wsl_gateway::metrics_snapshot();

    for round in 0..5usize {
        let mut cmd = hidden_tokio_command("node");
        cmd.args([
            "-e",
            "console.log('READY'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(false);
        let child = cmd.spawn().expect("启动受管 EOF 测试子进程失败");
        let mut supervised = crate::wsl_gateway::SupervisedWslChild::from_spawned(
            child,
            None,
            crate::wsl_gateway::next_wsl_token(),
        );

        let stdout = supervised.take_stdout().expect("stdout 应存在");
        let mut reader = tokio::io::BufReader::new(stdout);
        let mut ready_line = String::new();
        tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut ready_line))
            .await
            .expect("等待受管子进程 READY 超时")
            .expect("读取受管子进程 READY 失败");
        assert!(
            ready_line.contains("READY"),
            "round {round} 未收到 READY: {ready_line:?}"
        );

        // Windows 下将受管子进程的 stdin 写端显式标为可继承，精准验证 spawn_hidden_detached(..., breakaway: true)
        // 的 STARTUPINFOEXW + PROC_THREAD_ATTRIBUTE_HANDLE_LIST 严密封堵句柄泄漏。
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation};
            let stdin_ref = supervised.stdin_mut().expect("stdin 应存在");
            unsafe {
                SetHandleInformation(
                    HANDLE(stdin_ref.as_raw_handle()),
                    HANDLE_FLAG_INHERIT.0,
                    HANDLE_FLAG_INHERIT,
                )
                .expect("设置 SupervisedWslChild stdin 写端可继承失败");
            }
        }

        let spawn_long_lived_breakaway = || -> DetachedChild {
            #[cfg(windows)]
            let breakaway_cmd = {
                let mut c = hidden_command("ping");
                c.args(["-n", "30", "127.0.0.1"]);
                c
            };
            #[cfg(not(windows))]
            let breakaway_cmd = {
                let mut c = hidden_command("node");
                c.args(["-e", "setInterval(() => {}, 60000);"]);
                c
            };
            spawn_hidden_detached(
                &breakaway_cmd,
                DetachedSpawnOptions {
                    stdin: IsolatedStdio::Null,
                    stdout: IsolatedStdio::Null,
                    stderr: IsolatedStdio::Null,
                    breakaway: true,
                    kill_on_drop: false,
                },
            )
            .expect("并发启动 breakaway 子进程失败")
        };

        // 先在 stdin 尚未关闭前拉起 1 个长驻 breakaway 子进程并保持存活，同时再并发拉起 1 个 breakaway 子进程与
        // graceful_shutdown() 正面重叠竞争：若存在任何句柄继承泄漏，Stage 1 必卡死 1500ms 并跌入 Stage 4。
        let mut spawned = CleanupDetachedOnDrop(vec![spawn_long_lived_breakaway()]);
        let concurrent_spawner = tokio::task::spawn_blocking(spawn_long_lived_breakaway);

        let started = std::time::Instant::now();
        let stage = supervised.graceful_shutdown().await;
        let elapsed = started.elapsed();

        if let Ok(extra) = concurrent_spawner.await {
            spawned.0.push(extra);
        }
        drop(spawned);

        assert_eq!(
            stage,
            crate::wsl_gateway::ShutdownStage::Stage1Eof,
            "round {round} 必须在 Stage 1 EOF 优雅退出，实得 {stage:?}"
        );
        assert!(
            elapsed < Duration::from_millis(200),
            "round {round} 并发 breakaway 创建期间 Stage 1 EOF 必须在 < 200ms 内退出，实耗 {elapsed:?}"
        );
    }

    let after = crate::wsl_gateway::metrics_snapshot();
    assert!(
        after.stage1_eof_exits >= before.stage1_eof_exits + 5,
        "5 轮联测应至少记 5 次 Stage 1 EOF 退出: before={} after={}",
        before.stage1_eof_exits,
        after.stage1_eof_exits
    );
    assert_eq!(
        after.stage4_forced_kills, before.stage4_forced_kills,
        "并发 breakaway 子进程期间 stage4_forced_kills 增量必须为 0: before={} after={}",
        before.stage4_forced_kills, after.stage4_forced_kills
    );
    assert_eq!(
        after.stage4_forced_kills, 0,
        "独占测试进程内 stage4_forced_kills 必须恒为 0"
    );
    println!("{SENTINEL}");
}
