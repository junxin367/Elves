use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub fn proxied_client(user_agent: &str) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, None, false, false)?).clone())
}

// 用户拍板（OPT-024 / ARCH-R36 D18=A）：Windows 系统代理的 ProxyOverride（如 `127.*`）在 hyper-util 0.1.20
// 中不会被转换为 CIDR，出站访问回环地址（127.0.0.0/8、::1、localhost、*.localhost）时显式绕过系统代理
// （与 upstream_ws.rs 保持一致），避免本机中转站、Ollama 等本地上游被误送进系统代理；非回环地址仍遵循系统代理。
pub fn is_loopback_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let trimmed = host.trim_matches(|c| c == '[' || c == ']');
    let lower = trimmed.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    trimmed
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

pub fn proxied_client_for_url(url: &str, user_agent: &str) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, None, false, is_loopback_url(url))?).clone())
}

// 用户要求优化流式输出流畅度：流式 SSE 出站请求禁用 gzip 协商与自动解压，
// 防止上游中转站或反向代理为凑齐压缩窗口而缓冲 token 导致一段段跳出；非流式请求仍复用常规 Client。
pub fn proxied_streaming_client(user_agent: &str) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, None, true, false)?).clone())
}

pub fn proxied_streaming_client_for_url(
    url: &str,
    user_agent: &str,
) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, None, true, is_loopback_url(url))?).clone())
}

pub fn proxied_client_with_timeout(
    user_agent: &str,
    timeout: Duration,
) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, Some(timeout), false, false)?).clone())
}

pub fn proxied_client_for_url_with_timeout(
    url: &str,
    user_agent: &str,
    timeout: Duration,
) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, Some(timeout), false, is_loopback_url(url))?).clone())
}

fn build_http_client(
    user_agent: &str,
    timeout: Option<Duration>,
    disable_gzip: bool,
    bypass_proxy: bool,
    explicit_proxy: Option<reqwest::Proxy>,
) -> anyhow::Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(user_agent);
    if let Some(proxy) = explicit_proxy {
        builder = builder.proxy(proxy);
    }
    if bypass_proxy {
        builder = builder.no_proxy();
    }
    if disable_gzip {
        builder = builder.no_gzip();
    }
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    Ok(builder.build()?)
}

fn shared_proxied_client(
    user_agent: &str,
    timeout: Option<Duration>,
    disable_gzip: bool,
    bypass_proxy: bool,
) -> anyhow::Result<Arc<reqwest::Client>> {
    let user_agent = effective_user_agent(user_agent);
    let cache_key = (user_agent.clone(), timeout, disable_gzip, bypass_proxy);
    let cache = client_cache();
    if let Some(client) = cache
        .lock()
        .map_err(|_| anyhow::anyhow!("HTTP Client 缓存锁已损坏"))?
        .get(&cache_key)
        .cloned()
    {
        return Ok(client);
    }

    let client = Arc::new(build_http_client(
        &user_agent,
        timeout,
        disable_gzip,
        bypass_proxy,
        None,
    )?);
    let mut cache = cache
        .lock()
        .map_err(|_| anyhow::anyhow!("HTTP Client 缓存锁已损坏"))?;
    Ok(cache
        .entry(cache_key)
        .or_insert_with(|| Arc::clone(&client))
        .clone())
}

fn effective_user_agent(user_agent: &str) -> String {
    if user_agent.trim().is_empty() {
        format!("Elves/{}", env!("CARGO_PKG_VERSION"))
    } else {
        user_agent.trim().to_string()
    }
}

fn client_cache()
-> &'static Mutex<HashMap<(String, Option<Duration>, bool, bool), Arc<reqwest::Client>>> {
    static CACHE: OnceLock<
        Mutex<HashMap<(String, Option<Duration>, bool, bool), Arc<reqwest::Client>>>,
    > = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
mod tests {
    use super::{
        build_http_client, effective_user_agent, is_loopback_url, proxied_client_for_url,
        shared_proxied_client,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_recording_http_server(
        response_body: &'static str,
    ) -> (
        String,
        Arc<AtomicUsize>,
        Arc<tokio::sync::Mutex<Vec<String>>>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let request_lines = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let hits_task = Arc::clone(&hits);
        let lines_task = Arc::clone(&request_lines);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                hits_task.fetch_add(1, Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let first_line = String::from_utf8_lossy(&buf[..n])
                    .lines()
                    .next()
                    .unwrap_or("")
                    .to_string();
                lines_task.lock().await.push(first_line);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });
        (format!("http://{}", addr), hits, request_lines)
    }

