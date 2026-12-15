#[cfg(windows)]
#[tokio::test]
#[ignore = "显式运行：需要本机已运行项目指定的 Claude 测试发行版"]
async fn workspace_preview_owned_wsl_project_reads_real_file() {
    let distribution = crate::claude::TEST_WSL_DISTRIBUTION;
    let dir = tempfile::Builder::new()
        .prefix("elves-file-preview-")
        .tempdir_in(crate::preferences::wsl_path(distribution, "/tmp").unwrap())
        .unwrap();
    let (_root, _data, repo) = fixture_repo_in(dir, false).await;
    let (s, h) = fixture_web_state(&repo);
    // 真实 WSL 文件系统，只在自建临时项目里测试；不读取实例用户配置或登录态。
    std::fs::write(repo.root.join("wide.txt"), vec![b'A'; 5 * 1024 * 1024]).unwrap();
    let result = fixture_response_json(
        preview::read(State(s), h, Json(json!({"threadId":"t","path":"wide.txt"})))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(result["kind"], "textWindow");
    assert_eq!(result["end"], 256 * 1024);
    assert!(result["root"].as_str().unwrap().contains(distribution));
}
