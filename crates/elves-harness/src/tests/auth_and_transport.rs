//! 登录锁定与设备鉴权、通道票据与 ngrok 切换、应用资源清单、SSE/WS 复用、gzip 帧、HTTP/2 与事件图片附加测试。

use super::helpers::*;
use crate::http_api::*;
use crate::*;

#[test]
fn channel_journal_replays_in_order_and_reports_expired_cursors() {
    let directory = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let epoch = controller.tunnel.channels.epoch.clone();
    for number in 0..1030 {
        controller.publish_event(json!({"method":"test/event","params":{"number":number}}));
    }
    let replay = channels::replay(
        &controller,
        &format!("/api/channel-events?epoch={epoch}&after=1025")
            .parse()
            .unwrap(),
    );
    assert_eq!(replay["reset"], false);
    let entries = replay["events"].as_array().unwrap();
    assert_eq!(entries.len(), 5);
    assert_eq!(entries[0]["channelSequence"], 1026);
    assert_eq!(entries[4]["channelSequence"], 1030);
    assert_eq!(entries[4]["channelEpoch"], epoch);
    for query in [
        format!("epoch={epoch}&after=0"),
        "epoch=retired&after=1025".into(),
        format!("epoch={epoch}&after=9999999999999999999"),
    ] {
        let replay = channels::replay(
            &controller,
            &format!("/api/channel-events?{query}").parse().unwrap(),
        );
        assert_eq!(replay["reset"], true);
        assert_eq!(replay["cursor"], 1030);
    }
}