    #[test]
    fn reuses_client_for_same_effective_user_agent() {
        let first = shared_proxied_client(" Codex-Test/1 ", None, false, false).unwrap();
        let second = shared_proxied_client("Codex-Test/1", None, false, false).unwrap();

        assert!(Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn isolates_clients_for_different_user_agents() {
        let first = shared_proxied_client("Codex-Test/1", None, false, false).unwrap();
        let second = shared_proxied_client("Codex-Test/2", None, false, false).unwrap();

        assert!(!Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn isolates_clients_for_different_request_timeouts() {
        let first =
            shared_proxied_client("Codex-Test/1", Some(Duration::from_secs(30)), false, false)
                .unwrap();
        let second =
            shared_proxied_client("Codex-Test/1", Some(Duration::from_secs(90)), false, false)
                .unwrap();

        assert!(!Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn isolates_streaming_no_gzip_client_from_default_client() {
        let normal = shared_proxied_client("Codex-Test/1", None, false, false).unwrap();
        let streaming = shared_proxied_client("Codex-Test/1", None, true, false).unwrap();
        let streaming_again = shared_proxied_client(" Codex-Test/1 ", None, true, false).unwrap();

        assert!(!Arc::ptr_eq(&normal, &streaming));
        assert!(Arc::ptr_eq(&streaming, &streaming_again));
    }

    #[test]
    fn isolates_loopback_no_proxy_client_and_detects_loopback_urls() {
        let proxied = shared_proxied_client("Codex-Test/1", None, false, false).unwrap();
        let direct = shared_proxied_client("Codex-Test/1", None, false, true).unwrap();
        assert!(!Arc::ptr_eq(&proxied, &direct));
        assert!(is_loopback_url("http://127.0.0.1:45221/v1"));
        assert!(is_loopback_url("http://127.0.0.2:8080/proxy"));
        assert!(is_loopback_url("http://localhost:11434/v1"));
        assert!(is_loopback_url("http://[::1]:8080/v1"));
        assert!(!is_loopback_url("https://api.openai.com/v1"));
    }

    #[test]
    fn empty_user_agent_uses_product_default() {
        assert_eq!(
            effective_user_agent("  "),
            format!("Elves/{}", env!("CARGO_PKG_VERSION"))
        );
    }

    #[tokio::test]
    async fn loopback_url_bypasses_configured_proxy_and_hits_target_directly() {
        let (target_base, target_hits, _) = spawn_recording_http_server("direct-target").await;
        let (proxy_base, proxy_hits, _) = spawn_recording_http_server("via-proxy").await;
        let target_url = format!("{target_base}/v1/models");

        // 即使构造链路已配置 HTTP 代理，回环目标判定为 bypass_proxy=true 时必须跳过代理直达目标。
        let client = build_http_client(
            "Elves-Loopback-Test/1",
            Some(Duration::from_secs(5)),
            false,
            is_loopback_url(&target_url),
            Some(reqwest::Proxy::all(&proxy_base).unwrap()),
        )
        .unwrap();
        let body = client
            .get(&target_url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "direct-target");
        assert_eq!(target_hits.load(Ordering::SeqCst), 1);
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);

        // 公共入口 proxied_client_for_url 同样可稳定直连回环地址。
        let public_client = proxied_client_for_url(&target_url, "Elves-Loopback-Test/1").unwrap();
        let public_body = public_client
            .get(&target_url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(public_body, "direct-target");
        assert_eq!(target_hits.load(Ordering::SeqCst), 2);
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn non_loopback_url_routes_through_configured_proxy() {
        let (proxy_base, proxy_hits, proxy_lines) = spawn_recording_http_server("via-proxy").await;
        let target_url = "http://upstream.example.invalid/v1/models";

        assert!(!is_loopback_url(target_url));
        let client = build_http_client(
            "Elves-Proxy-Test/1",
            Some(Duration::from_secs(5)),
            false,
            is_loopback_url(target_url),
            Some(reqwest::Proxy::all(&proxy_base).unwrap()),
        )
        .unwrap();
        let body = client
            .get(target_url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "via-proxy");
        assert_eq!(proxy_hits.load(Ordering::SeqCst), 1);
        let lines = proxy_lines.lock().await;
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].starts_with("GET http://upstream.example.invalid/v1/models "),
            "非回环请求必须经代理发出完整代理请求行，实际: {}",
            lines[0]
        );
    }
}
