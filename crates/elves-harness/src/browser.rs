use super::*;
use std::net::IpAddr;
use std::sync::Weak;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const HOST_GUARD_CACHE_TTL: Duration = Duration::from_secs(5);

struct HostGuardCache {
    loaded_at: Instant,
    state_dir: PathBuf,
    configured_desktop_port: u16,
    host_ips: Arc<[IpAddr]>,
}

pub(super) struct Registry {
    all: Arc<Semaphore>,
    devices: std::sync::Mutex<HashMap<String, Weak<Semaphore>>>,
    host_guard_cache: std::sync::Mutex<Option<HostGuardCache>>,
}

struct Slots {
    _all: OwnedSemaphorePermit,
    _device: OwnedSemaphorePermit,
}

impl Registry {
    pub(super) fn new() -> Self {
        Self {
            all: Arc::new(Semaphore::new(128)),
            devices: std::sync::Mutex::new(HashMap::new()),
            host_guard_cache: std::sync::Mutex::new(None),
        }
    }

    /// 缓存宿主机网卡 IP 与配置的本机桌面端口（TTL 5 秒）：
    /// Android 内置浏览器单页并发建立 10～32 条 WebSocket 隧道流时复用内存快照，避免重复读盘与高频调用 `GetAdaptersAddresses`。
    async fn host_guard_snapshot(&self, state_dir: &std::path::Path) -> (u16, Arc<[IpAddr]>) {
        if let Some(cached) = self
            .host_guard_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|entry| {
                entry.loaded_at.elapsed() < HOST_GUARD_CACHE_TTL && entry.state_dir == state_dir
            })
        {
            return (cached.configured_desktop_port, Arc::clone(&cached.host_ips));
        }
        let dir_for_load = state_dir.to_path_buf();
        let (configured_desktop_port, host_ips) = tokio::task::spawn_blocking(move || {
            let configured_port =
                crate::settings::SettingsStore::new(dir_for_load.join("settings.json"))
                    .load_or_last_good()
                    .ok()
                    .map_or(0, |s| s.harness.desktop_port);
            let ips: Arc<[IpAddr]> = collect_local_interface_ips().into();
            (configured_port, ips)
        })
        .await
        .unwrap_or_else(|_| (0, Arc::from([])));
        *self
            .host_guard_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(HostGuardCache {
            loaded_at: Instant::now(),
            state_dir: state_dir.to_path_buf(),
            configured_desktop_port,
            host_ips: Arc::clone(&host_ips),
        });
        (configured_desktop_port, host_ips)
    }

    async fn acquire(&self, device: &str) -> Result<Slots, ApiError> {
        let limit = {
            let mut devices = self.devices.lock().unwrap_or_else(|e| e.into_inner());
            devices.retain(|_, value| value.strong_count() > 0);
            devices
                .get(device)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| {
                    let limit = Arc::new(Semaphore::new(32));
                    devices.insert(device.to_string(), Arc::downgrade(&limit));
                    limit
                })
        };
        let all = tokio::time::timeout(Duration::from_secs(20), self.all.clone().acquire_owned())
            .await
            .map_err(|_| ApiError::new(429, "浏览器连接排队超时"))?
            .map_err(|_| ApiError::new(429, "浏览器连接数已满"))?;
        let device = tokio::time::timeout(Duration::from_secs(20), limit.acquire_owned())
            .await
            .map_err(|_| ApiError::new(429, "浏览器连接排队超时"))?
            .map_err(|_| ApiError::new(429, "浏览器连接数已满"))?;
        Ok(Slots {
            _device: device,
            _all: all,
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    host: String,
    port: u16,
}

const STATIC_FORBIDDEN_LOOPBACK_PORTS: &[u16] = &[
    elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT,
    45222,
    elves_core::settings::PRODUCTION_DESKTOP_PORT,
    elves_core::debug_baseline::DEBUG_REMOTE_PORT,
    elves_core::debug_baseline::DEBUG_DESKTOP_PORT,
];

fn normalize_ip_addr(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        v4 => v4,
    }
}

/// 拦截多播、未指定地址、测试保留回环地址 `127.0.0.2` 以及云元数据/链路本地地址（`169.254.0.0/16`、`fe80::/10`、`fd00:ec2::254`）。
fn is_forbidden_tunnel_ip(raw_ip: IpAddr) -> bool {
    let ip = normalize_ip_addr(raw_ip);
    if ip.is_multicast() || ip.is_unspecified() {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => v4 == std::net::Ipv4Addr::new(127, 0, 0, 2) || v4.is_link_local(),
        IpAddr::V6(v6) => {
            v6.is_unicast_link_local() || v6.segments() == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
        }
    }
}

