use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub fn proxied_client(user_agent: &str) -> anyhow::Result<reqwest::Client> {
    Ok((*shared_proxied_client(user_agent, None, false, false)?).clone())
}

// Windows 系统代理的 ProxyOverride（如 `127.*`）在 hyper-util 0.1.20 中不会被转换为 CIDR，
// 回环地址直连时须显式跳过代理（与 upstream_ws.rs 保持一致），避免本机中转或测试 mock 被误送进系统代理。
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

    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .user_agent(&user_agent);
    if bypass_proxy {
        builder = builder.no_proxy();
    }
    if disable_gzip {
        builder = builder.no_gzip();
    }
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    let client = Arc::new(builder.build()?);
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
    use super::{effective_user_agent, is_loopback_url, shared_proxied_client};
    use std::sync::Arc;
    use std::time::Duration;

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
}
