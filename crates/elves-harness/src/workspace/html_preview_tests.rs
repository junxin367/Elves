use super::*;
use crate::http_api::scoped_router;
use crate::{RemoteAccessSettings, TestRemoteBackend};
use async_trait::async_trait;
use std::net::SocketAddr;
use std::sync::Arc;

struct HtmlPreviewTestBackend {
    cwd: PathBuf,
}

#[async_trait]
impl TestRemoteBackend for HtmlPreviewTestBackend {
    async fn call(&self, action: &str, payload: Value) -> anyhow::Result<Value> {
        let cwd = elves_core::strip_verbatim_prefix(&self.cwd, false)
            .to_string_lossy()
            .replace('\\', "/");
        match action {
            "workspaceContext" => Ok(json!({
                "ok": true,
                "hostId": "local",
                "threadId": payload.get("threadId").and_then(Value::as_str).unwrap_or("thread-html"),
                "cwd": cwd,
            })),
            "projects" => Ok(json!({
                "ok": true,
                "projects": [{
                    "id": "proj-html",
                    "name": "html-fixture",
                    "path": cwd,
                }]
            })),
            _ => Ok(json!({"ok": true})),
        }
    }
}

fn temp_fixture_dir(prefix: &str) -> tempfile::TempDir {
    tempfile::Builder::new().prefix(prefix).tempdir().unwrap()
}

#[test]
fn parse_preview_host_validates_strict_format_and_port() {
    let hex40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    assert_eq!(
        parse_preview_host(&format!("elves-preview-{hex40}.localhost:45223"), 45223).as_deref(),
        Some(hex40)
    );
    assert_eq!(
        parse_preview_host(
            &format!("ELVES-PREVIEW-{}.LOCALHOST:46223", hex40.to_uppercase()),
            46223
        )
        .as_deref(),
        Some(hex40)
    );
    for invalid in [
        "127.0.0.1:45223",
        "localhost:45223",
        &format!("elves-preview-{hex40}.localhost:46223"),
        &format!("elves-preview-{hex40}.evil.localhost:45223"),
        "elves-preview-short.localhost:45223",
        &format!("elves-preview-{}z.localhost:45223", &hex40[..39]),
        &format!("other-{hex40}.localhost:45223"),
    ] {
        assert!(
            parse_preview_host(invalid, 45223).is_none(),
            "非法隔离 Host 必须被拒绝: {invalid}"
        );
    }
}

#[test]
fn decode_and_validate_asset_path_enforces_whitelist_and_traversal_guards() {
    assert_eq!(
        decode_and_validate_asset_path(
            "/preview/lease-1/temp/%E6%BC%94%E7%A4%BA/index.html",
            "lease-1"
        )
        .unwrap(),
        "temp/演示/index.html"
    );
    assert_eq!(
        decode_and_validate_asset_path("/preview/lease-1/assets/app.mjs", "lease-1").unwrap(),
        "assets/app.mjs"
    );
    assert_eq!(
        decode_and_validate_asset_path("/preview/lease-1/fonts/a.woff2", "lease-1").unwrap(),
        "fonts/a.woff2"
    );
    assert_eq!(
        decode_and_validate_asset_path("/preview/lease-1/pkg/mod.wasm", "lease-1").unwrap(),
        "pkg/mod.wasm"
    );
    for blocked in [
        "/preview/lease-1/.git/config",
        "/preview/lease-1/.env",
        "/preview/lease-1/temp/../secret.html",
        "/preview/lease-1/temp/%2e%2e/secret.html",
        "/preview/lease-1/temp/%252e%252e/secret.html",
        "/preview/lease-1/temp/a%2Fb.html",
        "/preview/lease-1/temp/a%5Cb.html",
        "/preview/lease-1/temp/a%00b.html",
        "/preview/lease-1/temp/index.html:ads",
        "/preview/lease-1/src/main.rs",
        "/preview/lease-1/Cargo.toml",
        "/preview/lease-1/",
        "/preview/other-lease/index.html",
    ] {
        assert!(
            decode_and_validate_asset_path(blocked, "lease-1").is_err(),
            "危险或非白名单路径必须被拒绝: {blocked}"
        );
    }
}

