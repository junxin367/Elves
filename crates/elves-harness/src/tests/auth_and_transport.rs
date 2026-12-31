//! 登录锁定与设备鉴权、通道票据与 ngrok 切换、应用资源清单、SSE/WS 复用、gzip 帧、HTTP/2 与事件图片附加测试。

use super::helpers::*;
use crate::http_api::*;
use crate::*;

pub(super) async fn register_test_device(
    controller: &HarnessController,
    id: &str,
    name: &str,
    token: &str,
    ttl_ms: u64,
) -> Device {
    let mut auth = controller.auth.lock_state().await;
    let key_id = auth.access_key.as_ref().unwrap().id.clone();
    let device = Device {
        id: id.into(),
        name: name.into(),
        token_hash: sha256_hex(token),
        client_id_hash: String::new(),
        key_id,
        created_at_ms: now_ms(),
        last_seen_at_ms: now_ms(),
        expires_at_ms: now_ms() + ttl_ms,
        public_origin: None,
    };
    auth.devices.push(device.clone());
    device
}

pub(super) fn cookie_headers(cookie: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_str(cookie).unwrap());
    headers
}

pub(super) async fn login_cookie_headers(state: &WebState) -> (String, HeaderMap) {
    let response = login_lock_attempt(state, LOGIN_TEST_KEY, "192.0.2.1:1000")
        .await
        .unwrap();
    let cookie = login_cookie(&response);
    let headers = cookie_headers(&cookie);
    (cookie, headers)
}

pub(super) fn test_web_state(controller: Arc<HarnessController>) -> WebState {
    WebState {
        desktop: false,
        controller,
        settings: RemoteAccessSettings::default(),
    }
}

async fn spawn_offline_reconciled_server(
    state_dir: &std::path::Path,
) -> (Arc<HarnessController>, RemoteAccessSettings, String) {
    let controller =
        HarnessController::with_test_backend(Arc::new(OfflineTestBackend), state_dir.to_path_buf())
            .unwrap();
    let port = reserve_loopback_port();
    let settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..RemoteAccessSettings::default()
    };
    controller.reconcile(settings.clone()).await;
    let base_url = format!("http://127.0.0.1:{port}");
    (controller, settings, base_url)
}

async fn setup_connected_device_fixture(
    device_id: &str,
    token: &str,
) -> (tempfile::TempDir, Arc<HarnessController>, String) {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    controller.tunnel.set_running(true);
    controller.engines.set_harness_connected(true);
    controller
        .auth
        .update_access_policy_for_test(|policy| policy.enabled = true);
    register_test_device(&controller, device_id, device_id, token, 120_000).await;
    let cookie = format!("{COOKIE_NAME}={token}");
    (directory, controller, cookie)
}

type TestWsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_ws_with_headers(url: &str, origin: Option<&str>, cookie: &str) -> TestWsStream {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let mut ws_req = url.into_client_request().unwrap();
    if let Some(origin) = origin {
        ws_req
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
    }
    ws_req
        .headers_mut()
        .insert("cookie", cookie.parse().unwrap());
    let (ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    ws
}

async fn ws_send_json(ws: &mut TestWsStream, frame: Value) {
    ws.send(tokio_tungstenite::tungstenite::Message::Text(
        frame.to_string().into(),
    ))
    .await
    .unwrap();
}

async fn ws_send_rpc(ws: &mut TestWsStream, id: &str, action: &str, payload: Value) {
    ws_send_json(
        ws,
        json!({ "type": "rpc", "id": id, "action": action, "payload": payload }),
    )
    .await;
}

async fn ws_recv_json(ws: &mut TestWsStream) -> Value {
    use futures_util::StreamExt;
    use std::io::Read;
    let msg = ws.next().await.unwrap().unwrap();
    match msg {
        tokio_tungstenite::tungstenite::Message::Text(text) => serde_json::from_str(&text).unwrap(),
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

async fn fetch_channels_discovery(
    client: &reqwest::Client,
    address: SocketAddr,
    cookie: &str,
) -> Value {
    client
        .get(format!("http://{address}/api/channels"))
        .header("Host", "channel-test.shares.zrok.io")
        .header("Cookie", cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[test]
fn channel_journal_replays_in_order_and_reports_expired_cursors() {
    let directory = tempfile::tempdir().unwrap();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let epoch = controller.tunnel.channels().epoch.clone();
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
    let (cookie, _) = login_cookie_headers(&state).await;
    let controller = state.controller.clone();
    let primary = "https://channel-test.shares.zrok.io";
    let secondary = "https://channel-test.ngrok-free.app";
    controller.configure_secondary_channel(true);
    controller
        .tunnel
        .set_public_origin_for_test(Some(primary.into()));
    *controller.tunnel.channels().secondary.write().unwrap() = Some(secondary.into());
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..Default::default()
        },
        true,
    )
    .await;
    let address = server.address;
    let client = local_no_proxy_client();
    let discovery = fetch_channels_discovery(&client, address, &cookie).await;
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
        controller.tunnel.channels().epoch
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
    let staged_dir = _directory.path().join("desktop-input-files");
    std::fs::create_dir_all(&staged_dir).unwrap();
    let image_path = staged_dir.join("channel.png");
    std::fs::write(&image_path, encode_solid_rgb_png(4, 4)).unwrap();
    let image_id = controller.workspace.register_image_for_test(image_path);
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
    for (label, url) in [
        (
            "api_token_media_link",
            format!("http://{address}/api/images/{image_id}?channel_token={token}"),
        ),
        (
            "token_on_api",
            format!("http://{address}/api/session?channel_token={token}"),
        ),
        (
            "duplicate_token",
            format!("{image_url}&channel_token={token}"),
        ),
    ] {
        let denied = client
            .get(url)
            .header("Host", "channel-test.ngrok-free.app")
            .send()
            .await
            .unwrap();
        assert_eq!(
            denied.status(),
            reqwest::StatusCode::UNAUTHORIZED,
            "场景 `{label}` 应返回 401"
        );
    }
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
    let ready = ws_recv_json(&mut first).await;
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
        let one = ws_recv_json(&mut first).await;
        let two = ws_recv_json(&mut second).await;
        assert_eq!(one, two);
        assert_eq!(one["channelSequence"], initial_cursor + sequence);
    }
    controller.configure_secondary_channel(false);
    let changed = ws_recv_json(&mut first).await;
    assert_eq!(changed["method"], "remote/channelsChanged");
    assert_eq!(changed["params"]["secondaryEnabled"], false);
    let closed_discovery = fetch_channels_discovery(&client, address, &cookie).await;
    assert_eq!(closed_discovery["origins"], json!([primary]));
    assert_eq!(closed_discovery["secondaryEnabled"], false);
    assert!(
        closed_discovery["revision"].as_u64().unwrap() > discovery["revision"].as_u64().unwrap()
    );
    controller.auth.lock_state().await.devices.clear();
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
    server.shutdown().await;
}

include!("acceptance/auth_and_transport.rs");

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
        let device = state
            .controller
            .authorize(&cookie_headers(&cookie))
            .await
            .unwrap();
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
    assert_eq!(state.controller.auth.lock_state().await.devices.len(), 1);
    let (other, _) = attempt(&state, Some(&uuid::Uuid::new_v4().to_string()), "").await;
    assert_ne!(other, id, "相同 UA 和 IP 的不同客户端不能合并");
    state
        .controller
        .admin("revoke", json!({"deviceId":id}))
        .await
        .unwrap();
    let (renewed, _) = attempt(&state, Some(&client), "").await;
    assert_ne!(renewed, id);
    assert!(
        state
            .controller
            .authorize(&cookie_headers(&cookie))
            .await
            .is_none()
    );
    {
        let mut auth = state.controller.auth.lock_state().await;
        let template = auth.devices[0].clone();
        while auth.devices.len() < MAX_DEVICES {
            let mut filler = template.clone();
            filler.id = uuid::Uuid::new_v4().to_string();
            filler.token_hash = sha256_hex(&filler.id);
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
        state.controller.auth.lock_state().await.devices.len(),
        MAX_DEVICES
    );
    let failure = connect(
        State(state.clone()),
        ConnectInfo("192.0.2.1:1000".parse().unwrap()),
        Extension(RequestTrustContext::default()),
        HeaderMap::new(),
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
    state.controller.tunnel.set_running(false);
    assert_eq!(
        login_lock_attempt(&state, LOGIN_TEST_KEY, "192.0.2.1:1000")
            .await
            .unwrap_err()
            .status_code(),
        503
    );
    state.controller.tunnel.set_running(true);
    let busy = state
        .controller
        .auth
        .key_checks_arc_for_test()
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
    assert!(state.controller.auth.lock_state().await.devices.is_empty());
}

#[tokio::test]
async fn login_lock_success_resets_counter_and_preserves_existing_device() {
    let (directory, state) = login_lock_test_state();
    let mut authorization_events = state.controller.tunnel.subscribe_events();
    for _ in 0..3 {
        assert_eq!(
            login_lock_attempt(&state, "wrong-login-key", "192.0.2.1:1000")
                .await
                .unwrap_err()
                .status_code(),
            401
        );
    }
    let (_, headers) = login_cookie_headers(&state).await;
    assert_eq!(login_failure_count(directory.path()), 0);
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
        .lock_state()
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
    restarted.controller.tunnel.set_running(true);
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
            .lock_state()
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
            .lock_state()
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
    let (_, headers) = login_cookie_headers(&state).await;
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
    let (_, headers) = login_cookie_headers(&state).await;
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
        .lock_state()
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
    assert!(state.controller.auth.lock_state().await.devices.is_empty());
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
        while state
            .controller
            .auth
            .key_checks_available_permits_for_test()
            == 4
        {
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
    let (_directory, state) = login_lock_test_state();
    let server = spawn_test_web_server(state.controller.clone(), state.settings, true).await;
    let base_url = server.origin.clone();
    let client = local_no_proxy_client();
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
    server.shutdown().await;
}

#[tokio::test]
async fn ngrok_switch_preserves_web_listener_and_authorization() {
    let (directory, state) = login_lock_test_state();
    let controller = state.controller;
    let port = reserve_loopback_port();
    let mut settings = RemoteAccessSettings {
        enabled: true,
        port,
        ..Default::default()
    };
    controller.reconcile(settings.clone()).await;
    let generation = controller
        .tunnel
        .primary()
        .generation
        .load(Ordering::SeqCst);
    let base = format!("http://127.0.0.1:{port}");
    let client = local_no_proxy_client();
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
    let mut channel_events = controller.tunnel.subscribe_events();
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
        assert_eq!(event["channelEpoch"], controller.tunnel.channels().epoch);
        assert!(event["params"]["revision"].as_u64().unwrap() > revision);
        revision = event["params"]["revision"].as_u64().unwrap();
        assert_eq!(
            controller
                .tunnel
                .primary()
                .generation
                .load(Ordering::SeqCst),
            generation
        );
        assert_eq!(
            controller.tunnel.lock_live().await.settings.as_ref(),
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
    let (controller, settings, base_url) = spawn_offline_reconciled_server(state_dir.path()).await;
    let status = controller.admin_status(&settings).await;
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
    std::fs::create_dir_all(&temp_root).unwrap();
    let state_dir = tempfile::Builder::new()
        .prefix("remote-key-test-")
        .tempdir_in(&temp_root)
        .unwrap();
    let (controller, _settings, base_url) = spawn_offline_reconciled_server(state_dir.path()).await;
    let client = local_no_proxy_client();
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
    let post_connect = |key: &str| {
        client
            .post(format!("{base_url}/api/connect"))
            .header(reqwest::header::ORIGIN, &base_url)
            .json(&json!({"key": key}))
            .send()
    };
    let first_login = post_connect(first_key).await.unwrap();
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
    let old_login = post_connect(first_key).await.unwrap();
    assert_eq!(old_login.status(), reqwest::StatusCode::UNAUTHORIZED);
    let new_login = post_connect(second_key).await.unwrap();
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
    let (controller, _settings, base_url) = spawn_offline_reconciled_server(state_dir.path()).await;
    // 禁用 reqwest 自动 gzip 解压，避免透明剥离 Content-Encoding: gzip 响应头干扰压缩协商断言。
    let client = reqwest::Client::builder()
        .no_proxy()
        .no_gzip()
        .build()
        .unwrap();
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
    assert!(paths.contains(&"/app/workspace-islands.js"));
    assert!(paths.contains(&"/app/workspace-islands.css"));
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
            sha256_hex(&bytes),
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
    let (_directory, controller, cookie) =
        setup_connected_device_fixture("sse-device", "sse-cookie-token").await;

    // 1) 验证 CodexHarness 投影推入即刻触发 event_notify 且 drain_events 零 RPC 直接排空
    let init = controller.engines.codex().drain_events(0, "").await;
    let epoch = init["epoch"].as_str().unwrap().to_owned();
    let cursor = init["cursor"].as_u64().unwrap();
    let notify = controller.engines.codex().event_notify();
    let waiter = notify.notified();
    tokio::pin!(waiter);
    waiter.as_mut().enable();
    controller
        .engines
        .codex()
        .push_test_event(json!({"method":"item/agentMessage/delta","params":{"delta":"fast"}}))
        .await;
    tokio::time::timeout(Duration::from_millis(50), waiter)
        .await
        .expect("Codex 投影推入事件应微秒级唤醒直推循环");
    let batch = controller
        .engines
        .codex()
        .drain_events(cursor, &epoch)
        .await;
    assert_eq!(batch["events"].as_array().unwrap().len(), 1);
    assert_eq!(batch["events"][0]["params"]["delta"], "fast");

    // 2) 验证 /api/events SSE 响应头携带 x-accel-buffering: no
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..RemoteAccessSettings::default()
        },
        false,
    )
    .await;
    let client = local_no_proxy_client();
    let response = client
        .get(format!("{}/api/events", server.origin))
        .header("Cookie", &cookie)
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
    server.shutdown().await;
}

#[tokio::test]
async fn ws_read_mux_and_server_timing_work_end_to_end() {
    let (_directory, controller, cookie) =
        setup_connected_device_fixture("ws-rpc-device", "ws-rpc-cookie-token").await;
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..RemoteAccessSettings::default()
        },
        false,
    )
    .await;
    let address = server.address;
    let origin = server.origin.clone();

    // 1) HTTP 只读接口返回标准 Server-Timing 头（如 /api/read/scheduledMessages）。
    let client = local_no_proxy_client();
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

    // 2) /api/events/ws 复用通道处理只读 rpc 帧、未知动作返回 404、非桌面端 harnessDiagnostics 保持 403 边界。
    let mut ws = connect_ws_with_headers(
        &format!("ws://{address}/api/events/ws"),
        Some(&origin),
        &cookie,
    )
    .await;
    let ready = ws_recv_json(&mut ws).await;
    assert_eq!(ready["method"], "remote/streamReady");
    assert_eq!(ready["pingSupported"], true);

    // 轻量应用层 ping/pong 探测：立刻回带同 id 的 remote/pong；500ms 内连续重复 ping 被静默节流且不中断后续 RPC。
    ws_send_json(&mut ws, json!({ "type": "ping", "id": "probe-1" })).await;
    let pong_reply = ws_recv_json(&mut ws).await;
    assert_eq!(pong_reply["method"], "remote/pong");
    assert_eq!(pong_reply["id"], "probe-1");
    ws_send_json(&mut ws, json!({ "type": "ping", "id": "probe-throttled" })).await;

    ws_send_rpc(
        &mut ws,
        "r-ok-1",
        "scheduledMessages",
        json!({ "threadId": "thread-timing-check" }),
    )
    .await;
    let ok_reply = ws_recv_json(&mut ws).await;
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
    ws_send_rpc(&mut ws, "r-forbid-1", "harnessDiagnostics", json!({})).await;
    let forbid_reply = ws_recv_json(&mut ws).await;
    assert_eq!(forbid_reply["method"], "remote/rpcResult");
    assert_eq!(forbid_reply["id"], "r-forbid-1");
    assert_eq!(forbid_reply["status"], 403);

    // 不支持的动作返回 404，且 rpcCancel 不得中断连接。
    ws_send_json(
        &mut ws,
        json!({ "type": "rpcCancel", "id": "r-nonexistent" }),
    )
    .await;
    ws_send_rpc(&mut ws, "r-404", "doesNotExist", json!({})).await;
    let not_found_reply = ws_recv_json(&mut ws).await;
    assert_eq!(not_found_reply["id"], "r-404");
    assert_eq!(not_found_reply["status"], 404);

    server.shutdown().await;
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

    let assert_413_text_frame = |frame: WsOutboundFrame, binary_err: &str| match frame {
        WsOutboundFrame::Text(text) => {
            let parsed: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(parsed["status"], 413);
            assert_eq!(parsed["body"]["wsPayloadTooLarge"], true);
        }
        WsOutboundFrame::Binary(_) => panic!("{binary_err}"),
    };

    // 3) 禁用二进制 gzip（或客户端未协商 bin=1）时超过 256 KiB 回 413 引导改走 HTTP
    let over_plain = "a".repeat(MAX_WS_RPC_RESPONSE_BYTES + 1024);
    let large_reply = json!({
        "method": "remote/rpcResult",
        "id": "l1",
        "status": 200,
        "body": { "ok": true, "text": over_plain }
    });
    assert_413_text_frame(
        encode_ws_rpc_frame(&large_reply, "l1", false).unwrap(),
        "未开启 gzip 时不得发送二进制帧",
    );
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
    assert_413_text_frame(
        encode_ws_rpc_frame(&huge_reply, "h1", true).unwrap(),
        "超过 8 MiB 硬上限不得通过 WS 发送",
    );
}

#[tokio::test]
async fn http2_prior_knowledge_and_expanded_ws_rpc_enforce_boundaries() {
    use futures_util::StreamExt;
    use http_body_util::BodyExt;

    let (_directory, controller, cookie) =
        setup_connected_device_fixture("ws-h2-device", "ws-h2-cookie-token").await;
    let (listener, port) = bind_loopback_std_listener();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let router = web_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port,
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

    // 1) 真实 HTTP/2（仅带 :authority 伪头无 Host 头，且按 RFC 9113 §8.2.3 拆分多条 cookie 头）必须返回 200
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
    let mut ws = connect_ws_with_headers(
        &format!("ws://{address}/api/events/ws?bin=1"),
        Some(&origin),
        &cookie,
    )
    .await;
    let first_msg = ws.next().await.unwrap().unwrap();
    assert!(matches!(
        first_msg,
        tokio_tungstenite::tungstenite::Message::Text(_)
            | tokio_tungstenite::tungstenite::Message::Binary(_)
    ));

    // 2a/2b/2c) 统一表格验证 GET 只读(200)、混合端点写操作(400)、桌面专属端点(403)
    let ws_cases = [
        (
            "set-shared",
            "settings/shared",
            json!({}),
            200,
            "只读共享设置",
        ),
        (
            "set-naming",
            "settings/conversation-naming",
            json!({}),
            200,
            "只读命名设置",
        ),
        (
            "set-opt",
            "settings/prompt-optimization",
            json!({}),
            200,
            "只读优化设置",
        ),
        (
            "w-perm",
            "settings/permissions",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
            400,
            "settings/permissions 写操作经 WS 必须被拒绝",
        ),
        (
            "w-inst",
            "settings/instructions",
            json!({"instanceId": "codex:local", "content": "forbid"}),
            400,
            "settings/instructions 写操作经 WS 必须被拒绝",
        ),
        (
            "w-recap",
            "settings/claude-recap",
            json!({"instanceId": "claude:x", "operation": "save", "enabled": true}),
            400,
            "settings/claude-recap 写操作经 WS 必须被拒绝",
        ),
        (
            "w-inst-set",
            "settings/instance",
            json!({"instanceId": "codex:local", "operation": "save", "settings": {}}),
            400,
            "settings/instance 写操作经 WS 必须被拒绝",
        ),
        (
            "d-api",
            "settings/instance-api",
            json!({"instanceId": "codex:local", "operation": "read"}),
            403,
            "settings/instance-api 在远程 WS 上必须保持 403",
        ),
        (
            "d-openin",
            "workspace/open-in-targets",
            json!({"threadId": "t-1"}),
            403,
            "workspace/open-in-targets 在远程 WS 上必须保持 403",
        ),
    ];
    for (id, action, payload, expected_status, label) in ws_cases {
        ws_send_rpc(&mut ws, id, action, payload).await;
        let reply = ws_recv_json(&mut ws).await;
        assert_eq!(reply["id"], id, "{label}");
        assert_eq!(reply["status"], expected_status, "{label}");
        if expected_status == 200 {
            assert_eq!(reply["body"]["ok"], true, "{label}");
        }
    }

    handle.shutdown();
    server.abort();
}

fn queued_image_msg(id: &str, text: Option<&str>, img_str: &str, with_file: bool) -> Value {
    let mut ctx = json!({ "imageAttachments": [{ "src": img_str, "name": "queued-shot.png" }] });
    if with_file {
        ctx["fileAttachments"] =
            json!([{ "kind": "file", "name": "notes.md", "source": "a".repeat(64) }]);
    }
    let mut msg = json!({ "id": id, "context": ctx });
    if let Some(t) = text {
        msg["text"] = json!(t);
    }
    msg
}

fn queued_edit_entry(edit_id: &str, msg_id: &str, img_str: &str) -> Value {
    json!({
        "editId": edit_id,
        "state": "editing",
        "message": queued_image_msg(msg_id, None, img_str, false)
    })
}

#[test]
fn publish_backend_event_attaches_queue_and_history_images_for_claude_and_antigravity() {
    let directory = tempfile::tempdir().unwrap();
    let img_path = directory.path().join("queued-shot.png");
    std::fs::write(&img_path, TEST_PNG_1X1).unwrap();
    let img_str = img_path.to_string_lossy().into_owned();
    let controller = HarnessController::with_test_backend(
        Arc::new(OfflineTestBackend),
        directory.path().to_owned(),
    )
    .unwrap();
    let mut rx = controller.tunnel.subscribe_events();

    // 1) Claude 与 Antigravity 的 thread/queue/changed 必须自动登记 queuedMessages 与 queuedEdits 图片。
    for (source, thread_id) in [
        ("claude", "claude-00000000-0000-4000-8000-000000000001"),
        ("antigravity", "antigravity-queue-img-1"),
    ] {
        let queued_msg = queued_image_msg("m-1", Some("带图排队消息"), &img_str, true);
        let queued_edit = queued_edit_entry("e-1", "m-2", &img_str);
        controller.publish_backend_event(
            source,
            json!({
                "method": "thread/queue/changed",
                "params": {
                    "threadId": thread_id,
                    "queueEpoch": "ep-1",
                    "queueRevision": 1,
                    "queuedMessages": [queued_msg],
                    "queuedEdits": [queued_edit]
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
    let thread_obj = json!({
        "id": "claude-00000000-0000-4000-8000-000000000002",
        "queuedMessages": [queued_image_msg("m-h1", None, &img_str, false)],
        "queuedEdits": [queued_edit_entry("e-h1", "m-h2", &img_str)]
    });
    let turns = json!([{
        "id": "turn-1",
        "items": [{
            "id": "u-1",
            "type": "userMessage",
            "content": [{ "type": "localImage", "path": img_str }]
        }]
    }]);
    controller.publish_backend_event(
        "claude",
        json!({
            "method": "claude/history/updated",
            "params": {
                "threadId": "claude-00000000-0000-4000-8000-000000000002",
                "thread": thread_obj,
                "turns": turns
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
    let agy_msg = queued_image_msg("m-agy-1", None, &img_str, false);
    let mut agy_response = json!({
        "ok": true,
        "queued": true,
        "queuedMessage": agy_msg.clone(),
        "queuedMessages": [agy_msg]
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

#[tokio::test]
async fn abandon_receipt_tombstone_blocks_late_duplicate_and_preserves_admitted_receipt() {
    use crate::controller_dispatch::{
        DEFAULT_COMMAND_SYNC_WAIT, FAST_ACK_SYNC_WAIT, command_sync_wait_budget,
    };

    // 1) 分级同步等待预算校验：输入与队列动作 8 秒 Fast-Ack，同步等待终态动作保持 40 秒。
    for fast_action in [
        "send",
        "create",
        "editMessage",
        "setGoal",
        "steerQueued",
        "pauseQueued",
        "removeQueued",
    ] {
        assert_eq!(command_sync_wait_budget(fast_action), FAST_ACK_SYNC_WAIT);
    }
    for sync_action in [
        "optimizePrompt",
        "forkThread",
        "deleteThread",
        "releaseExternalHolders",
    ] {
        assert_eq!(
            command_sync_wait_budget(sync_action),
            DEFAULT_COMMAND_SYNC_WAIT
        );
    }

    let temp_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../temp");
    std::fs::create_dir_all(&temp_root).unwrap();
    let directory = tempfile::Builder::new()
        .prefix("abandon-receipt-tombstone-")
        .tempdir_in(temp_root)
        .unwrap();
    install_test_access_key(directory.path());
    let backend = Arc::new(CountingSendTestBackend::default());
    let controller =
        HarnessController::with_test_backend(backend.clone(), directory.path().to_path_buf())
            .unwrap();
    controller.tunnel.set_running(true);
    controller.engines.set_harness_connected(true);
    controller.publish_access_policy(&RemoteAccessSettings {
        enabled: true,
        read_only: false,
        ..Default::default()
    });
    let device_a = register_test_device(&controller, "dev-a", "Phone A", "tok-a", 3_600_000).await;
    let device_b = register_test_device(&controller, "dev-b", "Phone B", "tok-b", 3_600_000).await;

    // 2) 未受理的目标请求 ID 经 abandon_unadmitted_receipt 原子落盘未送达墓碑。
    let abandon_resp = controller
        .abandon_unadmitted_receipt(
            device_a.clone(),
            "elv-abandon-op-1".into(),
            "elv-ghost-send-1".into(),
        )
        .await
        .unwrap();
    assert_eq!(abandon_resp["state"], "completed");
    assert_eq!(abandon_resp["result"]["abandoned"], true);
    assert_eq!(abandon_resp["result"]["targetReceipt"]["state"], "failed");
    assert_eq!(
        abandon_resp["result"]["targetReceipt"]["result"]["notSent"],
        true
    );

    // 幂等重调 abandon_unadmitted_receipt 仍返回 abandoned: true。
    let abandon_replay = controller
        .abandon_unadmitted_receipt(
            device_a.clone(),
            "elv-abandon-op-2".into(),
            "elv-ghost-send-1".into(),
        )
        .await
        .unwrap();
    assert_eq!(abandon_replay["result"]["abandoned"], true);

    // 3) 迟到的原幽灵请求携带同一 requestId 抵达时，必须被墓碑重放拦截，后端执行次数保持为 0。
    let late_ghost = controller
        .execute(
            device_a.clone(),
            "elv-ghost-send-1".into(),
            "markRead".into(),
            json!({"threadId": "01234567-89ab-4cde-8123-456789abcdef"}),
        )
        .await
        .unwrap();
    assert_eq!(late_ghost["state"], "failed");
    assert_eq!(late_ghost["result"]["notSent"], true);
    assert_eq!(
        backend.calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "已被墓碑封口的迟到请求严禁派发到后端执行"
    );

    // 4) 跨设备严格隔离：device_a 的墓碑不影响 device_b 的同名 requestId，device_b 也不能篡改 device_a 已受理的回执。
    let other_device_ok = controller
        .execute(
            device_b.clone(),
            "elv-ghost-send-1".into(),
            "markRead".into(),
            json!({"threadId": "01234567-89ab-4cde-8123-456789abcdef"}),
        )
        .await
        .unwrap();
    assert_eq!(other_device_ok["state"], "completed");
    assert_eq!(backend.calls.load(std::sync::atomic::Ordering::SeqCst), 1);

    let ok_admitted = controller
        .execute(
            device_a.clone(),
            "elv-real-admitted-1".into(),
            "markRead".into(),
            json!({"threadId": "01234567-89ab-4cde-8123-456789abcdef"}),
        )
        .await
        .unwrap();
    assert_eq!(ok_admitted["state"], "completed");
    assert_eq!(backend.calls.load(std::sync::atomic::Ordering::SeqCst), 2);

    let cross_device_abandon = controller
        .abandon_unadmitted_receipt(
            device_b.clone(),
            "elv-abandon-op-b1".into(),
            "elv-real-admitted-1".into(),
        )
        .await
        .unwrap();
    assert_eq!(cross_device_abandon["result"]["abandoned"], true);

    // 5) 对本设备已被服务端受理完成的回执请求 abandon，必须返回 abandoned: false 并原样带回真实 completed 回执，绝不覆盖。
    let not_abandoned = controller
        .abandon_unadmitted_receipt(
            device_a.clone(),
            "elv-abandon-op-3".into(),
            "elv-real-admitted-1".into(),
        )
        .await
        .unwrap();
    assert_eq!(not_abandoned["result"]["abandoned"], false);
    assert_eq!(
        not_abandoned["result"]["targetReceipt"]["state"],
        "completed"
    );
}

#[derive(Default)]
struct CountingSendTestBackend {
    calls: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl TestRemoteBackend for CountingSendTestBackend {
    async fn call(&self, _action: &str, _payload: Value) -> anyhow::Result<Value> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(json!({"ok": true, "status": "ok"}))
    }
}

#[tokio::test]
async fn notification_stream_skips_sanitization_for_streaming_events_and_preserves_target_device_and_allowlist()
 {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let (_directory, controller, _cookie) =
        setup_connected_device_fixture("notif-filter-device", "notif-filter-token").await;
    let sanitize_calls = Arc::new(AtomicUsize::new(0));

    // 1) 高频流式与非通知事件（含发给本设备的非通知定向帧）必须前置短路，0 克隆 0 清洗。
    for frame in [
        json!({"method": "item/updated", "params": {"threadId": "t-1", "text": "x".repeat(2048)}}),
        json!({"method": "item/agentMessage/delta", "params": {"delta": "hello"}}),
        json!({"method": "claude/history/updated", "params": {"threadId": "claude-1"}}),
        json!({"method": "turn/started", "params": {"threadId": "t-1"}}),
        json!({"method": "thread/status/changed", "params": {"threadId": "t-1"}}),
        json!({
            "method": "item/updated",
            "_targetDevice": "notif-filter-device",
            "params": {"threadId": "t-1"}
        }),
    ] {
        let shared = Arc::new(frame);
        let calls = sanitize_calls.clone();
        let ctrl = controller.clone();
        let out = filter_notification_stream_event("notif-filter-device", shared, move |ev| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move { ctrl.event_for_device("notif-filter-device", ev).await }
        })
        .await;
        assert!(out.is_none(), "非通知流式帧必须被通知流丢弃");
    }
    assert_eq!(
        sanitize_calls.load(Ordering::SeqCst),
        0,
        "notifications=true 遇到普通流式帧必须前置跳过，禁止进入 event_for_device 公开清洗"
    );

    // 2) 发给其他设备的 _targetDevice 事件须保留原有行为：进入 event_for_device 零克隆抑制为 remote/heartbeat。
    let other_target = Arc::new(json!({
        "method": "item/updated",
        "_targetDevice": "other-device",
        "channelEpoch": "ep-1",
        "channelSequence": 7,
        "params": {"secret": "must-not-leak"}
    }));
    let calls = sanitize_calls.clone();
    let ctrl = controller.clone();
    let suppressed_out = filter_notification_stream_event(
        "notif-filter-device",
        Arc::clone(&other_target),
        move |ev| {
            calls.fetch_add(1, Ordering::SeqCst);
            async move { ctrl.event_for_device("notif-filter-device", ev).await }
        },
    )
    .await;
    assert_eq!(suppressed_out, Some(json!({"method": "remote/heartbeat"})));
    assert_eq!(sanitize_calls.load(Ordering::SeqCst), 1);

    // 3) 全部 9 种通知/生命周期允许方法均正常清洗下发，其中 remote/notification 剥离内部键后通过校验。
    let notif_epoch = "11111111-1111-4111-8111-111111111111";
    let notif_id = format!("{notif_epoch}:1");
    let allow_cases = vec![
        (
            json!({
                "method": "remote/notification",
                "params": {
                    "epoch": notif_epoch,
                    "sequence": 1,
                    "id": notif_id,
                    "threadId": "thread-notif-1",
                    "kind": "completed",
                    "title": "任务已完成",
                    "createdAtMs": 1_700_000_000_000u64,
                    "action": "notify",
                    "notificationId": notif_id,
                    "_runtimeSource": "internal-stripped-by-sanitize"
                }
            }),
            "remote/notification",
        ),
        (json!({"method": "remote/heartbeat"}), "remote/heartbeat"),
        (json!({"method": "remote/resync"}), "remote/resync"),
        (
            json!({"method": "remote/reconnected"}),
            "remote/reconnected",
        ),
        (
            json!({"method": "remote/disconnected"}),
            "remote/disconnected",
        ),
        (
            json!({"method": "remote/authorizationChanged"}),
            "remote/authorizationChanged",
        ),
        (
            json!({"method": "remote/unauthorized"}),
            "remote/unauthorized",
        ),
        (
            json!({"method": "remote/settingsChanged"}),
            "remote/settingsChanged",
        ),
        (
            json!({"method": "thread/deleted", "params": {"threadId": "thread-del-1"}}),
            "thread/deleted",
        ),
    ];
    for (frame, expected_method) in allow_cases {
        let calls = sanitize_calls.clone();
        let ctrl = controller.clone();
        let out =
            filter_notification_stream_event("notif-filter-device", Arc::new(frame), move |ev| {
                calls.fetch_add(1, Ordering::SeqCst);
                async move { ctrl.event_for_device("notif-filter-device", ev).await }
            })
            .await
            .expect("允许名单内的通知/生命周期事件必须正常下发");
        assert_eq!(out["method"], expected_method);
        if expected_method == "remote/notification" {
            assert!(
                out["params"].get("_runtimeSource").is_none(),
                "remote/notification 必须经 event_for_device 剥离内部字段"
            );
            assert_eq!(out["params"]["title"], "任务已完成");
        }
    }
    assert_eq!(sanitize_calls.load(Ordering::SeqCst), 10);
}

#[tokio::test]
async fn notification_sse_endpoint_filters_streaming_frames_end_to_end() {
    use futures_util::StreamExt;

    let (_directory, controller, cookie) =
        setup_connected_device_fixture("notif-sse-device", "notif-sse-token").await;
    let server = spawn_test_web_server(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            ..RemoteAccessSettings::default()
        },
        false,
    )
    .await;
    let client = local_no_proxy_client();
    let response = client
        .get(format!("{}/api/events?notifications=true", server.origin))
        .header("Cookie", &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), reqwest::StatusCode::OK);

    // 连续发布普通流式事件，随后发布合法 remote/notification 与 thread/deleted。
    let notif_epoch = "22222222-2222-4222-8222-222222222222";
    let notif_id = format!("{notif_epoch}:1");
    let ctrl_pub = controller.clone();
    tokio::spawn(async move {
        // 等待 SSE 流完成订阅注册（最多短暂等待确保订阅者就绪）
        for _ in 0..50 {
            ctrl_pub.publish_event(json!({
                "method": "item/updated",
                "params": { "threadId": "t-stream", "text": "stream-secret-body" }
            }));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        ctrl_pub.publish_event(json!({
            "method": "remote/notification",
            "params": {
                "epoch": notif_epoch,
                "sequence": 1,
                "id": notif_id,
                "threadId": "thread-sse-1",
                "kind": "completed",
                "title": "SSE 通知已送达",
                "createdAtMs": 1_700_000_000_001u64,
                "action": "notify",
                "notificationId": notif_id
            }
        }));
        ctrl_pub.publish_event(json!({
            "method": "thread/deleted",
            "params": { "threadId": "thread-sse-1" }
        }));
    });

    let mut body = response.bytes_stream();
    let mut buffer = String::new();
    let mut received: Vec<Value> = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), async {
        while received.len() < 2 {
            let chunk = body.next().await.expect("SSE 流不应提前结束").unwrap();
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(pos) = buffer.find("\n\n") {
                let raw_event = buffer[..pos].to_owned();
                buffer.drain(..pos + 2);
                for line in raw_event.lines() {
                    if let Some(data) = line.strip_prefix("data:") {
                        let parsed: Value = serde_json::from_str(data.trim()).unwrap();
                        if parsed["method"] != "remote/heartbeat" {
                            received.push(parsed);
                        }
                    }
                }
            }
        }
    })
    .await
    .expect("notifications=true SSE 应收到通知与删除事件");

    assert_eq!(received[0]["method"], "remote/notification");
    assert_eq!(received[0]["params"]["title"], "SSE 通知已送达");
    assert_eq!(received[1]["method"], "thread/deleted");
    assert_eq!(received[1]["params"]["threadId"], "thread-sse-1");
    assert!(
        !serde_json::to_string(&received)
            .unwrap()
            .contains("stream-secret-body"),
        "普通流式帧绝不得出现在 notifications=true SSE 输出中"
    );
    server.shutdown().await;
}
