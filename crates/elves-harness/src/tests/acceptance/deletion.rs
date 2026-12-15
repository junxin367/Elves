#[cfg(windows)]
#[tokio::test]
#[ignore = "显式 WSL 传输验收：只读核对独立 Claude 测试实例中缺失会话的清理计划"]
async fn permanent_deletion_native_wsl_transport() {
    // AGY-001 扩展规则：projects 可读且原生 jsonl 已缺失时，允许生成仅清理目标残留的计划。
    // 真实 WSL 验收只对随机不存在的 UUID 调用 prepare，核对范围且不得执行 delete。
    let native_id = uuid::Uuid::new_v4().to_string();
    let reply = session_deletion::wsl(
        claude::TEST_WSL_DISTRIBUTION,
        "elves-test",
        json!({"backend":"claude","action":"prepare","nativeId":native_id}),
    )
    .await
    .unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    let plan = &reply["plan"];
    assert_eq!(plan["backend"], "claude");
    assert_eq!(plan["ids"], json!([native_id]));
    assert_eq!(plan["busyIds"], json!([]));
    assert_eq!(plan["files"], json!({}));
    assert_eq!(plan["directories"], json!([]));
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "显式原生验收：仅在隔离目录创建测试会话并调用本机官方 agy CLI"]
async fn permanent_deletion_native_agy_end_to_end() {
    async fn connect(
        executable: &FsPath,
        root: &FsPath,
        project: &FsPath,
        product: &str,
    ) -> (
        Arc<antigravity::acp::AcpClient>,
        antigravity::acp::AcpChannels,
    ) {
        let mut cmd = crate::process::hidden_tokio_command(executable);
        cmd.args([
            "acp",
            "--disable-telemetry",
            "--include-default-customizations=false",
            "--gemini-dir",
        ])
        .arg(root)
        .args(["--app-data-dir", product])
        .current_dir(project)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
        let pair = antigravity::acp::AcpClient::spawn_command(cmd)
            .await
            .unwrap();
        pair.0.initialize().await.unwrap();
        pair
    }
    let executable =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").unwrap()).join("agy/bin/agy.exe");
    assert!(executable.is_file());
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("permanent-native-")
        .tempdir_in(parent)
        .unwrap();
    for product in ["antigravity-cli", "antigravity"] {
        let root = temp.path().join(product).join("gemini");
        let project = temp.path().join(product).join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("keep.txt"), b"preserve").unwrap();
        let (client, _channels) = connect(&executable, &root, &project, product).await;
        let target = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let prompt = vec![
            json!({"type":"text","text":"这是会话删除的隔离验收。只回复 DELETE_TEST_OK 后结束，不调用工具或修改文件。"}),
        ];
        tokio::time::timeout(
            Duration::from_secs(60),
            client.session_prompt(&target, prompt),
        )
        .await
        .unwrap()
        .unwrap();
        let control = client.session_new(project.to_str().unwrap()).await.unwrap()["sessionId"]
            .as_str()
            .unwrap()
            .to_owned();
        let observed = agy_action(&root, "discover", &target);
        assert_eq!(observed["ok"], true, "{observed}");
        assert!(
            observed["plan"]["ids"]
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == &target)
        );
        client.session_close(&target).await.unwrap();
        client.session_close(&control).await.unwrap();
        client.close_idle_for_deletion().await.unwrap();
        let prepared = agy_action(&root, "prepare", &target);
        assert_eq!(prepared["ok"], true, "{prepared}");
        let reply = agy_plan_action(&root, "delete", &prepared["plan"]);
        assert_eq!(reply["ok"], true, "{reply}");
        for _ in 0..2 {
            let (fresh, _channels) = connect(&executable, &root, &project, product).await;
            let rows = fresh
                .request_with_timeout("session/list", json!({}), Some(Duration::from_secs(20)))
                .await
                .unwrap();
            assert!(
                rows["sessions"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|row| row["sessionId"] != target)
            );
            let failure = fresh
                .session_open(
                    crate::antigravity::acp::SessionOpenMethod::Load,
                    &target,
                    project.to_str().unwrap(),
                    None,
                )
                .await
                .unwrap_err();
            assert!(
                failure.to_string().contains("Session not found"),
                "{failure}"
            );
            fresh
                .session_open(
                    crate::antigravity::acp::SessionOpenMethod::Load,
                    &control,
                    project.to_str().unwrap(),
                    None,
                )
                .await
                .unwrap();
            fresh.close_idle_for_deletion().await.unwrap();
            assert_eq!(
                agy_plan_action(&root, "verify", &prepared["plan"])["deleted"],
                true
            );
        }
        assert_eq!(
            std::fs::read(project.join("keep.txt")).unwrap(),
            b"preserve"
        );
    }
}