#[test]
fn ensure_strict_root_containment_blocks_outside_and_git_paths() {
    let root_dir = temp_fixture_dir("html-preview-contain-root-");
    let outside_dir = temp_fixture_dir("html-preview-contain-out-");
    std::fs::create_dir_all(root_dir.path().join("assets")).unwrap();
    std::fs::create_dir_all(root_dir.path().join(".git")).unwrap();
    std::fs::write(root_dir.path().join("assets/ok.css"), "body{}").unwrap();
    std::fs::write(root_dir.path().join(".git/config"), "[core]\n").unwrap();
    let outside_file = outside_dir.path().join("leak.css");
    std::fs::write(&outside_file, "body{color:red}").unwrap();

    assert!(ensure_strict_root_containment(root_dir.path(), "assets/ok.css").is_ok());
    assert_eq!(
        ensure_strict_root_containment(root_dir.path(), ".git/config")
            .unwrap_err()
            .status_code(),
        403
    );
    assert_eq!(
        ensure_strict_root_containment(root_dir.path(), "../outside.css")
            .unwrap_err()
            .status_code(),
        404
    );

    // 若当前 Windows 环境允许创建文件符号链接，同步验证工作区内指向外部文件的符号链接被严格拦截。
    let escape_link = root_dir.path().join("assets/escape.css");
    #[cfg(windows)]
    let link_res = std::os::windows::fs::symlink_file(&outside_file, &escape_link);
    #[cfg(unix)]
    let link_res = std::os::unix::fs::symlink(&outside_file, &escape_link);
    if link_res.is_ok() {
        assert_eq!(
            ensure_strict_root_containment(root_dir.path(), "assets/escape.css")
                .unwrap_err()
                .status_code(),
            403,
            "指向预览根目录之外的符号链接必须被拒绝"
        );
    }
}