#[tokio::test]
async fn channel_ticket_cors_websockets_and_revocation_share_one_device() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (_directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let cookie = login_cookie(&response);
    let controller = state.controller.clone();
    let primary = "https://channel-test.shares.zrok.io";
    let secondary = "https://channel-test.ngrok-free.app";
    controller.configure_secondary_channel(true);
    *controller.tunnel.public_origin.write().unwrap() = Some(primary.into());
    *controller.tunnel.channels.secondary.write().unwrap() = Some(secondary.into());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..Default::default()
        },
    );
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let discovery: Value = client
        .get(format!("http://{address}/api/channels"))
        .header("Host", "channel-test.shares.zrok.io")
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(discovery["ok"], true);
    assert_eq!(discovery["origins"], json!([primary, secondary]));
    assert_eq!(discovery["requestRoutingVersion"], 2);
    let token = discovery["token"].as_str().unwrap();
    let media_token = discovery["mediaToken"].as_str().unwrap();
    assert_ne!(token, media_token);
    let second = client
        .get(format!("http://{address}/api/session"))
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(second.status(), reqwest::StatusCode::OK);
    assert_eq!(second.headers()["access-control-allow-origin"], primary);
    assert_eq!(
        second.headers()["x-codex-channel-server"],
        controller.tunnel.channels.epoch
    );
    assert_eq!(
        second.json::<Value>().await.unwrap()["device"]["id"],
        discovery["deviceId"]
    );
    let preflight = client
        .request(
            reqwest::Method::OPTIONS,
            format!("http://{address}/api/read/history"),
        )
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "authorization,content-type,ngrok-skip-browser-warning",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), reqwest::StatusCode::NO_CONTENT);
    for path in [
        "/api/action/optimizePrompt",
        "/api/action/cancelPromptOptimize",
        "/api/action/answer",
        "/api/action/approve",
        "/api/action/stop",
        "/api/action/createSideThread",
        "/api/action/deleteThread",
        "/api/read/promptOptimization",
        "/api/read/models",
        "/api/workspace/context",
        "/api/workspace/changes",
        "/api/workspace/change",
        "/api/workspace/files",
        "/api/workspace/file",
        "/api/logout",
    ] {
        let preflight = client
            .request(reqwest::Method::OPTIONS, format!("http://{address}{path}"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", primary)
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization,content-type,idempotency-key",
            )
            .send()
            .await
            .unwrap();
        assert_eq!(
            preflight.status(),
            reqwest::StatusCode::NO_CONTENT,
            "{path}"
        );
    }
    for (path, origin) in [
        ("/api/connect", primary),
        ("/api/read/history", "https://attacker.example"),
    ] {
        let rejected = client
            .post(format!("http://{address}{path}"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", origin)
            .bearer_auth(token)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), reqwest::StatusCode::FORBIDDEN);
    }
    let invalid_optimization = client
        .post(format!("http://{address}/api/action/optimizePrompt"))
        .header("Host", "channel-test.ngrok-free.app")
        .header("Origin", primary)
        .bearer_auth(token)
        .header("Idempotency-Key", "routing-optimization")
        .json(&json!({"unexpected": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(
        invalid_optimization.status(),
        reqwest::StatusCode::BAD_REQUEST
    );
    let image_path = _directory.path().join("channel.png");
    image::RgbaImage::new(4, 4).save(&image_path).unwrap();
    let image_id = controller
        .workspace
        .images
        .write()
        .unwrap()
        .register(image_path);
    let image_url = format!("http://{address}/api/images/{image_id}?channel_token={media_token}");
    let image = client
        .get(&image_url)
        .header("Host", "channel-test.ngrok-free.app")
        .header("sec-fetch-site", "cross-site")
        .send()
        .await
        .unwrap();
    assert_eq!(image.status(), reqwest::StatusCode::OK);
    assert_eq!(image.headers()["content-type"], "image/png");
    for scheme in ["Bearer", "Media"] {
        let denied_media_api = client
            .get(format!("http://{address}/api/session"))
            .header("Host", "channel-test.ngrok-free.app")
            .header("Origin", primary)
            .header("Authorization", format!("{scheme} {media_token}"))
            .send()
            .await
            .unwrap();
        assert!(matches!(denied_media_api.status().as_u16(), 401 | 403));
    }
    let api_token_media_link = client
        .get(format!(
            "http://{address}/api/images/{image_id}?channel_token={token}"
        ))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(
        api_token_media_link.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    let token_on_api = client
        .get(format!(
            "http://{address}/api/session?channel_token={token}"
        ))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(token_on_api.status(), reqwest::StatusCode::UNAUTHORIZED);
    let duplicate_token = client
        .get(format!("{image_url}&channel_token={token}"))
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate_token.status(), reqwest::StatusCode::UNAUTHORIZED);
    let mut first_request = format!("ws://{address}/api/events/ws")
        .into_client_request()
        .unwrap();
    first_request
        .headers_mut()
        .insert("host", "channel-test.shares.zrok.io".parse().unwrap());
    first_request
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut first, _) = tokio_tungstenite::connect_async(first_request)
        .await
        .unwrap();
    let ready: Value =
        serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    let initial_cursor = ready["cursor"].as_u64().unwrap();
    let mut second_request = format!(
        "ws://{address}/api/events/ws?epoch={}&after={}",
        ready["channelEpoch"].as_str().unwrap(),
        ready["cursor"]
    )
    .into_client_request()
    .unwrap();
    second_request
        .headers_mut()
        .insert("host", "channel-test.ngrok-free.app".parse().unwrap());
    second_request
        .headers_mut()
        .insert("origin", primary.parse().unwrap());
    second_request.headers_mut().insert(
        "sec-websocket-protocol",
        format!("elves-channel-v1, codex-channel.{token}")
            .parse()
            .unwrap(),
    );
    let (mut second, _) = tokio_tungstenite::connect_async(second_request)
        .await
        .unwrap();
    second.next().await.unwrap().unwrap();
    for sequence in 1..=3 {
        controller.publish_event(json!({"method":"test/event","value":sequence}));
        let one: Value =
            serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        let two: Value =
            serde_json::from_str(second.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(one, two);
        assert_eq!(one["channelSequence"], initial_cursor + sequence);
    }
    controller.configure_secondary_channel(false);
    let changed: Value =
        serde_json::from_str(first.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(changed["method"], "remote/channelsChanged");
    assert_eq!(changed["params"]["secondaryEnabled"], false);
    let closed_discovery: Value = client
        .get(format!("http://{address}/api/channels"))
        .header("Host", "channel-test.shares.zrok.io")
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(closed_discovery["origins"], json!([primary]));
    assert_eq!(closed_discovery["secondaryEnabled"], false);
    assert!(
        closed_discovery["revision"].as_u64().unwrap() > discovery["revision"].as_u64().unwrap()
    );
    controller.auth.state.lock().await.devices.clear();
    let revoked = client
        .get(format!("http://{address}/api/session"))
        .header("Host", "channel-test.ngrok-free.app")
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    assert_eq!(revoked.status(), reqwest::StatusCode::UNAUTHORIZED);
    let revoked_image = client
        .get(&image_url)
        .header("Host", "channel-test.ngrok-free.app")
        .send()
        .await
        .unwrap();
    assert_eq!(revoked_image.status(), reqwest::StatusCode::UNAUTHORIZED);
    first.close(None).await.unwrap();
    second.close(None).await.unwrap();
    server.abort();
}

#[tokio::test]
#[ignore = "仅在明确授权 ngrok 真实网络验证后手工运行"]
async fn channel_ngrok_live_token_validation() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    assert_eq!(std::env::var("ELVES_NGROK_LIVE_TEST").as_deref(), Ok("1"));
    let config: Value = serde_json::from_slice(
        &std::fs::read(crate::paths::default_app_state_dir().join("remote-access-ngrok.json"))
            .unwrap(),
    )
    .unwrap();
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..Default::default()
        },
    );
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let result = controller
        .tunnel
        .live
        .lock()
        .await
        .ngrok
        .save_and_test(
            config["agent"]["authtoken"].as_str().unwrap(),
            &format!("http://{address}"),
        )
        .await;
    let verified = async {
        anyhow::ensure!(result?["status"] == "ok", "ngrok HTTP 验证失败");
        let login = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .map_err(|_| anyhow::anyhow!("隔离设备登录失败"))?;
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, login_cookie(&login).parse()?);
        let discovery = channels::discover(State(state.clone()), headers)
            .await
            .map_err(|_| anyhow::anyhow!("双通道发现失败"))?
            .0;
        let origin = controller.tunnel.channels.origins().remove(0);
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
    controller.tunnel.live.lock().await.ngrok.stop().await;
    server.abort();
    verified.unwrap();
}

fn login_failure_count(directory: &std::path::Path) -> u64 {
    let record: Value =
        serde_json::from_slice(&std::fs::read(directory.join("remote-access-key.json")).unwrap())
            .unwrap();
    record["login_failures"].as_u64().unwrap()
}

#[tokio::test]
async fn login_client_identity_reuses_cookie_and_never_revives_revoked_device() {
    async fn attempt(state: &WebState, client: Option<&str>, cookie: &str) -> (String, String) {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::USER_AGENT,
            HeaderValue::from_static("Windows identical-UA"),
        );
        if !cookie.is_empty() {
            headers.insert(header::COOKIE, HeaderValue::from_str(cookie).unwrap());
        }
        let response = connect(
            State(state.clone()),
            ConnectInfo("192.0.2.1:1000".parse().unwrap()),
            Extension(RequestTrustContext::default()),
            headers,
            Json(json!({"key":LOGIN_TEST_KEY,"clientId":client})),
        )
        .await
        .unwrap();
        let cookie = login_cookie(&response);
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
        let device = state.controller.authorize(&headers).await.unwrap();
        (device.id, cookie)
    }
    let (_directory, state) = login_lock_test_state();
    let client = uuid::Uuid::new_v4().to_string();
    let (id, legacy_cookie) = attempt(&state, None, "").await;
    let (migrated, cookie) = attempt(&state, Some(&client), &legacy_cookie).await;
    assert_eq!(migrated, id);
    assert_eq!(cookie, legacy_cookie, "有效 Cookie 迁移不使其他标签页失效");
    let (reused, cookie) = attempt(&state, Some(&client), "").await;
    assert_eq!(reused, id);
    assert_eq!(state.controller.auth.state.lock().await.devices.len(), 1);
    let (other, _) = attempt(&state, Some(&uuid::Uuid::new_v4().to_string()), "").await;
    assert_ne!(other, id, "相同 UA 和 IP 的不同客户端不能合并");
    state
        .controller
        .admin("revoke", json!({"deviceId":id}))
        .await
        .unwrap();
    let (renewed, _) = attempt(&state, Some(&client), "").await;
    assert_ne!(renewed, id);
    let mut old = HeaderMap::new();
    old.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
    assert!(state.controller.authorize(&old).await.is_none());
    {
        let mut auth = state.controller.auth.state.lock().await;
        let template = auth.devices[0].clone();
        while auth.devices.len() < MAX_DEVICES {
            let mut filler = template.clone();
            filler.id = uuid::Uuid::new_v4().to_string();
            filler.token_hash = hash(&filler.id);
            filler.client_id_hash.clear();
            auth.devices.push(filler);
        }
    }
    assert_eq!(
        attempt(&state, Some(&client), "").await.0,
        renewed,
        "满额时仍允许同端复用"
    );
    assert_eq!(
        state.controller.auth.state.lock().await.devices.len(),
        MAX_DEVICES
    );
    let headers = HeaderMap::new();
    let failure = connect(
        State(state.clone()),
        ConnectInfo("192.0.2.1:1000".parse().unwrap()),
        Extension(RequestTrustContext::default()),
        headers,
        Json(json!({"key":LOGIN_TEST_KEY,"clientId":uuid::Uuid::new_v4().to_string()})),
    )
    .await
    .unwrap_err();
    assert_eq!(failure.status_code(), 409);
    assert_eq!(device_name(&HeaderMap::new(), true), "Android App");
}