/// 拦截回环与宿主机本机接口簇上的 Elves 特权服务端口（本地协议代理 `45221`、本机桌面与远程管理端口），
/// 防止远程设备借浏览器原始 TCP 隧道穿透回环或局域网代理信任边界免鉴权调用本地协议代理或本机入口。
fn is_forbidden_loopback_port(port: u16, dynamic_ports: &[u16]) -> bool {
    STATIC_FORBIDDEN_LOOPBACK_PORTS.contains(&port)
        || dynamic_ports.iter().any(|&p| p != 0 && p == port)
}

/// 判断地址是否属于 RFC1918 私网、CGNAT（100.64.0.0/10）或 IPv6 ULA（fc00::/7），用于联防局域网代理端口 `45221`。
fn is_private_or_cgnat_or_ula(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            v4.is_private() || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        }
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// 枚举当前宿主机所有网卡 IP 并归一化（含 IPv4-mapped IPv6），避免开启局域网代理监听 `0.0.0.0:45221` 时
/// 借宿主机 LAN IP 绕过回环端口检查。
fn collect_local_interface_ips() -> Vec<IpAddr> {
    let mut ips = Vec::new();
    if let Ok(interfaces) = if_addrs::get_if_addrs() {
        for iface in interfaces {
            let normalized = normalize_ip_addr(iface.ip());
            if !ips.contains(&normalized) {
                ips.push(normalized);
            }
        }
    }
    ips
}

fn validate_tunnel_ip_and_port(
    raw_ip: IpAddr,
    port: u16,
    dynamic_ports: &[u16],
    host_ips: &[IpAddr],
) -> Result<(), ApiError> {
    let ip = normalize_ip_addr(raw_ip);
    if is_forbidden_tunnel_ip(ip) {
        return Err(ApiError::new(403, "浏览器隧道不允许连接受保护的目标地址"));
    }
    let is_local_host_ip = ip.is_loopback() || host_ips.contains(&ip);
    if is_local_host_ip && is_forbidden_loopback_port(port, dynamic_ports) {
        return Err(ApiError::new(
            403,
            "浏览器隧道不允许连接 Elves 内部服务端口",
        ));
    }
    // 统一封禁默认本地协议代理端口 45221 在回环、宿主机接口及私网/CGNAT/ULA 地址段的隧道直连，
    // 阻断开启 lan_proxy 后经本机 LAN IP 或内网侧向盗刷本地协议代理。
    if port == elves_core::protocol_proxy::DEFAULT_PROTOCOL_PROXY_PORT
        && (is_local_host_ip || is_private_or_cgnat_or_ula(ip))
    {
        return Err(ApiError::new(
            403,
            "浏览器隧道不允许连接 Elves 内部服务端口",
        ));
    }
    Ok(())
}

fn validate_resolved_tunnel_addr(
    addr: SocketAddr,
    dynamic_ports: &[u16],
    host_ips: &[IpAddr],
) -> Result<(), ApiError> {
    validate_tunnel_ip_and_port(addr.ip(), addr.port(), dynamic_ports, host_ips)
}

impl Target {
    #[cfg(test)]
    fn parse(text: &str) -> Result<Self, ApiError> {
        Self::parse_with_forbidden_ports(text, &[], &[])
    }

    fn parse_with_forbidden_ports(
        text: &str,
        dynamic_ports: &[u16],
        host_ips: &[IpAddr],
    ) -> Result<Self, ApiError> {
        let invalid = || ApiError::new(400, "浏览器目标地址无效");
        if text.len() > 1024 {
            return Err(invalid());
        }
        let mut target: Self = serde_json::from_str(text).map_err(|_| invalid())?;
        target.host = target.host.trim_end_matches('.').to_ascii_lowercase();
        if target.port == 0 || target.host.is_empty() || target.host.len() > 253 {
            return Err(invalid());
        }
        if let Ok(address) = target.host.parse::<IpAddr>() {
            let address = normalize_ip_addr(address);
            validate_tunnel_ip_and_port(address, target.port, dynamic_ports, host_ips)?;
            target.host = address.to_string();
        } else if !target.host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        }) {
            return Err(invalid());
        }
        if target.host == "localhost" || target.host.ends_with(".localhost") {
            validate_tunnel_ip_and_port(
                IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                target.port,
                dynamic_ports,
                host_ips,
            )?;
            target.host = "127.0.0.1".into();
        }
        Ok(target)
    }
}

pub(super) async fn tunnel(
    State(state): State<WebState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let device = authorized(&state, &headers).await?;
    let authorization = state.authorization(device.clone(), Some("browserTunnel"));
    authorization.check().await.map_err(authorization_error)?;
    let tunnels = state.controller.workspace.browser_tunnels();
    let slots = tunnels.acquire(&device.id).await?;
    let (configured_desktop_port, host_ips) = tunnels
        .host_guard_snapshot(&state.controller.state_dir)
        .await;
    let dynamic_forbidden_ports = [
        state.settings.port,
        state.controller.auth.desktop_port(),
        configured_desktop_port,
    ];
    Ok(upgrade
        .max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |mut socket| async move {
            let _slots = slots;
            // Dropping either branch closes pending DNS, TCP, and backpressured writes.
            let result = tokio::select! {
                result = transfer(&mut socket, &authorization, &dynamic_forbidden_ports, &host_ips) => result,
                error = authorization_lost(&authorization) => Err(error),
            };
            if let Err(error) = result {
                let response =
                    json!({"ok":false,"code":error.status_code(),"message":error.message});
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    socket.send(WebSocketMessage::Text(response.to_string().into())),
                )
                .await;
            }
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                socket.send(WebSocketMessage::Close(Some(CloseFrame {
                    code: 1000,
                    reason: "".into(),
                }))),
            )
            .await;
        })
        .into_response())
}

