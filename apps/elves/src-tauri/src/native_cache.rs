use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tauri::Manager;

use url::Url;
use webview2_com::{
    ClearBrowsingDataCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    WebResourceRequestedEventHandler, take_pwstr,
};
use windows::core::{HSTRING, Interface, PWSTR};

use crate::resource_cache::ResourceCache;

// 兼容旧服务页面的 PWA 检测：此 WebView 已由原生接管资源，不再注册另一套 Service Worker。
// 所有 frame（含同源子 frame）统一移除 Service Worker API，防止子 frame 绕过并注册面向远程 PWA 的 /sw.js
// 导致本机独立预览页 /file-preview.html 被 SW 拦截为 403；顶层窗口额外暴露原生缓存标记。
// Cookie、localStorage、IndexedDB 及已登录设备保持原状。
// 由 WebviewBuilder::initialization_script 在建窗阶段前置注入，免去额外一次异步 AddScriptToExecuteOnDocumentCreated 往返。
pub const CACHE_BOOTSTRAP: &str = r#"(() => {
  try { delete Navigator.prototype.serviceWorker; } catch {}
  if ("serviceWorker" in navigator) {
    try {
      Object.defineProperty(Navigator.prototype, "serviceWorker", { value: undefined, configurable: true });
    } catch {}
  }
  if (window.top !== window) return;
  Object.defineProperty(window, "__ELVES_NATIVE_RESOURCES__", {value: Object.freeze({version:1})});
})();"#;

#[cfg(debug_assertions)]
fn test_log(event: &str) {
    use std::io::Write;
    if let Some(path) = std::env::var_os("ELVES_REMOTE_CACHE_TEST_LOG") {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(file, "{event}");
        }
    }
}

pub fn install(
    content: &tauri::Webview,
    cache: Arc<ResourceCache>,
    home: Url,
    clear_service_workers: bool,
    sw_clear_marker: Option<PathBuf>,
    ready: Option<tokio::sync::watch::Sender<bool>>,
    initial_navigation_claimed: Option<Arc<AtomicBool>>,
) -> tauri::Result<()> {
    let content_ready = content.clone();
    let interception_cache = cache.clone();
    let defer_startup_page = clear_service_workers && crate::settings::is_startup_page(&home);
    let once = Arc::new(AtomicBool::new(false));
    let finish: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(move |enabled| {
        if once.swap(true, Ordering::SeqCst) {
            return;
        }
        if enabled {
            cache.enable();
        }
        #[cfg(debug_assertions)]
        test_log(if enabled {
            "cache-enabled"
        } else {
            "cache-disabled"
        });
        // 先立即唤醒 open_workspace，让已就绪/快就绪的本机 Harness 可以一步直达 http://127.0.0.1:45223/；
        // 主窗口启动页延迟 220ms 再检查，若仍停留在 about:blank 才显示启动页，避免热启/快启白跑一次启动页导航。
        if let Some(ready) = ready.as_ref() {
            let _ = ready.send(true);
        }
        let content = content_ready.clone();
        let home = home.clone();
        let claimed = initial_navigation_claimed.clone();
        tauri::async_runtime::spawn(async move {
            if defer_startup_page {
                tokio::time::sleep(std::time::Duration::from_millis(220)).await;
            }
            // 投递至主 UI 线程单线程事件循环串行执行「认领 + 读取当前地址 + navigate()」，
            // 彻底杜绝非主线程持锁调 content.url() 阻塞主线程造成的 AB-BA 死锁及主线程 COM STA 重入自锁。
            let nav_content = content.clone();
            let _ = content.app_handle().run_on_main_thread(move || {
                if claimed
                    .as_ref()
                    .is_some_and(|flag| flag.swap(true, Ordering::AcqRel))
                {
                    return;
                }
                let should_navigate_home = nav_content
                    .url()
                    .map(|current| current.as_str() == "about:blank")
                    .unwrap_or(true);
                if should_navigate_home {
                    let _ = nav_content.navigate(home);
                }
            });
        });
    });
    let callback = finish.clone();
    let needs_sw_clear = clear_service_workers
        && sw_clear_marker
            .as_ref()
            .is_none_or(|marker| !marker.is_file());
    content.with_webview(move |platform| {
        let result = unsafe {
            platform.controller().CoreWebView2().and_then(|core| {
                register(&core, &platform.environment(), interception_cache)?;
                initialize(
                    core,
                    callback.clone(),
                    needs_sw_clear,
                    sw_clear_marker.clone(),
                )
            })
        };
        if result.is_err() {
            callback(false);
        }
    })
}

