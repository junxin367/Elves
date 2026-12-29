#[tokio::test]
#[ignore = "仅在明确授权 ngrok 真实网络验证后手工运行"]
async fn channel_ngrok_live_token_validation() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    assert_eq!(std::env::var("ELVES_NGROK_LIVE_TEST").as_deref(), Ok("1"));
    let config_path = std::env::var_os("ELVES_NGROK_CONFIG_PATH")
        .filter(|raw| !raw.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| crate::paths::default_app_state_dir().join("remote-access-ngrok.json"));
    let config: Value = serde_json::from_slice(&std::fs::read(&config_path).unwrap()).unwrap();
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        },
        true,
    )
    .await;
    let result = controller
        .tunnel
        .lock_live()
        .await
        .ngrok
        .save_and_test(
            config["agent"]["authtoken"].as_str().unwrap(),
            &server.origin,
        )
        .await;
    let verified = async {
        anyhow::ensure!(result?["status"] == "ok", "ngrok HTTP 验证失败");
        let login = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .map_err(|_| anyhow::anyhow!("隔离设备登录失败"))?;
        let headers = cookie_headers(&login_cookie(&login));
        let discovery = channels::discover(State(state.clone()), headers)
            .await
            .map_err(|_| anyhow::anyhow!("双通道发现失败"))?
            .0;
        let origin = controller.tunnel.channels().origins().remove(0);
        let mut request = format!("{}/api/events/ws", origin.replacen("https:", "wss:", 1))
            .into_client_request()?;
        request.headers_mut().insert("origin", origin.parse()?);
        request.headers_mut().insert(
            "sec-websocket-protocol",
            format!(
                "elves-channel-v1, codex-channel.{}",
                discovery["token"].as_str().unwrap()
            )
            .parse()?,
        );
        let (mut socket, _) = tokio::time::timeout(
            Duration::from_secs(20),
            tokio_tungstenite::connect_async(request),
        )
        .await??;
        let ready = tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await?
            .context("公网 WebSocket 已关闭")??;
        let ready: Value = serde_json::from_str(ready.to_text()?)?;
        anyhow::ensure!(
            ready["method"] == "remote/streamReady",
            "公网 WebSocket 未返回事件基线"
        );
        controller.publish_event(json!({"method":"test/dualChannel"}));
        let event = tokio::time::timeout(Duration::from_secs(20), socket.next())
            .await?
            .context("公网事件连接已关闭")??;
        let event: Value = serde_json::from_str(event.to_text()?)?;
        anyhow::ensure!(
            event["method"] == "test/dualChannel" && event["channelSequence"] == 1,
            "公网事件未按序送达"
        );
        socket.close(None).await?;
        Ok::<_, anyhow::Error>(())
    }
    .await;
    controller.tunnel.lock_live().await.ngrok.stop().await;
    server.shutdown().await;
    verified.unwrap();
}
