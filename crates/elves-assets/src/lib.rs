//! Elves 与 Harness 共用的内嵌网页资源，不包含执行、授权或管理逻辑。

pub type WebAsset = (&'static str, &'static str, &'static [u8]);

#[derive(Clone, Copy)]
pub struct WebAssetEntry {
    pub path: &'static str,
    pub content_type: &'static str,
    pub bytes: &'static [u8],
    pub sha256: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/web_assets.rs"));

// 资源字节只由本 crate 持有；跨 crate 保留函数边界，避免网页内容改动传播为大型业务 crate 的常量变更。
#[inline(never)]
pub fn web_assets() -> &'static [WebAsset] {
    WEB_ASSETS
}

/// 附带编译期预计算 SHA-256 的静态资源表，供桌面缓存与 Harness 清单直接零拷贝引用。
#[inline(never)]
pub fn web_asset_entries() -> &'static [WebAssetEntry] {
    WEB_ASSET_ENTRIES
}

/// 与 `resource_cache::manifest_version`、`http_api::manifest_version` 及 `sw.js` 同口径的编译期清单摘要。
#[inline(never)]
pub fn web_assets_manifest_version() -> &'static str {
    WEB_ASSETS_MANIFEST_VERSION
}

#[inline(never)]
pub fn resource_revision() -> u64 {
    include_str!("../../../assets/harness/resource-revision.txt")
        .trim()
        .parse()
        .expect("web resource revision should be a positive integer")
}

#[inline(never)]
pub fn cache_recovery_html() -> &'static [u8] {
    include_bytes!("../../../assets/harness/cache-recovery.html")
}

// 用户要求（2026-12-16 经 D8 确认选择选项 A）：
// 为零补丁接入 @pierre/diffs@1.7.3（其 Shadow DOM 词法 token 配色与列布局写行内 style 属性，
// 且 hostTheme.js 注入 <style data-theme-css>），工作区 CSP 放开 style-src-attr 'unsafe-inline'
// 与 style-src-elem 'self' 'unsafe-inline'；其余 script-src 'self'、worker-src 'self'、object-src 'none'、
// base-uri 'none' 及外联白名单严格不变。需与 apps/elves-android MainActivity.java 及调试/测试 CSP 保持同步。
macro_rules! default_csp_str {
    () => {
        concat!(
            "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; ",
            "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; ",
            "img-src 'self' data: https://*.ngrok-free.app https://*.ngrok-free.dev https://*.ngrok.app https://*.ngrok.dev https://*.ngrok.io https://*.shares.zrok.io; ",
            "media-src 'self' https://*.ngrok-free.app https://*.ngrok-free.dev https://*.ngrok.app https://*.ngrok.dev https://*.ngrok.io https://*.shares.zrok.io; ",
            "connect-src 'self' https://*.ngrok-free.app wss://*.ngrok-free.app https://*.ngrok-free.dev wss://*.ngrok-free.dev https://*.ngrok.app wss://*.ngrok.app https://*.ngrok.dev wss://*.ngrok.dev https://*.ngrok.io wss://*.ngrok.io https://*.shares.zrok.io wss://*.shares.zrok.io; object-src 'none'; base-uri 'none'; ",
            "frame-ancestors 'none'; form-action 'self'"
        )
    };
}

/// 全站公开网页与 API 的统一严格 CSP 策略（保留 ngrok/zrok 双线路媒体与请求白名单）。
/// 由 `elves-harness` 与桌面端 `ResourceCache` 共同引用，保持单一真相源，杜绝两处各自维护导致响应头格式漂移。
pub const DEFAULT_CONTENT_SECURITY_POLICY: &str = default_csp_str!();

/// 公开网页资源的标准安全响应头（小写头名与固定顺序，供服务端写入与桌面缓存提取共同复用）。
pub const DEFAULT_SECURITY_HEADERS: &[(&str, &str)] = &[
    ("content-security-policy", DEFAULT_CONTENT_SECURITY_POLICY),
    ("x-frame-options", "DENY"),
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "no-referrer"),
];

/// 为本机桌面端主文档（`/` 与 `/file-preview.html`）在现有严格 CSP 上仅补充本机隔离预览来源的 `frame-src`，
/// 供 `elves-harness` 与 `apps/elves` 原生缓存共用单一真源，绝不放宽远程网页或非文档资源的 CSP。
pub fn desktop_html_preview_csp(policy: &str, desktop_port: u16) -> String {
    let preview_source = format!("http://*.localhost:{desktop_port}");
    let mut has_frame_src = false;
    let mut directives = policy
        .split(';')
        .map(|directive| {
            let trimmed = directive.trim();
            let sources: Vec<_> = trimmed.split_ascii_whitespace().collect();
            if sources
                .first()
                .is_some_and(|name| name.eq_ignore_ascii_case("frame-src"))
            {
                has_frame_src = true;
                let mut value = directive.to_owned();
                for required in ["'self'", preview_source.as_str()] {
                    if !sources.contains(&required) {
                        value.push(' ');
                        value.push_str(required);
                    }
                }
                value
            } else {
                directive.to_owned()
            }
        })
        .collect::<Vec<_>>();
    if !has_frame_src {
        directives.push(format!(" frame-src 'self' {preview_source}"));
    }
    directives.join(";")
}

/// CRLF 格式化的公开网页默认安全响应头文本（与 `DEFAULT_SECURITY_HEADERS` 同源生成，供 `ResourceCache` 直接复用）。
pub const DEFAULT_SECURITY_HEADERS_RAW: &str = concat!(
    "content-security-policy: ",
    default_csp_str!(),
    "\r\n",
    "x-frame-options: DENY\r\n",
    "x-content-type-options: nosniff\r\n",
    "referrer-policy: no-referrer\r\n"
);

#[inline(never)]
pub fn cache_recovery_js() -> &'static [u8] {
    include_bytes!("../../../assets/harness/cache-recovery.js")
}

#[cfg(test)]
mod tests {
    use super::{DEFAULT_CONTENT_SECURITY_POLICY, desktop_html_preview_csp};

    #[test]
    fn desktop_html_preview_csp_adds_local_preview_frame_src_idempotently() {
        assert!(!DEFAULT_CONTENT_SECURITY_POLICY.contains(".localhost:"));
        let once = desktop_html_preview_csp(DEFAULT_CONTENT_SECURITY_POLICY, 45223);
        assert!(once.contains("frame-src 'self' http://*.localhost:45223"));
        assert!(once.contains("frame-ancestors 'none'"));
        let twice = desktop_html_preview_csp(&once, 45223);
        assert_eq!(twice, once);
        let merged = desktop_html_preview_csp("default-src 'self'; frame-src 'self'", 46223);
        assert_eq!(
            merged,
            "default-src 'self'; frame-src 'self' http://*.localhost:46223"
        );
    }
}