unsafe fn initialize(
    core: ICoreWebView2,
    finish: Arc<dyn Fn(bool) + Send + Sync>,
    needs_sw_clear: bool,
    sw_clear_marker: Option<PathBuf>,
) -> windows::core::Result<()> {
    // 独立窗口或当前用户数据目录已完成一次性旧 SW 清理时，跳过异步 ClearBrowsingData 磁盘清理；
    // CACHE_BOOTSTRAP 已由 WebviewBuilder::initialization_script 在建窗前注入，保证新 SW 永不被注册。
    if !needs_sw_clear {
        finish(true);
        return Ok(());
    }
    let profile = unsafe {
        core.cast::<ICoreWebView2_13>()
            .and_then(|v| v.Profile())
            .and_then(|p| p.cast::<ICoreWebView2Profile2>())
    };
    let Ok(profile) = profile else {
        finish(true);
        return Ok(());
    };
    let finish_after_clear = finish.clone();
    let clear_result = unsafe {
        profile.ClearBrowsingData(
            COREWEBVIEW2_BROWSING_DATA_KINDS_SERVICE_WORKERS,
            &ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
                if result.is_ok()
                    && let Some(marker) = sw_clear_marker.as_ref()
                {
                    let _ = std::fs::write(marker, b"1");
                }
                finish_after_clear(true);
                Ok(())
            })),
        )
    };
    if clear_result.is_err() {
        finish(true);
    }
    Ok(())
}

unsafe fn register(
    core: &ICoreWebView2,
    environment: &ICoreWebView2Environment,
    cache: Arc<ResourceCache>,
) -> windows::core::Result<()> {
    unsafe {
        if let Ok(latest) = core.cast::<ICoreWebView2_22>() {
            latest.AddWebResourceRequestedFilterWithRequestSourceKinds(
                &HSTRING::from("*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            )?;
        } else {
            core.AddWebResourceRequestedFilter(
                &HSTRING::from("*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            )?;
        }
        let environment = environment.clone();
        let mut token = 0;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let mut address = PWSTR::null();
                request.Uri(&mut address)?;
                let address = take_pwstr(address);
                if !cache.may_intercept_uri(&address) {
                    return Ok(());
                }
                let Ok(url) = Url::parse(&address) else {
                    return Ok(());
                };
                let mut method = PWSTR::null();
                request.Method(&mut method)?;
                let method = take_pwstr(method);
                // 缓存入口不再经过公网提示页；与 channels.js 和 Android 媒体请求一致，给隧道请求补公开跳过页标记。
                // API/媒体仍直连原服务，不修改 Cookie、Authorization 或响应内容。
                if let Some(header) = cache.tunnel_header(&url) {
                    if let Ok(headers) = request.Headers() {
                        let _ = headers.SetHeader(&HSTRING::from(header), &HSTRING::from("1"));
                    }
                }
                let Some(cached) = cache.response(&url, &method) else {
                    return Ok(());
                };
                #[cfg(debug_assertions)]
                test_log(&format!("served {}", url.path()));
                let stream = if cached.bytes.is_empty() {
                    None
                } else {
                    windows::Win32::UI::Shell::SHCreateMemStream(Some(cached.bytes.as_ref()))
                };
                if !cached.bytes.is_empty() && stream.is_none() {
                    return Ok(());
                }
                let response = environment.CreateWebResourceResponse(
                    stream.as_ref(),
                    200,
                    &HSTRING::from("OK"),
                    &HSTRING::from(cached.headers),
                )?;
                args.SetResponse(&response)?;
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}