/// OPT-053：浏览器端口隧道仅在鉴权/连接生命周期事件或通道滞后/关闭时立即复查授权，
/// 忽略高频普通流式帧以避免每帧克隆事件并唤醒 `authorization.check()`。
fn should_recheck_authorization(
    received: &Result<Arc<Value>, tokio::sync::broadcast::error::RecvError>,
) -> bool {
    match received {
        Ok(event) => matches!(
            event["method"].as_str(),
            Some(
                "remote/authorizationChanged"
                    | "remote/unauthorized"
                    | "remote/disconnected"
                    | "remote/settingsChanged"
                    | "remote/channelsChanged"
            )
        ),
        Err(
            tokio::sync::broadcast::error::RecvError::Lagged(_)
            | tokio::sync::broadcast::error::RecvError::Closed,
        ) => true,
    }
}

async fn authorization_lost(authorization: &HarnessAuthorization) -> ApiError {
    authorization_lost_with_checker(
        authorization.controller.tunnel.subscribe_events(),
        Duration::from_secs(1),
        || async { authorization.check().await.map_err(authorization_error) },
    )
    .await
}

async fn authorization_lost_with_checker<F, Fut>(
    mut events: tokio::sync::broadcast::Receiver<Arc<Value>>,
    poll_interval: Duration,
    mut check: F,
) -> ApiError
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), ApiError>>,
{
    let mut interval = tokio::time::interval(poll_interval);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut events_closed = false;
    loop {
        let should_check = tokio::select! {
            _ = interval.tick() => true,
            received = events.recv(), if !events_closed => {
                if matches!(received, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    events_closed = true;
                }
                should_recheck_authorization(&received)
            }
        };
        if !should_check {
            continue;
        }
        if let Err(error) = check().await {
            return error;
        }
    }
}