#[tokio::test]
async fn login_lock_is_global_at_four_failures_and_skips_non_key_errors() {
    let (directory, state) = login_lock_test_state();
    assert_eq!(
        login_lock_attempt(&state, "short", "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        400
    );
    state
        .controller
        .tunnel
        .running
        .store(false, Ordering::SeqCst);
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        503
    );
    state
        .controller
        .tunnel
        .running
        .store(true, Ordering::SeqCst);
    let busy = state
        .controller
        .auth
        .key_checks
        .clone()
        .acquire_many_owned(4)
        .await
        .unwrap();
    assert_eq!(
        login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        429
    );
    drop(busy);
    assert_eq!(login_failure_count(directory.path()), 0);
    for (index, peer) in [
        "192.0.2.1:1000",
        "192.0.2.2:2000",
        "[2001:db8::1]:3000",
        "198.51.100.1:4000",
    ]
    .into_iter()
    .enumerate()
    {
        let error = login_lock_attempt(&state, "wrong-login-key", peer)
            .await
            .unwrap_err();
        assert_eq!(error.status_code(), if index == 3 { 423 } else { 401 });
        assert!(
            error
                .into_response()
                .headers()
                .get(header::SET_COOKIE)
                .is_none()
        );
        assert_eq!(login_failure_count(directory.path()), index as u64 + 1);
        assert_eq!(
            login_status(State(state.clone())).await.unwrap().0["loginLocked"],
            index == 3
        );
    }
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "203.0.113.5:5000")
            .await
            .unwrap_err()
            .status_code(),
        423
    );
    assert_eq!(login_failure_count(directory.path()), 4);
    assert!(state.controller.auth.state.lock().await.devices.is_empty());
}

