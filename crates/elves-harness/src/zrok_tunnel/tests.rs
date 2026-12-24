use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

const BOUND_STATUS: &str = "Environment:\nAccount Token <<SET>>\nEnvZId <<SET>>";
const UNBOUND_STATUS: &str = "To create a local environment use the zrok2 enable command.";
const ALREADY_ENABLED: &str =
    "[ERROR] you already have an enabled environment, zrok2 disable first before you zrok2 enable";

struct ScriptedCommands {
    replies: Mutex<VecDeque<(&'static str, anyhow::Result<CommandOutput>)>>,
    calls: Mutex<Vec<String>>,
}

impl ScriptedCommands {
    fn new(
        replies: impl IntoIterator<Item = (&'static str, anyhow::Result<CommandOutput>)>,
    ) -> Self {
        Self {
            replies: Mutex::new(replies.into_iter().collect()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn assert_calls(&self, expected: &[&str]) {
        assert_eq!(*self.calls.lock().unwrap(), expected);
        assert!(self.replies.lock().unwrap().is_empty());
    }
}

#[async_trait::async_trait]
impl EnvironmentCommands for ScriptedCommands {
    fn verify_program(&self, _program: &Path) -> anyhow::Result<()> {
        Ok(())
    }

    async fn run(
        &self,
        _program: &Path,
        args: &[&str],
        _timeout: Duration,
    ) -> anyhow::Result<CommandOutput> {
        let (expected, result) = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected environment command");
        assert_eq!(args[0], expected);
        self.calls.lock().unwrap().push(args[0].to_owned());
        result
    }
}

fn command_success(stdout: &str) -> anyhow::Result<CommandOutput> {
    Ok(CommandOutput {
        success: true,
        code: Some(0),
        stdout: stdout.into(),
        stderr: String::new(),
    })
}

fn command_failure(stderr: &str) -> anyhow::Result<CommandOutput> {
    Ok(CommandOutput {
        success: false,
        code: Some(1),
        stdout: String::new(),
        stderr: stderr.into(),
    })
}

#[test]
fn resolves_windows_and_macos_zrok_assets() {
    let win = resolve_zrok_asset_spec("windows", "x86_64").expect("windows x64 supported");
    assert_eq!(
        win.archive_url,
        "https://github.com/openziti/zrok/releases/download/v2.0.8/zrok_2.0.8_windows_amd64.tar.gz"
    );
    assert_eq!(
        win.archive_sha256,
        "661a12c56c9610c71fc859fdf161873a5833c762b45c37ff5241e682b5017917"
    );
    assert_eq!(win.binary_name, "zrok2.exe");
    assert_eq!(win.managed_suffix, ".exe");
    assert_eq!(
        win.program_sha256,
        "771d63d500f64c2a0858ef44439d2dbe75db51d1d288bf77a69cdc56e535be3a"
    );

    let mac_arm = resolve_zrok_asset_spec("macos", "aarch64").expect("macos arm64 supported");
    assert_eq!(
        mac_arm.archive_url,
        "https://github.com/openziti/zrok/releases/download/v2.0.8/zrok_2.0.8_darwin_arm64.tar.gz"
    );
    assert_eq!(
        mac_arm.archive_sha256,
        "4bf2ec6cf7c42accdf96e575f7c163f0c4ab26ecb080b4ab481fc43ee1cdd98e"
    );
    assert_eq!(mac_arm.binary_name, "zrok2");
    assert_eq!(mac_arm.managed_suffix, "");
    assert_eq!(
        mac_arm.program_sha256,
        "63ce90c6b3fb62b018ebb0479f29b0c3fadc9ae73988ab50388f3553d7014caf"
    );

    let mac_x64 = resolve_zrok_asset_spec("macos", "x86_64").expect("macos x64 supported");
    assert_eq!(
        mac_x64.archive_url,
        "https://github.com/openziti/zrok/releases/download/v2.0.8/zrok_2.0.8_darwin_amd64.tar.gz"
    );
    assert_eq!(
        mac_x64.archive_sha256,
        "788c37f1f9c4b192e725979bcb5e8e15e93aed87c1de1d208142d50611999d1d"
    );
    assert_eq!(mac_x64.binary_name, "zrok2");
    assert_eq!(mac_x64.managed_suffix, "");
    assert_eq!(
        mac_x64.program_sha256,
        "32c0aa1976c8e37ea9d55f1000c1f4655a7758f5d903d874cb68d8ef50d9fe4c"
    );

    assert!(resolve_zrok_asset_spec("linux", "x86_64").is_none());
}

#[test]
fn command_diagnostic_summarizes_tls_panics() {
    let output = command_failure(
        "panic: client version error accessing api endpoint 'https://api-v2.zrok.io': \
             Post \"https://api-v2.zrok.io/api/v2/clientVersionCheck\": net/http: TLS handshake timeout\n\
             \ngoroutine 1 [running]:\nmain.(*listNamesCommand).run()\n\t/home/runner/work/zrok/listNames.go:43",
    )
    .unwrap();

    let diagnostic = command_diagnostic(&output);
    assert_eq!(
        diagnostic,
        "连接 zrok 控制服务超时（TLS 握手超时），请稍后重试"
    );
}

#[test]
fn command_diagnostic_keeps_failure_reason_without_panic_stack() {
    let output = command_failure(
        "\x1b[31mpanic: permission denied: name is already reserved\x1b[0m\n\
             \ngoroutine 1 [running]:\nmain.(*listNamesCommand).run()\n\t/home/runner/work/zrok/listNames.go:43",
    )
    .unwrap();

    assert_eq!(
        command_diagnostic(&output),
        "permission denied: name is already reserved"
    );
}

#[tokio::test]
async fn reserved_name_query_retries_tls_timeout_and_reuses_existing_name() {
    let commands = ScriptedCommands::new([
        (
            "list",
            command_failure("panic: net/http: TLS handshake timeout\n\ngoroutine 1 [running]:"),
        ),
        (
            "list",
            command_success(
                r#"[
                        {"name":"temporary-share","namespaceToken":"public"},
                        {"name":"elves-test","namespaceToken":"public","reserved":true}
                    ]"#,
            ),
        ),
    ]);

    ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
        .await
        .unwrap();

    commands.assert_calls(&["list", "list"]);
}

#[tokio::test]
async fn reserved_name_query_stops_after_second_tls_timeout() {
    let commands = ScriptedCommands::new([
        ("list", command_failure("panic: TLS handshake timeout")),
        ("list", command_failure("panic: TLS handshake timeout")),
    ]);

    let error = ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
        .await
        .unwrap_err();

    assert_eq!(
        error.to_string(),
        "无法读取 zrok 固定公网名称：连接 zrok 控制服务超时（TLS 握手超时），请稍后重试"
    );
    commands.assert_calls(&["list", "list"]);
}

#[tokio::test]
async fn reserved_name_query_does_not_retry_credentials_or_invalid_json() {
    for reply in [
        command_failure("permission denied"),
        command_success("invalid json"),
        command_success(r#"[{"name":"elves-test","namespaceToken":"public","reserved":"true"}]"#),
        command_success(r#"[{"name":"elves-test","namespaceToken":"public","reserved":null}]"#),
        command_success(r#"[{"namespaceToken":"public","reserved":true}]"#),
        command_success(r#"[{"name":"elves-test","reserved":true}]"#),
        Err(anyhow::anyhow!("无法执行 zrok 命令")),
    ] {
        let commands = ScriptedCommands::new([("list", reply)]);

        assert!(
            ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
                .await
                .is_err()
        );
        commands.assert_calls(&["list"]);
    }
}

#[tokio::test]
async fn reserved_name_query_does_not_reuse_or_recreate_non_reserved_name() {
    for payload in [
        r#"[{"name":"elves-test","namespaceToken":"public"}]"#,
        r#"[{"name":"elves-test","namespaceToken":"public","reserved":false}]"#,
    ] {
        let commands = ScriptedCommands::new([("list", command_success(payload))]);

        let error = ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
            .await
            .unwrap_err();

        assert_eq!(
            error.to_string(),
            "该固定公网名称已存在但不是可复用的保留名称"
        );
        commands.assert_calls(&["list"]);
    }
}

#[tokio::test]
async fn reserved_name_registration_accepts_unrelated_non_reserved_names() {
    let commands = ScriptedCommands::new([
        (
            "list",
            command_success(r#"[{"name":"temporary-share","namespaceToken":"public"}]"#),
        ),
        ("create", command_success("")),
    ]);

    ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
        .await
        .unwrap();

    commands.assert_calls(&["list", "create"]);
}

#[tokio::test]
async fn reserved_name_registration_is_not_retried_after_tls_timeout() {
    let commands = ScriptedCommands::new([
        ("list", command_success("[]")),
        ("create", command_failure("panic: TLS handshake timeout")),
    ]);

    let error = ensure_reserved_name(Path::new("unused-zrok.exe"), "elves-test", &commands)
        .await
        .unwrap_err();

    assert!(error.to_string().starts_with("固定公网名称注册失败："));
    assert!(!error.to_string().contains("panic"));
    commands.assert_calls(&["list", "create"]);
}

fn test_service() -> ZrokTunnelService {
    let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../temp/zrok-binding-fix-20261017")
        .join(uuid::Uuid::new_v4().simple().to_string());
    let mut service = ZrokTunnelService::new(&directory, Arc::new(RwLock::new(None)));
    service.installed = true;
    service.program_path = Some(directory.join("nonexistent-zrok-test.exe"));
    service.state = ZrokState::Checking;
    service
}

async fn confirm_environment(
    service: &mut ZrokTunnelService,
    token: Option<&str>,
    commands: &ScriptedCommands,
) -> anyhow::Result<()> {
    let program = service.program_path.clone().unwrap();
    service
        .ensure_environment_bound(&program, token, commands)
        .await
}

#[test]
fn validates_fixed_public_names_and_origins() {
    for value in ["abc", "elves-junxin367", "a1-b2-c3"] {
        assert!(valid_fixed_name(value), "{value}");
        let origin = reqwest::Url::parse(&origin_for_name(value)).unwrap();
        assert!(strict_zrok_origin(&origin), "{origin}");
    }
    for value in [
        "ab",
        "-abc",
        "abc-",
        "ABC",
        "a_b",
        "a.b",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ] {
        assert!(!valid_fixed_name(value), "{value}");
    }
    for value in [
        "https://alpha.shares.zrok.io.evil.test",
        "https://alpha.shares.zrok.io@evil.test",
        "https://alpha.beta.shares.zrok.io",
        "https://-alpha.shares.zrok.io",
        "https://alpha-.shares.zrok.io",
        "https://alpha.shares.zrok.io/path",
        "https://alpha.shares.zrok.io?next=https://evil.test",
        "http://alpha.shares.zrok.io",
    ] {
        assert!(!strict_zrok_origin(&reqwest::Url::parse(value).unwrap()));
    }
}

#[test]
fn detects_bound_status_without_reading_secrets() {
    assert!(status_output_is_bound("Environment:\nAccount Token <<SET>>\nEnvZId <<SET>>").unwrap());
    assert!(
        !status_output_is_bound("To create a local environment use the zrok2 enable command.")
            .unwrap()
    );
    assert!(status_output_is_bound("").is_err());
    assert!(status_output_is_bound("Account Token <<UNSET>>\nEnvZId <<SET>>").is_err());
    assert!(
        !status_output_is_bound(
            "To create a local environment use the \x1b[33;1mzrok2 enable\x1b[0m command."
        )
        .unwrap()
    );
    assert!(
        status_output_is_bound("Environment:\n\x1b[1mAccount Token\x1b[0m <<SET>>\nEnvZId <<SET>>")
            .unwrap()
    );
}

#[tokio::test]
async fn startup_rechecks_stale_unbound_cache_and_reuses_enabled_environment() {
    let mut service = test_service();
    service.bound = false;
    service.environment_checked = true;
    let commands = ScriptedCommands::new([("status", command_success(BOUND_STATUS))]);

    confirm_environment(&mut service, Some("unused invalid token"), &commands)
        .await
        .unwrap();

    assert!(service.bound && service.environment_checked);
    commands.assert_calls(&["status"]);
}

#[tokio::test]
async fn startup_discards_late_environment_probe_before_binding() {
    let mut service = test_service();
    let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
    service.environment_check = Some(tokio::spawn(async move {
        receiver.await?;
        Ok(EnvironmentStatus {
            bound: false,
            detected_name: None,
        })
    }));
    let commands = ScriptedCommands::new([
        ("status", command_success(UNBOUND_STATUS)),
        ("enable", command_success("environment enabled")),
    ]);

    confirm_environment(&mut service, Some("test-token"), &commands)
        .await
        .unwrap();
    assert!(sender.send(()).is_err(), "old probe must be cancelled");
    service.refresh_environment().await;

    assert!(service.bound && service.environment_checked);
    assert!(service.environment_check.is_none());
    commands.assert_calls(&["status", "enable"]);
}

#[tokio::test]
async fn startup_discards_completed_environment_probe_before_fresh_status() {
    let mut service = test_service();
    service.environment_check = Some(tokio::spawn(async {
        Ok(EnvironmentStatus {
            bound: false,
            detected_name: None,
        })
    }));
    tokio::task::yield_now().await;
    assert!(service.environment_check.as_ref().unwrap().is_finished());
    let commands = ScriptedCommands::new([("status", command_success(BOUND_STATUS))]);

    confirm_environment(&mut service, None, &commands)
        .await
        .unwrap();
    service.refresh_environment().await;

    assert!(service.bound && service.environment_checked);
    commands.assert_calls(&["status"]);
}

#[tokio::test]
async fn startup_enables_once_only_after_confirming_environment_is_unbound() {
    let mut service = test_service();
    service.bound = true;
    service.environment_checked = true;
    let commands = ScriptedCommands::new([
        ("status", command_success(UNBOUND_STATUS)),
        ("enable", command_success("environment enabled")),
    ]);

    confirm_environment(&mut service, Some("test-token"), &commands)
        .await
        .unwrap();

    assert!(service.bound && service.environment_checked);
    commands.assert_calls(&["status", "enable"]);
}

#[tokio::test]
async fn startup_recovers_already_enabled_race_only_after_confirming_bound_status() {
    for message in [
        ALREADY_ENABLED,
        "[ERROR] you already have an enabled environment, \x1b[33;1mzrok2 disable\x1b[0m first before you \x1b[33;1mzrok2 enable\x1b[0m",
    ] {
        let mut service = test_service();
        let commands = ScriptedCommands::new([
            ("status", command_success(UNBOUND_STATUS)),
            ("enable", command_failure(message)),
            ("status", command_success(BOUND_STATUS)),
        ]);

        confirm_environment(&mut service, Some("test-token"), &commands)
            .await
            .unwrap();

        assert!(service.bound && service.environment_checked);
        commands.assert_calls(&["status", "enable", "status"]);
    }
}

#[tokio::test]
async fn startup_rejects_already_enabled_race_if_recheck_is_still_unbound() {
    let mut service = test_service();
    let commands = ScriptedCommands::new([
        ("status", command_success(UNBOUND_STATUS)),
        ("enable", command_failure(ALREADY_ENABLED)),
        ("status", command_success(UNBOUND_STATUS)),
    ]);

    let error = service
        .start_public_with_commands(
            Some("test-token"),
            "elves-test",
            true,
            "http://127.0.0.1:45222",
            &commands,
        )
        .await
        .unwrap_err();

    assert!(error.to_string().contains("当前状态仍未绑定"));
    assert!(!service.bound);
    assert_eq!(service.state.as_str(), "error");
    assert_eq!(service.retry_at_ms, 0);
    commands.assert_calls(&["status", "enable", "status"]);
}

#[tokio::test]
async fn startup_rejects_unknown_status_without_enabling_or_discarding_bound_cache() {
    let mut service = test_service();
    service.bound = true;
    service.environment_checked = true;
    let commands = ScriptedCommands::new([("status", command_success("unexpected output"))]);

    let error = service
        .start_public_with_commands(
            Some("test-token"),
            "elves-test",
            true,
            "http://127.0.0.1:45222",
            &commands,
        )
        .await
        .unwrap_err();

    assert!(error.to_string().contains("无法确认"));
    assert!(service.bound);
    assert!(!service.environment_checked);
    assert_eq!(service.state.as_str(), "error");
    service.reconcile(true, "http://127.0.0.1:45222").await;
    assert_eq!(service.state.as_str(), "error");
    assert!(service.environment_check.is_none());
    commands.assert_calls(&["status"]);
}

#[tokio::test]
async fn startup_does_not_retry_ordinary_enable_errors() {
    for message in [
        "invalid token",
        "network timeout",
        "permission denied",
        "already enabled",
    ] {
        let mut service = test_service();
        let commands = ScriptedCommands::new([
            ("status", command_success(UNBOUND_STATUS)),
            ("enable", command_failure(message)),
        ]);

        let error = service
            .start_public_with_commands(
                Some("test-token"),
                "elves-test",
                true,
                "http://127.0.0.1:45222",
                &commands,
            )
            .await
            .unwrap_err();

        assert!(error.to_string().contains(message));
        assert!(!service.bound);
        assert_eq!(service.state.as_str(), "error");
        assert_eq!(service.retry_at_ms, 0);
        commands.assert_calls(&["status", "enable"]);
    }
}

#[tokio::test]
async fn startup_does_not_accept_already_enabled_when_recheck_fails() {
    let mut service = test_service();
    let commands = ScriptedCommands::new([
        ("status", command_success(UNBOUND_STATUS)),
        ("enable", command_failure(ALREADY_ENABLED)),
        ("status", Err(anyhow::anyhow!("simulated status timeout"))),
    ]);

    let error = service
        .start_public_with_commands(
            Some("test-token"),
            "elves-test",
            true,
            "http://127.0.0.1:45222",
            &commands,
        )
        .await
        .unwrap_err();

    assert!(format!("{error:#}").contains("simulated status timeout"));
    assert!(!service.bound && !service.environment_checked);
    assert_eq!(service.state.as_str(), "error");
    commands.assert_calls(&["status", "enable", "status"]);
}

#[tokio::test]
async fn failed_start_can_be_clicked_again_and_read_environment_again() {
    let mut service = test_service();
    let first = ScriptedCommands::new([(
        "status",
        Err(anyhow::anyhow!("simulated first status failure")),
    )]);
    assert!(
        service
            .start_public_with_commands(
                Some("test-token"),
                "elves-test",
                true,
                "http://127.0.0.1:45222",
                &first,
            )
            .await
            .is_err()
    );
    assert_eq!(service.state.as_str(), "error");
    first.assert_calls(&["status"]);
    let second = ScriptedCommands::new([
        ("status", command_success(UNBOUND_STATUS)),
        ("enable", command_success("environment enabled")),
        ("list", Err(anyhow::anyhow!("无法执行 zrok 命令"))),
    ]);

    // 模拟名称查询失败，使第二次启动在绑定完成后结束，不运行真实 zrok。
    let error = service
        .start_public_with_commands(
            Some("test-token"),
            "elves-test",
            true,
            "http://127.0.0.1:45222",
            &second,
        )
        .await
        .unwrap_err();

    assert!(format!("{error:#}").contains("无法执行 zrok 命令"));
    assert!(service.bound && service.environment_checked);
    assert_eq!(service.state.as_str(), "error");
    second.assert_calls(&["status", "enable", "list"]);
}

#[tokio::test]
async fn background_probe_failure_keeps_last_confirmed_binding_and_exits_checking() {
    let mut service = test_service();
    service.bound = true;
    service.environment_checked = true;
    service.environment_check = Some(tokio::spawn(async {
        Err(anyhow::anyhow!("simulated background status failure"))
    }));
    tokio::task::yield_now().await;

    service.refresh_environment().await;
    service.reconcile(true, "http://127.0.0.1:45222").await;

    assert!(service.bound);
    assert!(!service.environment_checked);
    assert_eq!(service.state.as_str(), "error");
    assert!(service.environment_check.is_none());
}

#[tokio::test]
async fn startup_token_validation_failure_exits_checking_without_enabling() {
    for token in [None, Some("invalid token")] {
        let mut service = test_service();
        let commands = ScriptedCommands::new([("status", command_success(UNBOUND_STATUS))]);

        assert!(
            service
                .start_public_with_commands(
                    token,
                    "elves-test",
                    true,
                    "http://127.0.0.1:45222",
                    &commands,
                )
                .await
                .is_err()
        );

        assert_eq!(service.state.as_str(), "error");
        assert_eq!(service.retry_at_ms, 0);
        commands.assert_calls(&["status"]);
    }
}

#[tokio::test]
async fn pending_probe_does_not_restore_checking_after_start_validation_error() {
    let mut service = test_service();
    let (_sender, receiver) = tokio::sync::oneshot::channel::<()>();
    service.environment_check = Some(tokio::spawn(async move {
        receiver.await?;
        Ok(EnvironmentStatus {
            bound: false,
            detected_name: None,
        })
    }));
    assert!(
        service
            .start_public(
                Some("test-token"),
                "invalid name",
                true,
                "http://127.0.0.1:45222",
            )
            .await
            .is_err()
    );

    service.refresh_environment().await;

    assert_eq!(service.state.as_str(), "error");
    let task = service.environment_check.take().unwrap();
    task.abort();
    let _ = task.await;
}

#[cfg(windows)]
async fn test_child() -> Child {
    let mut command = crate::process::hidden_tokio_command(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "zrok_tunnel::tests::job_child",
            "--ignored",
            "--nocapture",
        ])
        .env("ELVES_ZROK_JOB_CHILD", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(line) = lines.next_line().await.unwrap() {
            if line == "job-child-ready" {
                return;
            }
        }
        panic!("test child exited before becoming ready");
    })
    .await
    .unwrap();
    child
}

#[tokio::test]
async fn primary_start_rechecks_binding_after_stale_error_or_backoff() {
    for state in [ZrokState::Error, ZrokState::Backoff] {
        let mut service = test_service();
        service.bound = true;
        service.environment_checked = true;
        service.fixed_name = "elves-test".into();
        service.target = Some("http://127.0.0.1:45222".into());
        service.retry_at_ms = if state == ZrokState::Backoff {
            now_ms() + RETRY_MS
        } else {
            0
        };
        service.error = Some("previous TLS handshake timeout".into());
        service.state = state;
        service.reconcile(true, "http://127.0.0.1:45222").await;
        assert!(service.child.is_none());

        let commands = ScriptedCommands::new([("status", command_success(UNBOUND_STATUS))]);
        let error = service
            .start_for_primary_with_commands("http://127.0.0.1:45222", &commands)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "请输入 zrok token");
        assert!(!service.bound);
        assert_eq!(service.retry_at_ms, 0);
        commands.assert_calls(&["status"]);
    }
}

#[tokio::test]
async fn primary_start_preserves_actual_control_service_error() {
    let mut service = test_service();
    service.fixed_name = "elves-test".into();
    let commands = ScriptedCommands::new([(
        "status",
        Err(anyhow::anyhow!(
            "clientVersionCheck: net/http: TLS handshake timeout"
        )),
    )]);
    let error = service
        .start_for_primary_with_commands("http://127.0.0.1:45222", &commands)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("TLS handshake timeout"));
    assert!(!error.to_string().contains("请先完成绑定"));
    assert_eq!(service.state.as_str(), "error");
    commands.assert_calls(&["status"]);
}

#[cfg(windows)]
#[tokio::test]
async fn primary_start_reuses_live_process_and_preserves_it_on_failed_target_change() {
    let mut service = test_service();
    let target = "http://127.0.0.1:45222";
    service.bound = true;
    service.environment_checked = true;
    service.fixed_name = "elves-test".into();
    service.target = Some(target.into());
    service.child = Some(test_child().await);
    service.state = ZrokState::Ready;
    let origin = origin_for_name(&service.fixed_name);
    *service.origin.write().unwrap() = Some(origin.clone());
    let process_id = service.child.as_ref().unwrap().id();

    let commands = ScriptedCommands::new([]);
    assert_eq!(
        service
            .start_for_primary_with_commands(target, &commands)
            .await
            .unwrap(),
        origin
    );
    assert_eq!(service.child.as_ref().unwrap().id(), process_id);
    commands.assert_calls(&[]);

    let commands =
        ScriptedCommands::new([("status", Err(anyhow::anyhow!("TLS handshake timeout")))]);
    assert!(
        service
            .start_for_primary_with_commands("http://127.0.0.1:45223", &commands)
            .await
            .is_err()
    );
    assert_eq!(service.child.as_ref().unwrap().id(), process_id);
    assert_eq!(service.current_origin(), Some(origin));
    commands.assert_calls(&["status"]);
    service.stop(true).await;
}

#[cfg(windows)]
#[tokio::test]
async fn failed_start_preflight_keeps_current_process_and_origin() {
    let mut service = test_service();
    service.bound = true;
    service.environment_checked = true;
    service.fixed_name = "elves-test".into();
    service.target = Some("http://127.0.0.1:45222".into());
    service.child = Some(test_child().await);
    service.state = ZrokState::Ready;
    service.next_public_check_at_ms = u64::MAX;
    let origin = origin_for_name(&service.fixed_name);
    *service.origin.write().unwrap() = Some(origin.clone());
    let process_id = service.child.as_ref().unwrap().id();

    for fixed_name in ["invalid name", "elves-test"] {
        assert!(
            service
                .start_public(None, fixed_name, true, "http://127.0.0.1:45222")
                .await
                .is_err()
        );
        assert_eq!(service.child.as_ref().unwrap().id(), process_id);
        assert_eq!(service.current_origin(), Some(origin.clone()));
        assert_eq!(service.state.as_str(), "ready");
    }
    let commands =
        ScriptedCommands::new([("status", Err(anyhow::anyhow!("simulated status failure")))]);
    assert!(
        service
            .start_public_with_commands(
                None,
                "elves-test",
                true,
                "http://127.0.0.1:45222",
                &commands,
            )
            .await
            .is_err()
    );
    service.reconcile(true, "http://127.0.0.1:45222").await;

    assert_eq!(service.child.as_ref().unwrap().id(), process_id);
    assert_eq!(service.current_origin(), Some(origin.clone()));
    assert_eq!(service.state.as_str(), "ready");
    assert!(service.environment_check.is_none());
    commands.assert_calls(&["status"]);
    for (replies, expected_calls, expected_error) in [
        (
            vec![
                ("status", command_success(BOUND_STATUS)),
                ("list", Err(anyhow::anyhow!("无法执行 zrok 命令"))),
            ],
            vec!["status", "list"],
            "无法执行 zrok 命令",
        ),
        (
            vec![
                ("status", command_success(BOUND_STATUS)),
                ("list", command_failure("panic: TLS handshake timeout")),
                ("list", command_failure("panic: TLS handshake timeout")),
            ],
            vec!["status", "list", "list"],
            "TLS 握手超时",
        ),
    ] {
        let commands = ScriptedCommands::new(replies);
        let error = service
            .start_public_with_commands(
                None,
                "elves-test",
                true,
                "http://127.0.0.1:45222",
                &commands,
            )
            .await
            .unwrap_err();
        assert!(format!("{error:#}").contains(expected_error));
        assert_eq!(service.child.as_ref().unwrap().id(), process_id);
        assert_eq!(service.current_origin(), Some(origin.clone()));
        assert_eq!(service.state.as_str(), "ready");
        commands.assert_calls(&expected_calls);
    }
    service.stop(true).await;
}

#[cfg(windows)]
#[tokio::test]
async fn changed_target_still_stops_previous_process_after_failed_environment_check() {
    let mut service = test_service();
    service.bound = true;
    service.environment_checked = false;
    service.fixed_name = "elves-test".into();
    service.target = Some("http://127.0.0.1:45222".into());
    service.child = Some(test_child().await);
    service.state = ZrokState::Ready;
    let commands =
        ScriptedCommands::new([("status", Err(anyhow::anyhow!("simulated status failure")))]);
    assert!(
        service
            .start_public_with_commands(
                None,
                "elves-test",
                true,
                "http://127.0.0.1:45222",
                &commands,
            )
            .await
            .is_err()
    );

    service.reconcile(true, "http://127.0.0.1:45223").await;

    assert!(service.child.is_none());
    assert!(service.current_origin().is_none());
    assert_eq!(service.target.as_deref(), Some("http://127.0.0.1:45223"));
    assert_eq!(service.state.as_str(), "error");
    commands.assert_calls(&["status"]);
}

#[test]
fn selects_only_reserved_elves_public_name() {
    let names: Vec<ZrokName> = serde_json::from_str(
        r#"[
                {"name":"unrelated","namespaceToken":"public","reserved":true},
                {"name":"elves-preview","namespaceToken":"private","reserved":true},
                {"name":"elves-temporary","namespaceToken":"public"},
                {"name":"elves-explicit-false","namespaceToken":"public","reserved":false},
                {"name":"elves-junxin367","namespaceToken":"public","reserved":true}
            ]"#,
    )
    .unwrap();
    assert!(!names[2].reserved);
    assert!(!names[3].reserved);
    assert_eq!(
        select_reserved_name(&names).as_deref(),
        Some("elves-junxin367")
    );
}

#[test]
fn reclaims_only_the_current_environments_exact_fixed_public_share() {
    let shares: ZrokShareList = serde_json::from_value(json!({
        "shares":[
            {
                "envZId":"other-environment",
                "frontendEndpoints":["elves-junxin367.shares.zrok.io"],
                "shareMode":"public",
                "shareToken":"other-environment-token",
                "target":"http://127.0.0.1:45222"
            },
            {
                "envZId":"current-environment",
                "frontendEndpoints":["other-name.shares.zrok.io"],
                "shareMode":"public",
                "shareToken":"other-name-token",
                "target":"http://127.0.0.1:45222"
            },
            {
                "envZId":"current-environment",
                "frontendEndpoints":["elves-junxin367.shares.zrok.io"],
                "shareMode":"public",
                "shareToken":"reclaim-me",
                "target":"http://127.0.0.1:45223"
            }
        ]
    }))
    .unwrap();

    assert_eq!(
        reclaimable_share_token(&shares.shares, "current-environment", "elves-junxin367"),
        Some("reclaim-me")
    );
    assert_eq!(
        reclaimable_share_token(&shares.shares, "missing-environment", "elves-junxin367"),
        None
    );
}

#[test]
fn validates_registration_email() {
    assert!(valid_email("user@example.com"));
    assert!(!valid_email("user"));
    assert!(!valid_email("a@localhost"));
    assert!(!valid_email("a b@example.com"));
}

#[test]
fn same_target_does_not_require_restart() {
    assert!(!target_requires_restart(
        Some("http://127.0.0.1:9527"),
        "http://127.0.0.1:9527"
    ));
    assert!(target_requires_restart(
        Some("http://127.0.0.1:9527"),
        "http://127.0.0.1:9528"
    ));
    assert!(!target_requires_restart(None, "http://127.0.0.1:9527"));
}

#[cfg(windows)]
#[test]
#[ignore = "仅由进程生命周期测试调用"]
fn job_child() {
    if std::env::var("ELVES_ZROK_JOB_CHILD").as_deref() != Ok("1") {
        return;
    }
    println!("job-child-ready");
    loop {
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(windows)]
#[tokio::test]
async fn owned_zrok_job_terminates_child_when_closed() {
    let mut command = crate::process::hidden_tokio_command(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            "zrok_tunnel::tests::job_child",
            "--ignored",
            "--nocapture",
        ])
        .env("ELVES_ZROK_JOB_CHILD", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command.spawn().unwrap();
    let job = child_job(&child, "zrok").unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(line) = lines.next_line().await.unwrap() {
            if line == "job-child-ready" {
                return;
            }
        }
        panic!("test child exited before becoming ready");
    })
    .await
    .unwrap();
    drop(job);
    tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .unwrap()
        .unwrap();
}