async fn transfer(
    socket: &mut WebSocket,
    authorization: &HarnessAuthorization,
    dynamic_forbidden_ports: &[u16],
    host_ips: &[IpAddr],
) -> Result<(), ApiError> {
    let first = tokio::time::timeout(Duration::from_secs(10), socket.recv())
        .await
        .map_err(|_| ApiError::new(408, "浏览器连接请求超时"))?
        .ok_or_else(|| ApiError::new(400, "缺少浏览器目标地址"))?
        .map_err(|_| ApiError::new(400, "浏览器连接已关闭"))?;
    let WebSocketMessage::Text(text) = first else {
        return Err(ApiError::new(400, "浏览器连接首帧必须为目标地址"));
    };
    let target = Target::parse_with_forbidden_ports(&text, dynamic_forbidden_ports, host_ips)?;
    authorization.check().await.map_err(authorization_error)?;
    // 先解析 DNS 并校验全部候选 SocketAddr 未指向受保护回环/宿主机本机接口端口、私网代理端口或链路本地元数据地址，再连接已核验地址以免疫 DNS Rebinding。
    let resolved_addrs: Vec<SocketAddr> = tokio::time::timeout(
        Duration::from_secs(10),
        tokio::net::lookup_host((target.host.as_str(), target.port)),
    )
    .await
    .map_err(|_| ApiError::new(504, "电脑解析目标地址超时"))?
    .map_err(|_| ApiError::new(502, "电脑无法解析目标地址"))?
    .collect();
    if resolved_addrs.is_empty() {
        return Err(ApiError::new(502, "电脑无法解析目标地址"));
    }
    for addr in &resolved_addrs {
        validate_resolved_tunnel_addr(*addr, dynamic_forbidden_ports, host_ips)?;
    }
    let mut tcp_opt = None;
    for addr in resolved_addrs {
        match tokio::time::timeout(Duration::from_secs(15), TcpStream::connect(addr)).await {
            Ok(Ok(stream)) => {
                tcp_opt = Some(stream);
                break;
            }
            Ok(Err(_)) => continue,
            Err(_) => return Err(ApiError::new(504, "电脑连接目标地址超时")),
        }
    }
    let mut tcp = tcp_opt.ok_or_else(|| ApiError::new(502, "电脑无法连接目标地址"))?;
    let _ = tcp.set_nodelay(true);
    authorization.check().await.map_err(authorization_error)?;
    send(socket, WebSocketMessage::Text(r#"{"ok":true}"#.into())).await?;
    use futures_util::StreamExt;
    let (mut outgoing, mut incoming) = socket.split();
    let (sender, mut receiver) = tokio::sync::mpsc::channel::<WebSocketMessage>(32);
    let (mut tcp_read, mut tcp_write) = tcp.split();
    let upload_write_closed = Arc::new(AtomicBool::new(false));
    // Independent pumps are necessary when both peers write more than a TCP window.
    let download_sender = sender.clone();
    let download = async move {
        let mut buffer = [0u8; 32768];
        loop {
            let count = tcp_read
                .read(&mut buffer)
                .await
                .map_err(|_| ApiError::new(502, "目标连接中断"))?;
            if count == 0 {
                return Ok(());
            }
            tokio::time::timeout(
                Duration::from_secs(30),
                download_sender.send(WebSocketMessage::Binary(buffer[..count].to_vec().into())),
            )
            .await
            .map_err(|_| ApiError::new(504, "浏览器接收超时"))?
            .map_err(|_| ApiError::new(502, "浏览器连接中断"))?;
        }
    };
    let upload_sender = sender.clone();
    let upload_write_closed_for_pump = upload_write_closed.clone();
    let upload = async move {
        let mut write_closed = false;
        loop {
            match incoming.next().await {
                None | Some(Ok(WebSocketMessage::Close(_))) => return Ok(()),
                Some(Ok(WebSocketMessage::Binary(bytes))) if !write_closed => {
                    tokio::time::timeout(Duration::from_secs(30), tcp_write.write_all(&bytes))
                        .await
                        .map_err(|_| ApiError::new(504, "目标写入超时"))?
                        .map_err(|_| ApiError::new(502, "目标连接中断"))?;
                }
                Some(Ok(WebSocketMessage::Text(text)))
                    if !write_closed
                        && serde_json::from_str::<Value>(&text).ok()
                            == Some(json!({"eof":true})) =>
                {
                    tcp_write
                        .shutdown()
                        .await
                        .map_err(|_| ApiError::new(502, "目标连接中断"))?;
                    upload_write_closed_for_pump.store(true, Ordering::SeqCst);
                    write_closed = true;
                }
                Some(Ok(WebSocketMessage::Ping(bytes))) => {
                    tokio::time::timeout(
                        Duration::from_secs(30),
                        upload_sender.send(WebSocketMessage::Pong(bytes)),
                    )
                    .await
                    .map_err(|_| ApiError::new(504, "浏览器接收超时"))?
                    .map_err(|_| ApiError::new(502, "浏览器连接中断"))?;
                }
                Some(Ok(WebSocketMessage::Pong(_))) => {}
                _ => return Err(ApiError::new(400, "浏览器数据帧无效")),
            }
        }
    };
    let write = async {
        while let Some(message) = receiver.recv().await {
            outgoing
                .send(message)
                .await
                .map_err(|_| ApiError::new(502, "浏览器连接中断"))?;
        }
        Ok(())
    };
    let shutdown_sender = sender.clone();
    drop(sender);
    let mut download = Box::pin(download);
    let mut upload = Box::pin(upload);
    let mut write = Box::pin(write);
    let selected = tokio::select! {
        result = &mut upload => ("upload", result),
        result = &mut download => ("download", result),
        result = &mut write => ("write", result),
    };
    let (branch, result) = selected;
    match branch {
        "write" => {
            drop(download);
            drop(upload);
            drop(shutdown_sender);
            result
        }
        "upload" | "download" => {
            if branch == "download" && !upload_write_closed.load(Ordering::SeqCst) {
                let wait = tokio::time::sleep(Duration::from_secs(2));
                tokio::pin!(wait);
                tokio::select! {
                    _ = &mut wait => {},
                    upload_result = &mut upload => {
                        if let Err(error) = upload_result {
                            return Err(error);
                        }
                    }
                    write_result = &mut write => {
                        return write_result;
                    }
                }
            }
            drop(download);
            drop(upload);
            drop(shutdown_sender);
            let flushed = tokio::time::timeout(Duration::from_secs(2), write)
                .await
                .map_err(|_| ApiError::new(504, "浏览器响应刷新超时"))?;
            result.and(flushed)
        }
        _ => unreachable!(),
    }
}

async fn send(socket: &mut WebSocket, message: WebSocketMessage) -> Result<(), ApiError> {
    tokio::time::timeout(Duration::from_secs(30), socket.send(message))
        .await
        .map_err(|_| ApiError::new(504, "浏览器接收超时"))?
        .map_err(|_| ApiError::new(502, "浏览器连接中断"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use elves_core::{now_ms, sha256_hex};
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    struct NoNative;
    #[async_trait]
    impl TestRemoteBackend for NoNative {
        async fn call(&self, _: &str, _: Value) -> anyhow::Result<Value> {
            anyhow::bail!("browser tunnel must not call Codex");
        }
    }

    async fn fixture() -> (
        tempfile::TempDir,
        Arc<HarnessController>,
        String,
        tokio::task::JoinHandle<()>,
    ) {
        let directory = tempfile::tempdir().unwrap();
        crate::tests::install_test_access_key(directory.path());
        let controller = HarnessController::with_test_backend(
            Arc::new(NoNative),
            directory.path().to_path_buf(),
        )
        .unwrap();
        controller.publish_access_policy(&RemoteAccessSettings {
            enabled: true,
            read_only: false,
            ..RemoteAccessSettings::default()
        });
        controller.tunnel.set_running(true);
        {
            let mut auth = controller.auth.lock_state().await;
            let key_id = auth.access_key.as_ref().unwrap().id.clone();
            auth.devices.push(Device {
                id: "browser-device".into(),
                name: "browser fixture".into(),
                token_hash: sha256_hex("browser-cookie"),
                client_id_hash: String::new(),
                created_at_ms: now_ms(),
                expires_at_ms: now_ms() + 120_000,
                last_seen_at_ms: now_ms(),
                key_id,
                public_origin: None,
            });
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/api/browser/tunnel", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/api/browser/tunnel", get(tunnel))
            .with_state(WebState {
                desktop: false,
                controller: controller.clone(),
                settings: RemoteAccessSettings::default(),
            });
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        (directory, controller, url, server)
    }

    fn request(
        url: &str,
        authenticated: bool,
    ) -> tokio_tungstenite::tungstenite::http::Request<()> {
        let mut request = url.into_client_request().unwrap();
        if authenticated {
            request
                .headers_mut()
                .insert("cookie", "elves_device=browser-cookie".parse().unwrap());
        }
        request
    }

    #[tokio::test]
    async fn rejects_anonymous_and_read_only_before_upgrade() {
        let (_directory, controller, url, server) = fixture().await;
        for (authenticated, expected) in [(false, 401), (true, 403)] {
            if authenticated {
                controller.publish_access_policy(&RemoteAccessSettings {
                    enabled: true,
                    read_only: true,
                    ..RemoteAccessSettings::default()
                });
            }
            let error = tokio_tungstenite::connect_async(request(&url, authenticated))
                .await
                .unwrap_err();
            match error {
                tokio_tungstenite::tungstenite::Error::Http(response) => {
                    assert_eq!(response.status().as_u16(), expected)
                }
                other => panic!("{other:?}"),
            }
        }
        server.abort();
    }

    #[test]
    fn validates_targets_without_resolving_dns() {
        for target in [
            json!({"host":"http://localhost","port":80}),
            json!({"host":"user@localhost","port":80}),
            json!({"host":"127.0.0.2","port":80}),
            json!({"host":"::ffff:127.0.0.2","port":80}),
            json!({"host":"0.0.0.0","port":80}),
            json!({"host":"224.0.0.1","port":80}),
            json!({"host":"localhost","port":0}),
            json!({"host":"localhost","port":65536}),
            json!({"host":"a..test","port":80}),
            json!({"host":"localhost","port":80,"cookie":"bad"}),
        ] {
            assert!(Target::parse(&target.to_string()).is_err(), "{target}");
        }
        assert_eq!(
            Target::parse(r#"{"host":"app.localhost","port":4399}"#)
                .unwrap()
                .host,
            "127.0.0.1"
        );
        assert_eq!(
            Target::parse(r#"{"host":"service.example.test","port":443}"#)
                .unwrap()
                .port,
            443
        );
        assert_eq!(
            Target::parse(r#"{"host":"::1","port":80}"#).unwrap().host,
            "::1"
        );
    }

    #[tokio::test]
    async fn connection_limits_are_per_device_and_global_and_released() {
        let registry = Registry::new();
        let mut slots = Vec::new();
        for device in ["a", "b", "c", "d"] {
            for _ in 0..32 {
                slots.push(registry.acquire(device).await.unwrap());
            }
        }
        assert_eq!(registry.all.available_permits(), 0);
        let waiting = tokio::time::timeout(Duration::from_millis(25), registry.acquire("e")).await;
        assert!(waiting.is_err());
        slots.pop();
        assert!(registry.acquire("e").await.is_ok());
        drop(slots);
        assert_eq!(registry.all.available_permits(), 128);
    }

    #[tokio::test]
    async fn transfers_large_full_duplex_binary_streams_and_half_close() {
        let (_directory, _controller, url, server) = fixture().await;
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = target.local_addr().unwrap().port();
        let upload = (0..2 * 1024 * 1024)
            .map(|i| (i % 251) as u8)
            .collect::<Vec<_>>();
        let download = (0..3 * 1024 * 1024)
            .map(|i| (i % 193) as u8)
            .collect::<Vec<_>>();
        let expected_upload = upload.clone();
        let expected_download = download.clone();
        let peer = tokio::spawn(async move {
            let (mut connection, _) = target.accept().await.unwrap();
            let (mut reader, mut writer) = connection.split();
            let receive = async {
                let mut bytes = Vec::new();
                reader.read_to_end(&mut bytes).await.unwrap();
                assert_eq!(bytes, expected_upload);
            };
            let transmit = async {
                writer.write_all(&download).await.unwrap();
                writer.shutdown().await.unwrap();
            };
            tokio::join!(receive, transmit);
        });
        let (mut socket, _) = tokio_tungstenite::connect_async(request(&url, true))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({"host":"localhost","port":port}).to_string().into(),
            ))
            .await
            .unwrap();
        assert_eq!(
            socket.next().await.unwrap().unwrap().into_text().unwrap(),
            r#"{"ok":true}"#
        );
        socket
            .send(Message::Ping(vec![7, 8, 9].into()))
            .await
            .unwrap();
        let mut early_download = Vec::new();
        loop {
            match socket.next().await.unwrap().unwrap() {
                Message::Pong(bytes) => {
                    assert_eq!(bytes.as_ref(), &[7u8, 8, 9]);
                    break;
                }
                Message::Binary(bytes) => early_download.extend_from_slice(&bytes),
                other => panic!("unexpected frame before pong: {other:?}"),
            }
        }
        let (mut sink, mut stream) = socket.split();
        let send = async {
            for chunk in upload.chunks(32768) {
                sink.send(Message::Binary(chunk.to_vec().into()))
                    .await
                    .unwrap();
            }
            sink.send(Message::Text(r#"{"eof":true}"#.into()))
                .await
                .unwrap();
        };
        let receive = async {
            let mut received = early_download;
            while let Some(frame) = stream.next().await {
                match frame.unwrap() {
                    Message::Binary(bytes) => received.extend_from_slice(&bytes),
                    Message::Pong(_) => {}
                    Message::Close(_) => break,
                    other => panic!("unexpected frame {other:?}"),
                }
            }
            assert_eq!(received, expected_download);
        };
        tokio::time::timeout(Duration::from_secs(15), async {
            tokio::join!(send, receive);
            peer.await.unwrap();
        })
        .await
        .unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn flushes_http_response_before_clean_close() {
        let (_directory, _controller, url, server) = fixture().await;
        let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = target.local_addr().unwrap().port();
        let request_bytes =
            b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".to_vec();
        let expected_request = request_bytes.clone();
        let response =
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nHELLO".to_vec();
        let expected_response = response.clone();
        let peer = tokio::spawn(async move {
            let (mut connection, _) = target.accept().await.unwrap();
            let mut received_request = Vec::new();
            connection.read_to_end(&mut received_request).await.unwrap();
            assert_eq!(received_request, expected_request);
            connection.write_all(&response).await.unwrap();
            connection.shutdown().await.unwrap();
        });
        let (mut socket, _) = tokio_tungstenite::connect_async(request(&url, true))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({"host":"localhost","port":port}).to_string().into(),
            ))
            .await
            .unwrap();
        assert_eq!(
            socket.next().await.unwrap().unwrap().into_text().unwrap(),
            r#"{"ok":true}"#
        );
        socket
            .send(Message::Binary(request_bytes.clone().into()))
            .await
            .unwrap();
        socket
            .send(Message::Text(r#"{"eof":true}"#.into()))
            .await
            .unwrap();
        let received = tokio::time::timeout(Duration::from_secs(10), async {
            let mut received = Vec::new();
            loop {
                match socket.next().await.unwrap().unwrap() {
                    Message::Binary(bytes) => received.extend_from_slice(&bytes),
                    Message::Close(Some(frame)) => {
                        assert_eq!(frame.code, tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal);
                        break received;
                    }
                    Message::Pong(_) => {}
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(received, expected_response);
        peer.await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn revocation_read_only_and_service_stop_close_existing_tcp() {
        for change in ["revoke", "readonly", "stop"] {
            let (_directory, controller, url, server) = fixture().await;
            let target = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = target.local_addr().unwrap().port();
            let (mut socket, _) = tokio_tungstenite::connect_async(request(&url, true))
                .await
                .unwrap();
            socket
                .send(Message::Text(
                    json!({"host":"localhost","port":port}).to_string().into(),
                ))
                .await
                .unwrap();
            let (mut connection, _) = target.accept().await.unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap().into_text().unwrap(),
                r#"{"ok":true}"#
            );
            match change {
                "revoke" => controller.auth.lock_state().await.devices.clear(),
                "readonly" => controller.publish_access_policy(&RemoteAccessSettings {
                    enabled: true,
                    read_only: true,
                    ..RemoteAccessSettings::default()
                }),
                _ => controller.tunnel.set_running(false),
            }
            controller.publish_event(json!({"method":"remote/authorizationChanged"}));
            let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let error: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(error["ok"], false);
            let mut byte = [0u8; 1];
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(3), connection.read(&mut byte))
                    .await
                    .unwrap()
                    .unwrap(),
                0
            );
            server.abort();
        }
    }

    #[tokio::test]
    async fn blocks_elves_privileged_loopback_ports_and_cloud_metadata_targets() {
        // 1. 静态解析门禁：Elves 保留回环端口、宿主机本机网卡特权端口、私网/CGNAT/ULA 45221 代理端口及云元数据地址一律 403 拒绝。
        let simulated_host_ips: [IpAddr; 2] = [
            "192.168.1.10".parse().unwrap(),
            "100.64.2.5".parse().unwrap(),
        ];
        for (host, port, dyn_ports) in [
            ("127.0.0.1", 45221u16, &[0u16, 0u16][..]),
            ("localhost", 45222, &[0, 0][..]),
            ("app.localhost", 45223, &[0, 0][..]),
            ("::1", 46222, &[0, 0][..]),
            ("127.0.0.1", 46223, &[0, 0][..]),
            ("localhost", 51234, &[51234, 0][..]),
            ("::1", 52345, &[0, 52345][..]),
            ("192.168.1.10", 45221, &[0, 0][..]),
            ("192.168.1.10", 45223, &[0, 0][..]),
            ("192.168.1.10", 52345, &[0, 52345][..]),
            ("100.64.2.5", 45221, &[0, 0][..]),
            ("10.0.0.99", 45221, &[0, 0][..]),
            ("fd12::1", 45221, &[0, 0][..]),
            ("169.254.169.254", 80, &[0, 0][..]),
            ("::ffff:169.254.169.254", 80, &[0, 0][..]),
            ("fe80::1", 80, &[0, 0][..]),
            ("fd00:ec2::254", 80, &[0, 0][..]),
        ] {
            let err = Target::parse_with_forbidden_ports(
                &json!({"host": host, "port": port}).to_string(),
                dyn_ports,
                &simulated_host_ips,
            )
            .unwrap_err();
            assert_eq!(err.status_code(), 403, "host={host}, port={port}");
            if let Ok(ip) = host.parse::<IpAddr>() {
                let resolved_err = validate_resolved_tunnel_addr(
                    SocketAddr::new(ip, port),
                    dyn_ports,
                    &simulated_host_ips,
                )
                .unwrap_err();
                assert_eq!(
                    resolved_err.status_code(),
                    403,
                    "resolved host={host}, port={port}"
                );
            }
        }
        // 宿主机局域网 IP 上的普通业务开发端口仍放行
        assert!(
            Target::parse_with_forbidden_ports(
                &json!({"host": "192.168.1.10", "port": 8080}).to_string(),
                &[0, 0],
                &simulated_host_ips,
            )
            .is_ok()
        );

        // 2. WebSocket 隧道端到端：拒绝回环特权端口，放行普通本地开发端口。
        let (_directory, _controller, url, server) = fixture().await;
        let (mut denied_ws, _) = tokio_tungstenite::connect_async(request(&url, true))
            .await
            .unwrap();
        denied_ws
            .send(Message::Text(
                json!({"host": "localhost", "port": 45221})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let denied_reply: Value = serde_json::from_str(
            &denied_ws
                .next()
                .await
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(denied_reply["ok"], false);
        assert_eq!(denied_reply["code"], 403);

        let dev_server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dev_port = dev_server.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            let (_stream, _) = dev_server.accept().await.unwrap();
        });
        let (mut allowed_ws, _) = tokio_tungstenite::connect_async(request(&url, true))
            .await
            .unwrap();
        allowed_ws
            .send(Message::Text(
                json!({"host": "localhost", "port": dev_port})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        assert_eq!(
            allowed_ws
                .next()
                .await
                .unwrap()
                .unwrap()
                .into_text()
                .unwrap(),
            r#"{"ok":true}"#
        );
        accept_task.await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn authorization_lost_skips_streaming_frames_and_wakes_on_auth_lagged_or_closed() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        // 1) 普通流式事件零唤醒，全部 5 类鉴权/连接生命周期事件各自毫秒级唤醒并断连。
        for wake_method in [
            "remote/authorizationChanged",
            "remote/unauthorized",
            "remote/disconnected",
            "remote/settingsChanged",
            "remote/channelsChanged",
        ] {
            let (tx, rx) = tokio::sync::broadcast::channel::<Arc<Value>>(64);
            let checks = Arc::new(AtomicUsize::new(0));
            let streaming_wakes = Arc::new(AtomicUsize::new(0));
            let first_checked = Arc::new(tokio::sync::Notify::new());
            let in_streaming_phase = Arc::new(AtomicBool::new(false));
            let fail_now = Arc::new(AtomicBool::new(false));

            let task = tokio::spawn({
                let checks = checks.clone();
                let streaming_wakes = streaming_wakes.clone();
                let first_checked = first_checked.clone();
                let in_streaming_phase = in_streaming_phase.clone();
                let fail_now = fail_now.clone();
                async move {
                    authorization_lost_with_checker(rx, Duration::from_secs(60), move || {
                        let checks = checks.clone();
                        let streaming_wakes = streaming_wakes.clone();
                        let first_checked = first_checked.clone();
                        let in_streaming_phase = in_streaming_phase.clone();
                        let fail_now = fail_now.clone();
                        async move {
                            let n = checks.fetch_add(1, Ordering::SeqCst) + 1;
                            if n == 1 {
                                first_checked.notify_one();
                            }
                            if in_streaming_phase.load(Ordering::SeqCst) {
                                streaming_wakes.fetch_add(1, Ordering::SeqCst);
                            }
                            if fail_now.load(Ordering::SeqCst) {
                                Err(ApiError::new(403, "revoked"))
                            } else {
                                Ok(())
                            }
                        }
                    })
                    .await
                }
            });

            tokio::time::timeout(Duration::from_secs(2), first_checked.notified())
                .await
                .unwrap();
            assert_eq!(checks.load(Ordering::SeqCst), 1);

            in_streaming_phase.store(true, Ordering::SeqCst);
            for method in [
                "item/updated",
                "item/agentMessage/delta",
                "claude/history/updated",
                "turn/started",
                "turn/completed",
                "thread/status/changed",
                "remote/sidebarChanged",
                "remote/notification",
            ] {
                for seq in 0..3 {
                    let _ = tx.send(Arc::new(json!({
                        "method": method,
                        "params": { "seq": seq, "text": "streaming-delta" }
                    })));
                }
            }
            // 在 fail_now 仍为 false 且远小于 60s 定时器周期的窗口内，先确认广播队列已被消费者全部取空再短暂让出调度；
            // 若实现未过滤流式事件，此处必然累加 streaming_wakes 并在下方变红失败，彻底消除高负载调度竞态。
            tokio::time::timeout(Duration::from_secs(2), async {
                while tx.len() > 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("后台监听任务应及时消费完普通流式帧");
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(15)).await;
            assert_eq!(
                streaming_wakes.load(Ordering::SeqCst),
                0,
                "普通流式帧期间绝不得唤醒 authorization.check()"
            );

            in_streaming_phase.store(false, Ordering::SeqCst);
            fail_now.store(true, Ordering::SeqCst);
            let _ = tx.send(Arc::new(json!({ "method": wake_method })));

            let err = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .expect("生命周期事件应立即唤醒 authorization_lost")
                .unwrap();
            assert_eq!(err.status_code(), 403);
            assert_eq!(
                checks.load(Ordering::SeqCst),
                2,
                "普通流式帧不得唤醒 authorization.check()（仅初始 1 次 + {wake_method} 1 次）"
            );
        }

        // 2) RecvError::Lagged 必须立即唤醒 authorization.check()。
        {
            let (tx, rx) = tokio::sync::broadcast::channel::<Arc<Value>>(2);
            for i in 0..6 {
                let _ = tx.send(Arc::new(json!({ "method": "item/updated", "seq": i })));
            }
            let checks = Arc::new(AtomicUsize::new(0));
            let err = tokio::time::timeout(
                Duration::from_secs(2),
                authorization_lost_with_checker(rx, Duration::from_secs(60), || {
                    let checks = checks.clone();
                    async move {
                        if checks.fetch_add(1, Ordering::SeqCst) >= 1 {
                            Err(ApiError::new(403, "lagged-recheck"))
                        } else {
                            Ok(())
                        }
                    }
                }),
            )
            .await
            .expect("Lagged 必须立即触发授权复查");
            assert_eq!(err.status_code(), 403);
            assert_eq!(checks.load(Ordering::SeqCst), 2);
        }

        // 3) RecvError::Closed 立即唤醒且若首次复查仍 Ok 不得陷入 busy-spin。
        {
            let (tx, rx) = tokio::sync::broadcast::channel::<Arc<Value>>(4);
            let checks = Arc::new(AtomicUsize::new(0));
            let first_checked = Arc::new(tokio::sync::Notify::new());
            let task = tokio::spawn({
                let checks = checks.clone();
                let first_checked = first_checked.clone();
                async move {
                    authorization_lost_with_checker(rx, Duration::from_millis(80), move || {
                        let checks = checks.clone();
                        let first_checked = first_checked.clone();
                        async move {
                            let n = checks.fetch_add(1, Ordering::SeqCst) + 1;
                            if n == 1 {
                                first_checked.notify_one();
                            }
                            if n >= 3 {
                                Err(ApiError::new(403, "closed-then-tick"))
                            } else {
                                Ok(())
                            }
                        }
                    })
                    .await
                }
            });
            tokio::time::timeout(Duration::from_secs(2), first_checked.notified())
                .await
                .unwrap();
            drop(tx);
            let err = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .expect("Closed 后应通过 interval 正常收敛且不忙等")
                .unwrap();
            assert_eq!(err.status_code(), 403);
            assert_eq!(checks.load(Ordering::SeqCst), 3);
        }
    }
}