#[tokio::test]
async fn login_lock_success_resets_counter_and_preserves_existing_device() {
    let (directory, state) = login_lock_test_state();
    let mut authorization_events = state.controller.tunnel.events.subscribe();
    for _ in 0..3 {
        assert_eq!(
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
                .await
                .unwrap_err()
                .status_code(),
            401
        );
    }
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let cookie = login_cookie(&response);
    assert_eq!(login_failure_count(directory.path()), 0);
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_str(&cookie).unwrap());
    for index in 0..4 {
        let error = login_lock_attempt(&state, "wrong-login-key", "192.0.2.2:2000")
            .await
            .unwrap_err();
        assert_eq!(error.status_code(), if index == 3 { 423 } else { 401 });
        assert!(state.controller.authorize(&headers).await.is_some());
    }
    assert!(authorization_events.try_recv().is_err());
    let status = state.controller.admin_status(&state.settings).await;
    assert_eq!(status["loginLocked"], true);
    assert_eq!(status["devices"].as_array().unwrap().len(), 1);

    configure_access_key(directory.path(), "rotated-login-key").unwrap();
    assert!(state.controller.authorize(&headers).await.is_none());
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        401
    );
    assert!(
        login_lock_attempt(&state, "rotated-login-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_survives_restart_settings_reads_and_saving_same_key() {
    let (directory, state) = login_lock_test_state();
    for _ in 0..3 {
        let _ = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await;
    }
    let restarted = reopened_login_lock_state(directory.path());
    assert_eq!(login_failure_count(directory.path()), 3);
    assert_eq!(
        login_lock_attempt(&restarted, "wrong-login-key", "192.0.2.2:2000")
            .await
            .unwrap_err()
            .status_code(),
        423
    );
    let key_id = restarted
        .controller
        .auth
        .state
        .lock()
        .await
        .access_key
        .as_ref()
        .unwrap()
        .id
        .clone();
    let settings_store = SettingsStore::new(directory.path().join("settings.json"));
    let mut settings = settings_store.load().unwrap();
    settings.remote_access.read_only = true;
    settings_store.save(&settings).unwrap();
    restarted.controller.reconcile(settings.remote_access).await;
    restarted
        .controller
        .publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: true,
            ..RemoteAccessSettings::default()
        });
    restarted
        .controller
        .tunnel
        .running
        .store(true, Ordering::SeqCst);
    let _unsaved_candidate = random_token();
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    for _ in 0..2 {
        let status = access_credentials_status(directory.path()).unwrap();
        assert_eq!(status["loginLocked"], true);
        assert_eq!(
            login_status(State(restarted.clone())).await.unwrap().0["loginLocked"],
            true
        );
    }
    let restarted_again = reopened_login_lock_state(directory.path());
    assert_eq!(
        restarted_again
            .controller
            .auth
            .state
            .lock()
            .await
            .access_key
            .as_ref()
            .unwrap()
            .id,
        key_id
    );
    assert_eq!(login_failure_count(directory.path()), 4);
    assert_eq!(
        login_lock_attempt(&restarted_again, LOGIN_TEST_KEY, "203.0.113.1:3000")
            .await
            .unwrap_err()
            .status_code(),
        423
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert_eq!(
        login_status(State(restarted_again.clone()))
            .await
            .unwrap()
            .0["loginLocked"],
        false
    );
    assert_ne!(
        restarted_again
            .controller
            .auth
            .state
            .lock()
            .await
            .access_key
            .as_ref()
            .unwrap()
            .id,
        key_id
    );
    assert!(
        login_lock_attempt(&restarted_again, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_write_failure_is_durable_and_does_not_revoke_devices() {
    let (directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    for _ in 0..3 {
        let _ = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await;
    }
    let blocked_temp = crate::settings::block_atomic_writes_for_tests(
        &directory.path().join("remote-access-key.json"),
    );
    let error = login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
        .await
        .unwrap_err();
    assert_eq!(error.status_code(), 503);
    assert!(
        error
            .into_response()
            .headers()
            .get(header::SET_COOKIE)
            .is_none()
    );
    assert_eq!(login_failure_count(directory.path()), 3);
    assert!(state.controller.authorize(&headers).await.is_some());
    let restarted = reopened_login_lock_state(directory.path());
    assert_eq!(
        login_lock_attempt(&restarted, LOGIN_TEST_KEY, "192.0.2.2:2000")
            .await
            .unwrap_err()
            .status_code(),
        423
    );
    assert!(restarted.controller.authorize(&headers).await.is_some());
    assert!(configure_access_key(directory.path(), "new-isolated-key").is_err());
    assert_eq!(
        access_credentials_status(directory.path()).unwrap()["loginLocked"],
        true
    );
    drop(blocked_temp);
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    assert_eq!(
        access_credentials_status(directory.path()).unwrap()["loginLocked"],
        true
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert_eq!(
        login_status(State(restarted.clone())).await.unwrap().0["loginLocked"],
        false
    );
}

#[tokio::test]
async fn login_lock_corrupt_counter_refuses_new_authorization_until_key_rotation() {
    let (directory, state) = login_lock_test_state();
    let response = login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_str(&login_cookie(&response)).unwrap(),
    );
    let path = directory.path().join("remote-access-key.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    stored["login_failures"] = json!(5);
    crate::settings::atomic_write(&path, &serde_json::to_vec(&stored).unwrap()).unwrap();
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        423
    );
    assert_eq!(
        login_status(State(state.clone())).await.unwrap().0["loginLocked"],
        true
    );
    let restarted = reopened_login_lock_state(directory.path());
    assert!(restarted.controller.authorize(&headers).await.is_some());
    configure_access_key(directory.path(), LOGIN_TEST_KEY).unwrap();
    assert_eq!(
        login_status(State(restarted)).await.unwrap().0["loginLocked"],
        true
    );
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    assert!(
        login_lock_attempt(&state, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_concurrent_failures_block_late_success_and_stale_rotation_results() {
    let (directory, state) = login_lock_test_state();
    let snapshot = state
        .controller
        .auth
        .state
        .lock()
        .await
        .access_key
        .clone()
        .unwrap();
    let verified = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let late_success = {
        let state = state.clone();
        let key = snapshot.clone();
        let verified = verified.clone();
        let release = release.clone();
        tokio::spawn(async move {
            let checked_key = key.clone();
            let valid = tokio::task::spawn_blocking(move || checked_key.verify(LOGIN_TEST_KEY))
                .await
                .unwrap();
            verified.notify_one();
            release.notified().await;
            complete_login(
                state,
                key,
                valid,
                HeaderMap::new(),
                RequestTrustContext::default(),
                LoginClient::default(),
            )
            .await
        })
    };
    verified.notified().await;
    let mut failures = tokio::task::JoinSet::new();
    for _ in 0..4 {
        let state = state.clone();
        failures.spawn(async move {
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
                .await
                .unwrap_err()
                .status_code()
        });
    }
    let mut codes = Vec::new();
    while let Some(result) = failures.join_next().await {
        codes.push(result.unwrap());
    }
    codes.sort_unstable();
    assert_eq!(codes, vec![401, 401, 401, 423]);
    release.notify_one();
    assert_eq!(late_success.await.unwrap().unwrap_err().status_code(), 423);
    assert!(state.controller.auth.state.lock().await.devices.is_empty());
    configure_access_key(directory.path(), "new-isolated-key").unwrap();
    for valid in [false, true] {
        assert_eq!(
            complete_login(
                state.clone(),
                snapshot.clone(),
                valid,
                HeaderMap::new(),
                RequestTrustContext::default(),
                LoginClient::default()
            )
            .await
            .unwrap_err()
            .status_code(),
            401
        );
        assert_eq!(login_failure_count(directory.path()), 0);
    }
    assert!(
        login_lock_attempt(&state, "new-isolated-key", "192.0.2.1:1000")
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn login_lock_cancelled_request_still_records_completed_key_verification() {
    let (directory, state) = login_lock_test_state();
    let request = {
        let state = state.clone();
        tokio::spawn(async move {
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000").await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while state.controller.auth.key_checks.available_permits() == 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    request.abort();
    let _ = request.await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while login_failure_count(directory.path()) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(login_failure_count(directory.path()), 1);
}

#[tokio::test]
async fn login_lock_public_routes_report_lock_without_secrets_or_new_cookie() {
    let (_directory, mut state) = login_lock_test_state();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    state.settings.port = listener.local_addr().unwrap().port();
    let base_url = format!("http://127.0.0.1:{}", state.settings.port);
    let router = web_router(state.controller.clone(), state.settings);
    let server = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("{base_url}/api/login-status"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response.headers()[reqwest::header::CACHE_CONTROL],
        "no-store"
    );
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"ok":true,"loginLocked":false})
    );
    let authorized_response = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":LOGIN_TEST_KEY}))
        .send()
        .await
        .unwrap();
    assert_eq!(authorized_response.status(), reqwest::StatusCode::OK);
    let existing_cookie = authorized_response.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    for index in 0..5 {
        let response = client
            .post(format!("{base_url}/api/connect"))
            .header(reqwest::header::ORIGIN, &base_url)
            .json(&json!({"key":if index == 4 { LOGIN_TEST_KEY } else { "wrong-login-key" }}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status().as_u16(),
            if index >= 3 { 423 } else { 401 }
        );
        assert!(
            response
                .headers()
                .get(reqwest::header::SET_COOKIE)
                .is_none()
        );
    }
    let status: Value = client
        .get(format!("{base_url}/api/login-status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({"ok":true,"loginLocked":true}));
    assert_eq!(
        client
            .get(format!("{base_url}/api/session"))
            .header(reqwest::header::COOKIE, existing_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::OK
    );
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn ngrok_switch_preserves_web_listener_and_authorization() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..Default::default()
    };
    controller.reconcile(settings.clone()).await;
    let generation = controller.tunnel.primary.generation.load(Ordering::SeqCst);
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .post(format!("{base}/api/connect"))
        .header(reqwest::header::ORIGIN, &base)
        .json(&json!({"key": LOGIN_TEST_KEY}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    let cookie = response.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let mut channel_events = controller.tunnel.events.subscribe();
    let mut revision = 0;
    for enabled in [true, false] {
        settings.ngrok_enabled = enabled;
        controller.reconcile(settings.clone()).await;
        let event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = channel_events.recv().await.unwrap();
                // 同一事件总线还包含会话通知；验证通道事件，不能假定它恰好排在第一条。
                if event["method"] == "remote/channelsChanged" {
                    break event;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(event["method"], "remote/channelsChanged");
        assert_eq!(event["params"]["secondaryEnabled"], enabled);
        assert_eq!(event["channelEpoch"], controller.tunnel.channels.epoch);
        assert!(event["params"]["revision"].as_u64().unwrap() > revision);
        revision = event["params"]["revision"].as_u64().unwrap();
        assert_eq!(
            controller.tunnel.primary.generation.load(Ordering::SeqCst),
            generation
        );
        assert_eq!(
            controller.tunnel.live.lock().await.settings.as_ref(),
            Some(&settings)
        );
        let response = client
            .get(format!("{base}/api/session"))
            .header(reqwest::header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
    }
    controller.reconcile(RemoteAccessSettings::default()).await;
    drop(directory);
}

#[tokio::test]
async fn missing_credentials_allow_listener_but_reject_session_access() {
    let state_dir = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    };
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };

    controller.reconcile(settings.clone()).await;
    let status = controller.admin_status(&settings).await;
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();
    let root_status = client
        .get(format!("{base_url}/"))
        .send()
        .await
        .unwrap()
        .status();
    let connect_response = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":"a".repeat(32)}))
        .send()
        .await
        .unwrap();
    let connect_status = connect_response.status();
    let connect_body: Value = connect_response.json().await.unwrap();
    let session_status = client
        .get(format!("{base_url}/api/session"))
        .send()
        .await
        .unwrap()
        .status();
    controller.reconcile(RemoteAccessSettings::default()).await;

    assert_eq!(status["running"], true);
    assert_eq!(status["accessKeyConfigured"], false);
    assert!(status["error"].is_null());
    assert_eq!(root_status, reqwest::StatusCode::OK);
    assert_eq!(connect_status, reqwest::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(connect_body["message"], "本机尚未设置访问密钥");
    assert_eq!(session_status, reqwest::StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn short_keys_saved_after_startup_take_effect_without_restart() {
    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    let state_dir = tempfile::Builder::new()
        .prefix("remote-key-test-")
        .tempdir_in(temp_root)
        .unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };
    controller.reconcile(settings).await;
    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let first_key = "firstkey";
    let second_key = "next-key9";

    assert!(configure_access_key(state_dir.path(), "short!!").is_err());
    assert!(!state_dir.path().join("remote-access-key.json").exists());
    let short_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":"short!!"}))
        .send()
        .await
        .unwrap();
    assert_eq!(short_login.status(), reqwest::StatusCode::BAD_REQUEST);

    configure_access_key(state_dir.path(), first_key).unwrap();
    let credentials = access_credentials_status(state_dir.path()).unwrap();
    assert_eq!(credentials["accessKeyConfigured"], true);
    assert_eq!(credentials["key"], first_key);
    assert!(credentials.get("hash").is_none());
    let stored_key: Value = serde_json::from_slice(
        &std::fs::read(state_dir.path().join("remote-access-key.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(stored_key["value"], first_key);
    assert!(
        stored_key["hash"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    let first_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":first_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(first_login.status(), reqwest::StatusCode::OK);
    let first_cookie = first_login.headers()[reqwest::header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let first_session = client
        .get(format!("{base_url}/api/session"))
        .header(reqwest::header::COOKIE, &first_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(first_session.status(), reqwest::StatusCode::OK);

    configure_access_key(state_dir.path(), second_key).unwrap();
    let old_session = client
        .get(format!("{base_url}/api/session"))
        .header(reqwest::header::COOKIE, &first_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(old_session.status(), reqwest::StatusCode::UNAUTHORIZED);
    let old_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":first_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(old_login.status(), reqwest::StatusCode::UNAUTHORIZED);
    let new_login = client
        .post(format!("{base_url}/api/connect"))
        .header(reqwest::header::ORIGIN, &base_url)
        .json(&json!({"key":second_key}))
        .send()
        .await
        .unwrap();
    assert_eq!(new_login.status(), reqwest::StatusCode::OK);
    controller.reconcile(RemoteAccessSettings::default()).await;
}

#[test]
fn app_resource_version_is_stable_and_changes_with_resource_content() {
    let first_assets = HashMap::from([
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"first"),
        ),
    ]);
    let reordered_assets = HashMap::from([
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"first"),
        ),
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
    ]);
    let changed_assets = HashMap::from([
        (
            "/a.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"changed"),
        ),
        (
            "/b.js",
            StaticWebAsset::new("application/javascript; charset=utf-8", b"second"),
        ),
    ]);

    let first = build_app_resources_manifest(&first_assets, false);
    let reordered = build_app_resources_manifest(&reordered_assets, false);
    let changed = build_app_resources_manifest(&changed_assets, false);

    assert_eq!(first.version, reordered.version);
    assert_ne!(first.version, changed.version);
    assert_eq!(first.files[0].path, "/a.js");
    assert_eq!(first.files[1].path, "/b.js");
    assert_eq!(first.schema_version, 1);
    assert_eq!(first.min_shell_version, 1);
    assert_eq!(first.version.len(), 64);
    assert!(
        first
            .version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );
}

#[tokio::test]
async fn app_resource_manifest_matches_public_routes_and_preserves_api_boundary() {
    let state_dir = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        state_dir.path().to_path_buf(),
    )
    .unwrap();
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };
    controller.reconcile(settings).await;

    let base_url = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let manifest_response = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(manifest_response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        manifest_response
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-cache")
    );
    let manifest_etag = manifest_response
        .headers()
        .get(reqwest::header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let manifest: Value = manifest_response.json().await.unwrap();
    let manifest_version = manifest["version"].as_str().unwrap();
    assert_eq!(manifest["schemaVersion"], 1);
    assert_eq!(manifest["minShellVersion"], 1);
    assert_eq!(manifest_version.len(), 64);
    assert!(
        manifest_version
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    );

    let files = manifest["files"].as_array().unwrap();
    let paths: Vec<_> = files
        .iter()
        .map(|file| file["path"].as_str().unwrap())
        .collect();
    let mut sorted_paths = paths.clone();
    sorted_paths.sort_unstable();
    assert_eq!(paths, sorted_paths);
    assert!(!paths.contains(&"/app-resources.json"));
    assert!(!paths.contains(&"/cache-recovery.html"));
    assert!(!paths.contains(&"/cache-recovery.js"));
    assert!(!paths.contains(&"/side-thread"));
    assert!(!paths.contains(&PREVIEW_WINDOW_PATH));
    assert!(paths.iter().all(|path| !path.starts_with("/api/")));
    assert!(paths.contains(&"/session-files.js"));
    let desktop_manifest = build_app_resources_manifest(web_assets(), true);
    assert!(
        !web_assets()
            .keys()
            .any(|path| path.starts_with("/management"))
    );
    assert!(
        desktop_manifest
            .files
            .iter()
            .all(|file| !file.path.starts_with("/management"))
    );
    assert!(
        desktop_manifest
            .files
            .iter()
            .any(|file| file.path == PREVIEW_WINDOW_PATH)
    );
    let legacy_preview = client
        .get(format!("{base_url}{PREVIEW_WINDOW_PATH}"))
        .header(reqwest::header::IF_NONE_MATCH, "*")
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_preview.status(), StatusCode::FORBIDDEN);
    assert_eq!(legacy_preview.headers()[header::CACHE_CONTROL], "no-store");

    let response = client
        .get(format!("{base_url}/"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(response.headers()["x-frame-options"], "DENY");
    assert!(
        response.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("frame-ancestors 'none'")
    );
    let removed_side_thread = client
        .get(format!("{base_url}/side-thread"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap();
    assert_eq!(removed_side_thread.status(), reqwest::StatusCode::NOT_FOUND);
    assert_eq!(removed_side_thread.headers()["x-frame-options"], "DENY");

    for (path, content_type) in [
        ("/cache-recovery.html", "text/html; charset=utf-8"),
        (
            "/cache-recovery.js",
            "application/javascript; charset=utf-8",
        ),
    ] {
        let response = client
            .get(format!("{base_url}{path}"))
            .header(reqwest::header::IF_NONE_MATCH, "*")
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.headers()[reqwest::header::CONTENT_TYPE],
            content_type
        );
        assert_eq!(
            response.headers()[reqwest::header::CACHE_CONTROL],
            "no-store"
        );
        assert!(!response.headers().contains_key(reqwest::header::ETAG));
        assert!(!response.bytes().await.unwrap().is_empty());
    }

    for file in files {
        let path = file["path"].as_str().unwrap();
        let response = client
            .get(format!("{base_url}{path}"))
            .header(reqwest::header::ACCEPT_ENCODING, "identity")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK, "{path}");
        assert_eq!(
            response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            file["contentType"].as_str(),
            "{path}"
        );
        let bytes = response.bytes().await.unwrap();
        assert_eq!(bytes.len() as u64, file["size"].as_u64().unwrap(), "{path}");
        assert_eq!(
            format!("{:x}", Sha256::digest(&bytes)),
            file["sha256"].as_str().unwrap(),
            "{path}"
        );
    }

    let repeated_manifest: Value = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(repeated_manifest["version"], manifest["version"]);
    let revalidated_manifest = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .header(reqwest::header::IF_NONE_MATCH, manifest_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(
        revalidated_manifest.status(),
        reqwest::StatusCode::NOT_MODIFIED
    );

    let compressed_asset = client
        .get(format!("{base_url}/app.js"))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(compressed_asset.status(), reqwest::StatusCode::OK);
    assert_eq!(
        compressed_asset
            .headers()
            .get(reqwest::header::CONTENT_ENCODING)
            .and_then(|value| value.to_str().ok()),
        Some("gzip")
    );
    let compressed_etag = compressed_asset
        .headers()
        .get(reqwest::header::ETAG)
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    let cached_compressed_asset = client
        .get(format!("{base_url}/app.js"))
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .header(reqwest::header::IF_NONE_MATCH, compressed_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(
        cached_compressed_asset.status(),
        reqwest::StatusCode::NOT_MODIFIED
    );

    let unauthenticated_api = client
        .get(format!("{base_url}/api/session"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        unauthenticated_api.status(),
        reqwest::StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        unauthenticated_api
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );

    let bad_host = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::HOST, "untrusted.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_host.status(), reqwest::StatusCode::FORBIDDEN);
    for path in ["/api/workspace/files", "/api/workspace/file"] {
        let response = client
            .post(format!("{base_url}{path}"))
            .header(reqwest::header::ORIGIN, &base_url)
            .json(&json!({"threadId":"thread-1","path":"README.md"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::UNAUTHORIZED);
    }
    let bad_origin = client
        .get(format!("{base_url}/app-resources.json"))
        .header(reqwest::header::ORIGIN, "https://untrusted.example")
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

    controller.reconcile(RemoteAccessSettings::default()).await;
}

#[tokio::test]
async fn sse_events_disables_proxy_buffering_and_codex_notify_drains_without_polling_delay() {
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.tunnel.running.store(true, Ordering::SeqCst);
    controller
        .engines
        .harness_connected
        .store(true, Ordering::SeqCst);
    controller.auth.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "sse-device".into(),
            name: "sse-device".into(),
            token_hash: hash("sse-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }

    // 1) 验证 CodexHarness 投影推入即刻触发 event_notify 且 drain_events 零 RPC 直接排空
    let init = controller.engines.harness.drain_events(0, "").await;
    let epoch = init["epoch"].as_str().unwrap().to_owned();
    let cursor = init["cursor"].as_u64().unwrap();
    let notify = controller.engines.harness.event_notify();
    let waiter = notify.notified();
    tokio::pin!(waiter);
    waiter.as_mut().enable();
    controller
        .engines
        .harness
        .push_test_event(json!({"method":"item/agentMessage/delta","params":{"delta":"fast"}}))
        .await;
    tokio::time::timeout(Duration::from_millis(50), waiter)
        .await
        .expect("Codex 投影推入事件应微秒级唤醒直推循环");
    let batch = controller
        .engines
        .harness
        .drain_events(cursor, &epoch)
        .await;
    assert_eq!(batch["events"].as_array().unwrap().len(), 1);
    assert_eq!(batch["events"][0]["params"]["delta"], "fast");

    // 2) 验证 /api/events SSE 响应头携带 x-accel-buffering: no
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(format!("http://{address}/api/events"))
        .header("Cookie", format!("{COOKIE_NAME}=sse-cookie-token"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);
    assert_eq!(
        response
            .headers()
            .get("x-accel-buffering")
            .and_then(|value| value.to_str().ok()),
        Some("no")
    );
    server.abort();
}

#[tokio::test]
async fn ws_read_mux_and_server_timing_work_end_to_end() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.tunnel.running.store(true, Ordering::SeqCst);
    controller
        .engines
        .harness_connected
        .store(true, Ordering::SeqCst);
    controller.auth.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "ws-rpc-device".into(),
            name: "ws-rpc-device".into(),
            token_hash: hash("ws-rpc-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let cookie = format!("{COOKIE_NAME}=ws-rpc-cookie-token");

    // 1) HTTP 只读接口返回标准 Server-Timing 头（如 /api/read/scheduledMessages）。
    let origin = format!("http://{address}");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let http_res = client
        .post(format!("{origin}/api/read/scheduledMessages"))
        .header("Origin", &origin)
        .header("Cookie", &cookie)
        .json(&json!({"threadId": "thread-timing-check"}))
        .send()
        .await
        .unwrap();
    assert_eq!(http_res.status(), reqwest::StatusCode::OK);
    let timing = http_res
        .headers()
        .get("server-timing")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        timing.contains("exec;dur=") && timing.contains("post;dur="),
        "HTTP /api/read/* 须携带 Server-Timing 分段耗时头：{timing}"
    );

    // 2) /api/events/ws 复用通道处理只读 rpc 帧、未知动作返回 404、非桌面端 scheduledTasks 保持 403 边界。
    let mut ws_req = format!("ws://{address}/api/events/ws")
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    ws_req
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let ready: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ready["method"], "remote/streamReady");
    assert_eq!(ready["pingSupported"], true);

    // 轻量应用层 ping/pong 探测：立刻回带同 id 的 remote/pong；500ms 内连续重复 ping 被静默节流且不中断后续 RPC。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "ping", "id": "probe-1" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let pong_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(pong_reply["method"], "remote/pong");
    assert_eq!(pong_reply["id"], "probe-1");
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "ping", "id": "probe-throttled" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();

    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({
            "type": "rpc",
            "id": "r-ok-1",
            "action": "scheduledMessages",
            "payload": { "threadId": "thread-timing-check" }
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let ok_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(ok_reply["method"], "remote/rpcResult");
    assert_eq!(ok_reply["id"], "r-ok-1");
    assert_eq!(ok_reply["status"], 200);
    assert!(
        ok_reply["serverTiming"]
            .as_str()
            .unwrap_or("")
            .contains("exec;dur=")
    );

    // 桌面专属动作在远程 WS 上仍必须保持 403 边界。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpc", "id": "r-forbid-1", "action": "scheduledTasks", "payload": {} })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let forbid_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(forbid_reply["method"], "remote/rpcResult");
    assert_eq!(forbid_reply["id"], "r-forbid-1");
    assert_eq!(forbid_reply["status"], 403);

    // 不支持的动作返回 404，且 rpcCancel 不得中断连接。
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpcCancel", "id": "r-nonexistent" })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        json!({ "type": "rpc", "id": "r-404", "action": "doesNotExist", "payload": {} })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let not_found_reply: Value =
        serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
    assert_eq!(not_found_reply["id"], "r-404");
    assert_eq!(not_found_reply["status"], 404);

    server.abort();
}

#[test]
fn request_host_supports_http2_authority_and_rejects_mismatched_host_header() {
    let mut h1_headers = HeaderMap::new();
    h1_headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    let rel_uri: Uri = "/api/session".parse().unwrap();
    assert_eq!(request_host(&h1_headers, &rel_uri), "127.0.0.1:45223");

    // 纯 HTTP/2 请求无 Host 头，仅有 URI :authority
    let h2_headers = HeaderMap::new();
    let h2_uri: Uri = "https://remote.example.com:8443/api/session"
        .parse()
        .unwrap();
    assert_eq!(
        request_host(&h2_headers, &h2_uri),
        "remote.example.com:8443"
    );

    // 同时存在且大小写无关一致时放行
    let mut both_ok = HeaderMap::new();
    both_ok.insert(
        header::HOST,
        HeaderValue::from_static("REMOTE.EXAMPLE.COM:8443"),
    );
    assert_eq!(request_host(&both_ok, &h2_uri), "REMOTE.EXAMPLE.COM:8443");

    // Host 与 URI :authority 冲突时必须返回空串以触发 403 防走私
    let mut mismatch = HeaderMap::new();
    mismatch.insert(header::HOST, HeaderValue::from_static("evil.example.com"));
    assert_eq!(request_host(&mismatch, &h2_uri), "");

    // 重复 Host 头（无论第二个是否相同）均须按 RFC 9112 §3.2 / RFC 9113 §8.3.1 拒绝，防 Host 走私
    let mut dup_conflict = HeaderMap::new();
    dup_conflict.append(
        header::HOST,
        HeaderValue::from_static("remote.example.com:8443"),
    );
    dup_conflict.append(header::HOST, HeaderValue::from_static("evil.example.com"));
    assert_eq!(request_host(&dup_conflict, &h2_uri), "");

    let mut dup_same = HeaderMap::new();
    dup_same.append(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    dup_same.append(header::HOST, HeaderValue::from_static("127.0.0.1:45223"));
    assert_eq!(request_host(&dup_same, &rel_uri), "");
    let dup_same_ok_headers = {
        let mut h = HeaderMap::new();
        h.append(
            header::COOKIE,
            HeaderValue::from_static("zrok_interstitial=1"),
        );
        h.append(
            header::COOKIE,
            HeaderValue::from_str(&format!("{COOKIE_NAME}=tok-h2-split")).unwrap(),
        );
        h
    };
    assert_eq!(
        cookie_value(&dup_same_ok_headers, COOKIE_NAME),
        Some("tok-h2-split"),
        "HTTP/2 拆分多条 cookie 头时必须能提取排在后面的会话 Cookie"
    );
}

#[test]
fn ws_binary_gzip_framing_thresholds_header_and_wire_cap() {
    use std::io::Read;

    // 1) < 4 KiB 保持明文 Text
    let small =
        json!({"method": "remote/rpcResult", "id": "s1", "status": 200, "body": {"ok": true}});
    let small_frame = encode_ws_rpc_frame(&small, "s1", true).unwrap();
    assert!(matches!(small_frame, WsOutboundFrame::Text(_)));

    // 2) >= 4 KiB 可压缩 JSON 且 allow_binary_gzip=true 生成 6 字节头二进制 gzip 帧
    let repeat = "elves-harness-json-payload-".repeat(400);
    let medium = json!({
        "method": "remote/rpcResult",
        "id": "m1",
        "status": 200,
        "body": { "ok": true, "text": repeat }
    });
    let plain_medium = serde_json::to_string(&medium).unwrap();
    assert!(plain_medium.len() >= WS_GZIP_THRESHOLD_BYTES);
    let binary_frame = encode_ws_rpc_frame(&medium, "m1", true).unwrap();
    match binary_frame {
        WsOutboundFrame::Binary(bytes) => {
            assert!(bytes.len() > WS_BINARY_GZIP_HEADER_LEN);
            assert!(bytes.len() < plain_medium.len());
            assert_eq!(bytes[0], WS_BINARY_GZIP_MAGIC);
            assert_eq!(bytes[1], WS_BINARY_GZIP_KIND_JSON);
            let declared_len =
                u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) as usize;
            assert_eq!(declared_len, plain_medium.len());
            let mut decoded = String::new();
            flate2::read::GzDecoder::new(&bytes[WS_BINARY_GZIP_HEADER_LEN..])
                .read_to_string(&mut decoded)
                .unwrap();
            assert_eq!(decoded, plain_medium);
        }
        WsOutboundFrame::Text(_) => panic!("4 KiB 以上可压缩 JSON 应编码为二进制 gzip 帧"),
    }

    // 3) 禁用二进制 gzip（或客户端未协商 bin=1）时超过 256 KiB 回 413 引导改走 HTTP
    let over_plain = "a".repeat(MAX_WS_RPC_RESPONSE_BYTES + 1024);
    let large_reply = json!({
        "method": "remote/rpcResult",
        "id": "l1",
        "status": 200,
        "body": { "ok": true, "text": over_plain }
    });
    let disabled_frame = encode_ws_rpc_frame(&large_reply, "l1", false).unwrap();
    match disabled_frame {
        WsOutboundFrame::Text(text) => {
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["status"], 413);
            assert_eq!(parsed["body"]["wsPayloadTooLarge"], true);
        }
        WsOutboundFrame::Binary(_) => panic!("未开启 gzip 时不得发送二进制帧"),
    }
    // 开启 gzip 后高重复 257 KiB JSON 可压缩至数 KiB 成功通过二进制帧发送
    assert!(matches!(
        encode_ws_rpc_frame(&large_reply, "l1", true).unwrap(),
        WsOutboundFrame::Binary(_)
    ));

    // 4) 超过 8 MiB 明文硬上限无论是否压缩一律回 413
    let huge = "x".repeat(MAX_WS_UNCOMPRESSED_BYTES + 128);
    let huge_reply = json!({
        "method": "remote/rpcResult",
        "id": "h1",
        "status": 200,
        "body": { "ok": true, "text": huge }
    });
    match encode_ws_rpc_frame(&huge_reply, "h1", true).unwrap() {
        WsOutboundFrame::Text(text) => {
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["status"], 413);
            assert_eq!(parsed["body"]["wsPayloadTooLarge"], true);
        }
        WsOutboundFrame::Binary(_) => panic!("超过 8 MiB 硬上限不得通过 WS 发送"),
    }
}

#[tokio::test]
async fn http2_prior_knowledge_and_expanded_ws_rpc_enforce_boundaries() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (_directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.tunnel.running.store(true, Ordering::SeqCst);
    controller
        .engines
        .harness_connected
        .store(true, Ordering::SeqCst);
    controller.auth.access_policy.write().unwrap().enabled = true;
    {
        let mut auth = controller.auth.state.lock().await;
        let key_id = auth.access_key.as_ref().unwrap().id.clone();
        auth.devices.push(Device {
            id: "ws-h2-device".into(),
            name: "ws-h2-device".into(),
            token_hash: hash("ws-h2-cookie-token"),
            client_id_hash: String::new(),
            key_id,
            created_at_ms: now_ms(),
            last_seen_at_ms: now_ms(),
            expires_at_ms: now_ms() + 120_000,
            public_origin: None,
        });
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: address.port(),
            ..RemoteAccessSettings::default()
        },
    );
    let handle = axum_server::Handle::new();
    let mut srv = axum_server::from_tcp(listener)
        .unwrap()
        .handle(handle.clone());
    configure_http_server(&mut srv);
    let server = tokio::spawn(async move {
        let _ = srv
            .serve(router.into_make_service_with_connect_info::<SocketAddr>())
            .await;
    });

    let origin = format!("http://{address}");
    let cookie = format!("{COOKIE_NAME}=ws-h2-cookie-token");

    // 1) 真实 HTTP/2（仅带 :authority 伪头无 Host 头，且按 RFC 9113 §8.2.3 拆分多条 cookie 头）必须返回 200
    use http_body_util::BodyExt;
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http2::handshake(
        hyper_util::rt::TokioExecutor::new(),
        hyper_util::rt::TokioIo::new(stream),
    )
    .await
    .unwrap();
    let h2_conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });
    let h2_req = axum::http::Request::builder()
        .method(axum::http::Method::GET)
        .uri(format!("{origin}/api/settings/shared"))
        .header(header::COOKIE, "zrok_interstitial=1")
        .header(header::COOKIE, &cookie)
        .body(http_body_util::Empty::<axum::body::Bytes>::new())
        .unwrap();
    let h2_res = sender.send_request(h2_req).await.unwrap();
    assert_eq!(h2_res.version(), axum::http::Version::HTTP_2);
    assert_eq!(h2_res.status(), StatusCode::OK);
    let h2_bytes = h2_res.into_body().collect().await.unwrap().to_bytes();
    let h2_body: Value = serde_json::from_slice(&h2_bytes).unwrap();
    assert_eq!(h2_body["ok"], true);
    drop(sender);
    h2_conn_task.abort();

    // 2) WS 协商 ?bin=1 扩展读取 /api/settings/*、拦截写载荷与桌面专属接口
    let mut ws_req = format!("ws://{address}/api/events/ws?bin=1")
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    ws_req
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let first_msg = ws.next().await.unwrap().unwrap();
    assert!(matches!(
        first_msg,
        tokio_tungstenite::tungstenite::Message::Text(_)
            | tokio_tungstenite::tungstenite::Message::Binary(_)
    ));

    async fn recv_rpc_json(
        ws: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Value {
        use std::io::Read;
        let msg = ws.next().await.unwrap().unwrap();
        match msg {
            tokio_tungstenite::tungstenite::Message::Text(text) => {
                serde_json::from_str(&text).unwrap()
            }
            tokio_tungstenite::tungstenite::Message::Binary(bytes) => {
                assert_eq!(bytes[0], WS_BINARY_GZIP_MAGIC);
                assert_eq!(bytes[1], WS_BINARY_GZIP_KIND_JSON);
                let mut decoded = String::new();
                flate2::read::GzDecoder::new(&bytes[WS_BINARY_GZIP_HEADER_LEN..])
                    .read_to_string(&mut decoded)
                    .unwrap();
                serde_json::from_str(&decoded).unwrap()
            }
            other => panic!("unexpected ws frame: {other:?}"),
        }
    }

    // 2a) GET 类只读设置经 WS 返回 200
    for (id, action) in [
        ("set-shared", "settings/shared"),
        ("set-naming", "settings/conversation-naming"),
        ("set-opt", "settings/prompt-optimization"),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": {} })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 200);
        assert_eq!(reply["body"]["ok"], true);
    }

    // 2b) 混合读写设置端点携带写参数经 WS 必须返回 400 拒绝
    for (id, action, payload) in [
        (
            "w-perm",
            "settings/permissions",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
        ),
        (
            "w-inst",
            "settings/instructions",
            json!({"instanceId": "codex:local", "content": "forbid"}),
        ),
        (
            "w-recap",
            "settings/claude-recap",
            json!({"instanceId": "claude:x", "operation": "save", "enabled": true}),
        ),
        (
            "w-inst-set",
            "settings/instance",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
        ),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": payload })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 400, "{action} 写操作经 WS 必须被拒绝");
    }

    // 2c) 桌面专属接口在远程 WS 上必须返回 403
    for (id, action, payload) in [
        (
            "d-api",
            "settings/instance-api",
            json!({"instanceId": "codex:local", "operation": "read"}),
        ),
        (
            "d-openin",
            "workspace/open-in-targets",
            json!({"threadId": "t-1"}),
        ),
    ] {
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "rpc", "id": id, "action": action, "payload": payload })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let reply = recv_rpc_json(&mut ws).await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["status"], 403, "{action} 在远程 WS 上必须保持 403");
    }

    handle.shutdown();
    server.abort();
}

#[test]
fn publish_backend_event_attaches_queue_and_history_images_for_claude_and_antigravity() {
    let directory = tempfile::tempdir().unwrap();
    let img_path = directory.path().join("queued-shot.png");
    std::fs::write(
        &img_path,
        [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0xF0, 0x1F, 0x00, 0x05, 0x00, 0x01, 0xFF, 0x89, 0x99,
            0x3D, 0x1D, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ],
    )
    .unwrap();
    let img_str = img_path.to_string_lossy().into_owned();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let mut rx = controller.tunnel.events.subscribe();

    // 1) Claude 与 Antigravity 的 thread/queue/changed 必须自动登记 queuedMessages 与 queuedEdits 图片。
    for (source, thread_id) in [
        ("claude", "claude-00000000-0000-4000-8000-000000000001"),
        ("antigravity", "antigravity-queue-img-1"),
    ] {
        controller.publish_backend_event(
            source,
            json!({
                "method": "thread/queue/changed",
                "params": {
                    "threadId": thread_id,
                    "queueEpoch": "ep-1",
                    "queueRevision": 1,
                    "queuedMessages": [{
                        "id": "m-1",
                        "text": "带图排队消息",
                        "context": {
                            "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }],
                            "fileAttachments": [{ "kind": "file", "name": "notes.md", "source": "a".repeat(64) }]
                        }
                    }],
                    "queuedEdits": [{
                        "editId": "e-1",
                        "state": "editing",
                        "message": {
                            "id": "m-2",
                            "context": {
                                "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }]
                            }
                        }
                    }]
                }
            }),
        );
        let emitted = rx.try_recv().unwrap();
        let q_img = &emitted["params"]["queuedMessages"][0]["remoteImages"][0];
        assert_eq!(
            q_img["source"], img_str,
            "{source} queuedMessages 缺少 remoteImages"
        );
        let url = q_img["url"].as_str().unwrap();
        let id = url.strip_prefix("/api/images/").unwrap();
        assert!(
            controller.registered_image(id).is_some(),
            "{source} 图片须已登记到 ImageRegistry"
        );
        assert_eq!(
            emitted["params"]["queuedEdits"][0]["message"]["remoteImages"][0]["source"], img_str,
            "{source} queuedEdits.message 缺少 remoteImages"
        );
    }

    // 2) claude/history/updated 嵌套在 /params/thread/queued* 与 /params/turns[*]/items[*] 的图片也要登记。
    controller.publish_backend_event(
        "claude",
        json!({
            "method": "claude/history/updated",
            "params": {
                "threadId": "claude-00000000-0000-4000-8000-000000000002",
                "thread": {
                    "id": "claude-00000000-0000-4000-8000-000000000002",
                    "queuedMessages": [{
                        "id": "m-h1",
                        "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
                    }],
                    "queuedEdits": [{
                        "editId": "e-h1",
                        "message": {
                            "id": "m-h2",
                            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
                        }
                    }]
                },
                "turns": [{
                    "id": "turn-1",
                    "items": [{
                        "id": "u-1",
                        "type": "userMessage",
                        "content": [{ "type": "localImage", "path": img_str }]
                    }]
                }]
            }
        }),
    );
    let history_event = rx.try_recv().unwrap();
    assert_eq!(
        history_event["params"]["thread"]["queuedMessages"][0]["remoteImages"][0]["source"],
        img_str
    );
    assert_eq!(
        history_event["params"]["thread"]["queuedEdits"][0]["message"]["remoteImages"][0]["source"],
        img_str
    );
    assert_eq!(
        history_event["params"]["turns"][0]["items"][0]["remoteImages"][0]["source"],
        img_str
    );

    // 3) Antigravity 入队回执顶层 /queuedMessage 也要登记 remoteImages。
    let mut agy_response = json!({
        "ok": true,
        "queued": true,
        "queuedMessage": {
            "id": "m-agy-1",
            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
        },
        "queuedMessages": [{
            "id": "m-agy-1",
            "context": { "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] }
        }]
    });
    controller.attach_response_images(&mut agy_response);
    assert_eq!(
        agy_response["queuedMessage"]["remoteImages"][0]["source"],
        img_str
    );
    assert_eq!(
        agy_response["queuedMessages"][0]["remoteImages"][0]["source"],
        img_str
    );
}