#[tokio::test]
async fn desktop_html_preview_end_to_end_isolation_assets_and_revocation() {
    let workspace_dir = temp_fixture_dir("html-preview-ws-");
    let workspace_root = std::fs::canonicalize(workspace_dir.path()).unwrap();
    let outside_dir = temp_fixture_dir("html-preview-out-");
    let outside_root = std::fs::canonicalize(outside_dir.path()).unwrap();

    std::fs::create_dir_all(workspace_root.join("temp")).unwrap();
    std::fs::create_dir_all(workspace_root.join("assets")).unwrap();
    std::fs::create_dir_all(workspace_root.join(".git")).unwrap();
    std::fs::write(
        workspace_root.join("temp/演示.html"),
        "<!doctype html><link rel=\"stylesheet\" href=\"../assets/theme.css\"><script type=\"module\" src=\"../assets/app.mjs\"></script><p>ok</p>",
    )
    .unwrap();
    std::fs::write(workspace_root.join("assets/theme.css"), "body{color:green}").unwrap();
    std::fs::write(
        workspace_root.join("assets/app.mjs"),
        "export const ok = true;",
    )
    .unwrap();
    std::fs::write(workspace_root.join("assets/data.json"), "{\"v\":42}").unwrap();
    std::fs::write(workspace_root.join("assets/font.woff2"), b"wOF2mock").unwrap();
    std::fs::write(workspace_root.join("assets/mod.wasm"), b"\0asm\x01\0\0\0").unwrap();
    std::fs::write(workspace_root.join(".git/config"), "[core]\n").unwrap();
    std::fs::write(workspace_root.join(".env"), "SECRET=1").unwrap();
    std::fs::write(workspace_root.join("secret.rs"), "fn secret() {}").unwrap();
    std::fs::create_dir_all(workspace_root.join(".hidden")).unwrap();
    std::fs::write(
        workspace_root.join(".hidden/secret.html"),
        "<!doctype html><p>hidden</p>",
    )
    .unwrap();
    std::fs::write(
        workspace_root.join("temp/huge.html"),
        vec![b'a'; 4 * 1024 * 1024 + 16],
    )
    .unwrap();

    std::fs::create_dir_all(outside_root.join("child")).unwrap();
    std::fs::write(outside_root.join("parent_secret.css"), "body{color:red}").unwrap();
    std::fs::write(
        outside_root.join("child/standalone.html"),
        "<!doctype html><link rel=\"stylesheet\" href=\"./sibling.css\"><p>outside</p>",
    )
    .unwrap();
    std::fs::write(outside_root.join("child/sibling.css"), "body{color:blue}").unwrap();

    let state_dir = temp_fixture_dir("html-preview-state-");
    let controller = crate::HarnessController::new(state_dir.path().to_owned()).unwrap();
    assert!(
        controller
            .engines
            .set_test_backend(Arc::new(HtmlPreviewTestBackend {
                cwd: workspace_root.clone(),
            }))
            .is_ok()
    );
    let local_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let remote_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local_port = local_listener.local_addr().unwrap().port();
    let remote_port = remote_listener.local_addr().unwrap().port();

    controller.auth.set_desktop_running_for_test(true);
    controller.auth.set_desktop_port_for_test(local_port);
    let desktop_token = "desktop-html-preview-cookie-token";
    controller
        .auth
        .rotate_desktop_device(&controller.state_dir, elves_core::sha256_hex(desktop_token))
        .await
        .unwrap();

    let local_router = scoped_router(
        controller.clone(),
        RemoteAccessSettings {
            port: local_port,
            ..Default::default()
        },
        true,
    );
    let remote_router = scoped_router(
        controller.clone(),
        RemoteAccessSettings {
            enabled: true,
            port: remote_port,
            ..Default::default()
        },
        false,
    );
    let local_server = tokio::spawn(async move {
        axum::serve(
            local_listener,
            local_router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let remote_server = tokio::spawn(async move {
        axum::serve(
            remote_listener,
            remote_router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });

    let client = crate::tests::local_no_proxy_client();
    let local_base = format!("http://127.0.0.1:{local_port}");
    let remote_base = format!("http://127.0.0.1:{remote_port}");
    let desktop_cookie = format!("elves_desktop={desktop_token}");
    let remote_cookie = format!("{}=remote-token", crate::COOKIE_NAME);

    // 1. 仅桌面端声明 workspaceHtmlPreview；桌面首页与独立预览页 CSP 追加本机 frame-src，远程首页零放宽。
    let desktop_session: Value = client
        .get(format!("{local_base}/api/session"))
        .header(header::COOKIE, &desktop_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        desktop_session["capabilities"]["workspaceHtmlPreview"],
        true
    );

    for page in ["/", "/file-preview.html"] {
        let resp = client
            .get(format!("{local_base}{page}"))
            .header(header::COOKIE, &desktop_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::X_FRAME_OPTIONS], "DENY");
        let csp = resp.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        assert!(
            csp.contains(&format!("frame-src 'self' http://*.localhost:{local_port}")),
            "{page} CSP 缺少本机预览 frame-src: {csp}"
        );
    }

    let remote_index = client.get(format!("{remote_base}/")).send().await.unwrap();
    assert_eq!(remote_index.status(), StatusCode::OK);
    let remote_csp = remote_index.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    assert!(
        !remote_csp.contains(".localhost:"),
        "远程网页 CSP 不得放宽本机预览 frame-src: {remote_csp}"
    );

    // 2. 远程端口访问签发与预览路由一律 403。
    assert_eq!(
        client
            .post(format!("{remote_base}/api/workspace/html-preview-session"))
            .header(header::ORIGIN, &remote_base)
            .header(header::COOKIE, &remote_cookie)
            .json(&json!({"threadId": "thread-html", "path": "temp/演示.html"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .get(format!("{remote_base}/preview/any/temp/a.html"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 3. 本机桌面端签发工作区内 HTML 预览租约（含中文文件名）。
    let create_resp = client
        .post(format!("{local_base}/api/workspace/html-preview-session"))
        .header(header::ORIGIN, &local_base)
        .header(header::COOKIE, &desktop_cookie)
        .json(&json!({"threadId": "thread-html", "path": "temp/演示.html", "live":true}))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::OK);
    let created: Value = create_resp.json().await.unwrap();
    let lease_id = created["leaseId"].as_str().unwrap().to_owned();
    assert!(created["watchId"].is_string());
    let unchanged: Value = client
        .post(format!("{local_base}/api/workspace/html-preview-session"))
        .header(header::ORIGIN, &local_base)
        .header(header::COOKIE, &desktop_cookie)
        .json(
            &json!({"threadId":"thread-html", "path":"temp/演示.html", "live":true,
            "ifRevision":created["revision"], "leaseId":lease_id}),
        )
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unchanged["notModified"], true);
    assert_eq!(unchanged["watchId"], created["watchId"]);
    assert!(unchanged.get("url").is_none());
    let preview_url = reqwest::Url::parse(created["url"].as_str().unwrap()).unwrap();
    let preview_host = format!(
        "{}:{}",
        preview_url.host_str().unwrap(),
        preview_url.port().unwrap()
    );
    assert_eq!(created["outsideWorkspace"], false);
    assert!(parse_preview_host(&preview_host, local_port).is_some());
    assert_eq!(
        preview_url.path(),
        format!("/preview/{lease_id}/temp/%E6%BC%94%E7%A4%BA.html")
    );

    // 4. 主 Host 访问 /preview/* 必须被拒（403），杜绝同源嵌入。
    assert_eq!(
        client
            .get(format!("{local_base}{}", preview_url.path()))
            .header(header::COOKIE, &desktop_cookie)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 5. 隔离 Host 读取主 HTML 与跨目录相对静态资源（含查询参数忽略与标准 MIME 补齐）。
    let html_resp = client
        .get(format!("{local_base}{}?reload=1", preview_url.path()))
        .header(header::HOST, &preview_host)
        .send()
        .await
        .unwrap();
    assert_eq!(html_resp.status(), StatusCode::OK);
    assert_eq!(
        html_resp.headers()[header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    assert!(
        !html_resp.headers().contains_key(header::X_FRAME_OPTIONS),
        "隔离预览响应不得携带 X-Frame-Options: DENY"
    );
    assert!(!html_resp.headers().contains_key(header::SET_COOKIE));
    assert!(
        !html_resp
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
    );
    assert_eq!(html_resp.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        html_resp.headers()[header::X_CONTENT_TYPE_OPTIONS],
        "nosniff"
    );
    assert_eq!(html_resp.headers()[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(
        html_resp.headers()["cross-origin-resource-policy"],
        "same-origin"
    );
    assert_eq!(
        html_resp.headers()["cross-origin-opener-policy"],
        "same-origin"
    );
    let preview_csp = html_resp.headers()[header::CONTENT_SECURITY_POLICY]
        .to_str()
        .unwrap();
    for expected in [
        "sandbox allow-scripts allow-same-origin allow-forms",
        "connect-src 'self'",
        "frame-src 'none'",
        "worker-src 'none'",
        "form-action 'none'",
        &format!("frame-ancestors http://127.0.0.1:{local_port}"),
    ] {
        assert!(
            preview_csp.contains(expected),
            "预览 CSP 缺少 {expected}: {preview_csp}"
        );
    }
    for forbidden in ["allow-modals", "allow-top-navigation", "allow-downloads"] {
        assert!(
            !preview_csp.contains(forbidden),
            "预览 CSP 不得包含 {forbidden}: {preview_csp}"
        );
    }

    for (asset, expected_mime) in [
        ("assets/theme.css?v=2", "text/css; charset=utf-8"),
        ("assets/app.mjs", "application/javascript; charset=utf-8"),
        ("assets/data.json", "application/json; charset=utf-8"),
        ("assets/font.woff2", "font/woff2"),
        ("assets/mod.wasm", "application/wasm"),
    ] {
        let resp = client
            .get(format!("{local_base}/preview/{lease_id}/{asset}"))
            .header(header::HOST, &preview_host)
            .header(header::ORIGIN, format!("http://{preview_host}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "asset={asset}");
        assert_eq!(
            resp.headers()[header::CONTENT_TYPE],
            expected_mime,
            "asset={asset}"
        );
    }

    // 6. 隔离 Host 严禁访问工作区接口、主站页面、伪造来源或越权资源。
    for forbidden_path in ["/", "/api/session", "/file-preview.html"] {
        assert_eq!(
            client
                .get(format!("{local_base}{forbidden_path}"))
                .header(header::HOST, &preview_host)
                .header(header::COOKIE, &desktop_cookie)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "隔离 Host 不得访问 {forbidden_path}"
        );
    }
    assert_eq!(
        client
            .post(format!("{local_base}/preview/{lease_id}/assets/data.json"))
            .header(header::HOST, &preview_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    assert_eq!(
        client
            .get(format!("{local_base}/preview/{lease_id}/assets/data.json"))
            .header(header::HOST, &preview_host)
            .header(header::ORIGIN, "http://evil.example")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let wrong_host = format!("elves-preview-{}.localhost:{local_port}", "f".repeat(40));
    assert_eq!(
        client
            .get(format!("{local_base}/preview/{lease_id}/assets/data.json"))
            .header(header::HOST, &wrong_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    for forbidden_asset in [".git/config", ".env", "secret.rs", "temp/%2e%2e/secret.rs"] {
        assert_eq!(
            client
                .get(format!("{local_base}/preview/{lease_id}/{forbidden_asset}"))
                .header(header::HOST, &preview_host)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN,
            "敏感资源必须拦截: {forbidden_asset}"
        );
    }

    // 7. 超过 4 MiB 的 HTML 返回 413；位于隐藏目录的 HTML 在签发期即返回 403。
    assert_eq!(
        client
            .post(format!("{local_base}/api/workspace/html-preview-session"))
            .header(header::ORIGIN, &local_base)
            .header(header::COOKIE, &desktop_cookie)
            .json(&json!({"threadId": "thread-html", "path": "temp/huge.html"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::PAYLOAD_TOO_LARGE
    );
    assert_eq!(
        client
            .post(format!("{local_base}/api/workspace/html-preview-session"))
            .header(header::ORIGIN, &local_base)
            .header(header::COOKIE, &desktop_cookie)
            .json(&json!({"threadId": "thread-html", "path": ".hidden/secret.html"}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .head(format!("{local_base}/preview/{lease_id}/assets/data.json"))
            .header(header::HOST, &preview_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 8. 工作区外本机 HTML 仅开放同目录资源，不能向上越界读取父目录文件。
    let outside_html =
        elves_core::strip_verbatim_prefix(&outside_root.join("child/standalone.html"), false)
            .to_string_lossy()
            .replace('\\', "/");
    let outside_resp: Value = client
        .post(format!("{local_base}/api/workspace/html-preview-session"))
        .header(header::ORIGIN, &local_base)
        .header(header::COOKIE, &desktop_cookie)
        .json(&json!({"threadId": "thread-html", "path": outside_html}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(outside_resp["ok"], true);
    assert_eq!(outside_resp["outsideWorkspace"], true);
    assert_eq!(outside_resp["path"], "standalone.html");
    let outside_lease = outside_resp["leaseId"].as_str().unwrap();
    let outside_url = reqwest::Url::parse(outside_resp["url"].as_str().unwrap()).unwrap();
    let outside_host = format!(
        "{}:{}",
        outside_url.host_str().unwrap(),
        outside_url.port().unwrap()
    );
    assert_ne!(outside_host, preview_host, "不同物理根必须隔离为不同来源");
    assert_eq!(
        client
            .get(format!("{local_base}/preview/{outside_lease}/sibling.css"))
            .header(header::HOST, &outside_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!(
                "{local_base}/preview/{outside_lease}/parent_secret.css"
            ))
            .header(header::HOST, &outside_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    // 9. 同文件多窗口签发各自独立的 lease_id（共享同工作区 origin_id），撤销其一不影响另一个。
    let second_resp: Value = client
        .post(format!("{local_base}/api/workspace/html-preview-session"))
        .header(header::ORIGIN, &local_base)
        .header(header::COOKIE, &desktop_cookie)
        .json(&json!({"threadId": "thread-html", "path": "temp/演示.html"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let second_lease = second_resp["leaseId"].as_str().unwrap().to_owned();
    assert_ne!(second_lease, lease_id, "同文件多实例须分配独立租约");
    assert_eq!(
        second_resp["origin"], created["origin"],
        "同工作区应保持同一隔离源"
    );

    let del_resp = client
        .delete(format!(
            "{local_base}/api/workspace/html-preview-session/{lease_id}"
        ))
        .header(header::ORIGIN, &local_base)
        .header(header::COOKIE, &desktop_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), StatusCode::OK);
    assert_eq!(
        client
            .get(format!("{local_base}{}", preview_url.path()))
            .header(header::HOST, &preview_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!(
                "{local_base}/preview/{second_lease}/assets/theme.css"
            ))
            .header(header::HOST, &preview_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK,
        "撤销其中一个租约不得影响同文件另一打开实例"
    );

    // 5a. 主 HTML 响应自动注入同隔离源只读查找桥接脚本与样式（保持 <!doctype html> 首位不变），虚拟桥接资源严格复用租约与 CSP 边界。
    let html_body_text = html_resp.text().await.unwrap();
    assert!(
        html_body_text.starts_with("<!doctype html>"),
        "注入查找桥接不得破坏 HTML 首部 DOCTYPE: {html_body_text}"
    );
    assert!(
        html_body_text.contains(&format!(
            "/preview/{lease_id}/__elves_internal_preview_finder__.js"
        )),
        "主 HTML 响应须自动挂载同源查找桥接脚本: {html_body_text}"
    );
    assert!(
        html_body_text.contains(&format!(
            "/preview/{lease_id}/__elves_internal_preview_finder__.css"
        )),
        "主 HTML 响应须自动挂载同源查找高亮样式: {html_body_text}"
    );
    for (finder_asset, finder_mime) in [
        (
            "__elves_internal_preview_finder__.js",
            "application/javascript; charset=utf-8",
        ),
        (
            "__elves_internal_preview_finder__.css",
            "text/css; charset=utf-8",
        ),
    ] {
        let f_resp = client
            .get(format!(
                "{local_base}/preview/{second_lease}/{finder_asset}"
            ))
            .header(header::HOST, &preview_host)
            .send()
            .await
            .unwrap();
        assert_eq!(f_resp.status(), StatusCode::OK, "finder={finder_asset}");
        assert_eq!(
            f_resp.headers()[header::CONTENT_TYPE],
            finder_mime,
            "finder={finder_asset}"
        );
    }

    // 10. 轮换桌面授权 Cookie 后，尚未显式撤销的旧租约立即可感知授权失效（401）。
    controller
        .auth
        .rotate_desktop_device(
            &controller.state_dir,
            elves_core::sha256_hex("rotated-desktop-token"),
        )
        .await
        .unwrap();
    assert_eq!(
        client
            .get(format!("{local_base}/preview/{outside_lease}/sibling.css"))
            .header(header::HOST, &outside_host)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    local_server.abort();
    remote_server.abort();
}

#[test]
fn inject_finder_into_html_preserves_doctype_and_inserts_before_closing_body() {
    let raw = b"<!DOCTYPE html><html><head><title>T</title></head><body><h1>Hi</h1></BODY></html>"
        .to_vec();
    let injected = String::from_utf8(html_preview_finder::inject_finder_into_html_bytes(
        raw,
        "lease-abc",
    ))
    .unwrap();
    assert!(injected.starts_with("<!DOCTYPE html>"));
    let marker_pos = injected
        .find("__elves_internal_preview_finder__.js")
        .unwrap();
    let body_close_pos = injected.find("</BODY>").unwrap();
    assert!(
        marker_pos < body_close_pos,
        "查找桥接脚本应插入在结束 </body> 之前: {injected}"
    );
    let twice = String::from_utf8(html_preview_finder::inject_finder_into_html_bytes(
        injected.clone().into_bytes(),
        "lease-abc",
    ))
    .unwrap();
    assert_eq!(twice, injected, "重复注入须保持幂等");
}
