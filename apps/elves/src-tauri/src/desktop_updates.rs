//! PC 独立客户端自动更新状态机、定时静默检查、启动清理、流式下载广播与本地安装包复用拉起。
//!
//! 用户要求（2026-12-07 / 2026-12-08）：
//! - 全程无页面内更新弹窗，仅通过主导航「设置」上方按钮（含版本号角标与圆形进度环）与悬停 Tooltip 反馈正常状态；
//! - 顶部轻提示仅保留异常报错（检查失败、缺包/缺校验摘要、下载失败、打开安装包失败），去除全部正常过程弹窗信息；
//! - 平时无更新隐藏，仅发现新版本 / 下载中 / 校验中 / 已下载待安装 / 下载失败时显示；
//! - 顶栏「帮助」菜单与系统托盘均提供手动「检查更新」入口，启动 3s 清理 <= 当前版本旧包，5s 首次静默检查，之后每 3h 检查一次；
//! - 下载校验通过后自动弹出安装程序；若未安装或重启后再次点击更新，复验通过直接打开本地已下载安装包。

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use semver::Version;
use serde::Serialize;
use tauri::Manager;

use crate::updates::{self, Installer, Release};

const STARTUP_CLEANUP_DELAY: Duration = Duration::from_secs(3);
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(5);
// 用户要求（2026-12-09）：自动检查更新间隔由每 6 小时调整为每 3 小时（与 Android AppUpdateController.CHECK_INTERVAL_MS 保持一致）。
const PERIODIC_CHECK_INTERVAL: Duration = Duration::from_secs(3 * 3600);
const LAUNCH_DEBOUNCE: Duration = Duration::from_millis(1500);
const LAUNCH_RECOVERY_DELAY: Duration = Duration::from_millis(1200);
const UPDATES_SUBDIR: &str = "updates";
const UPDATE_EVENT_NAME: &str = "elves:desktop-update";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateSnapshot {
    pub state_seq: u64,
    pub status: String,
    pub current_version: String,
    pub current_build: u64,
    pub latest_version: Option<String>,
    pub latest_build: Option<u64>,
    pub installer_name: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub bytes_per_second: u64,
    pub progress_percent: u8,
    pub error: Option<String>,
    pub notice_seq: u64,
    pub notice_message: Option<String>,
    pub notice_is_error: bool,
    pub visible_on_error: bool,
}

impl DesktopUpdateSnapshot {
    pub fn initial(current_version: &str, current_build: u64) -> Self {
        Self {
            state_seq: 0,
            status: "idle".into(),
            current_version: current_version.to_owned(),
            current_build: current_build.max(1),
            latest_version: None,
            latest_build: None,
            installer_name: None,
            downloaded_bytes: 0,
            total_bytes: 0,
            bytes_per_second: 0,
            progress_percent: 0,
            error: None,
            notice_seq: 0,
            notice_message: None,
            notice_is_error: false,
            visible_on_error: false,
        }
    }

    fn bump_seq(&mut self) {
        self.state_seq = self.state_seq.saturating_add(1);
    }

    // 用户要求更新逻辑去除正常弹窗信息，仅保留异常弹窗：统一通过此方法写入错误提示。
    fn set_error_notice(&mut self, message: impl Into<String>) {
        self.notice_seq = self.notice_seq.saturating_add(1);
        self.notice_message = Some(message.into());
        self.notice_is_error = true;
    }
}

struct CoordinatorInner {
    updates_dir: PathBuf,
    current_version: String,
    current_build: u64,
    snapshot: DesktopUpdateSnapshot,
    release: Option<Release>,
    busy: bool,
    checking_in_flight: bool,
    pending_manual_feedback: bool,
    last_launch_at: Option<Instant>,
}

pub struct DesktopUpdateCoordinator {
    inner: Mutex<CoordinatorInner>,
}

enum ActionPlan {
    Noop(DesktopUpdateSnapshot),
    CheckManual,
    StartDownload {
        release: Release,
        installer: Installer,
        updates_dir: PathBuf,
        snapshot: DesktopUpdateSnapshot,
    },
    LaunchCachedOrRedownload {
        release: Release,
        installer: Installer,
        updates_dir: PathBuf,
        snapshot: DesktopUpdateSnapshot,
    },
}

impl DesktopUpdateCoordinator {
    pub fn new(desktop_data_dir: PathBuf) -> Self {
        Self::with_version_and_build(
            desktop_data_dir,
            env!("CARGO_PKG_VERSION"),
            updates::current_build_number(),
        )
    }

    pub fn with_version_and_build(
        desktop_data_dir: PathBuf,
        current_version: &str,
        current_build: u64,
    ) -> Self {
        let normalized_build = current_build.max(1);
        Self {
            inner: Mutex::new(CoordinatorInner {
                updates_dir: desktop_data_dir.join(UPDATES_SUBDIR),
                current_version: current_version.to_owned(),
                current_build: normalized_build,
                snapshot: DesktopUpdateSnapshot::initial(current_version, normalized_build),
                release: None,
                busy: false,
                checking_in_flight: false,
                pending_manual_feedback: false,
                last_launch_at: None,
            }),
        }
    }

    #[cfg(test)]
    pub fn with_version(desktop_data_dir: PathBuf, current_version: &str) -> Self {
        Self::with_version_and_build(desktop_data_dir, current_version, 1)
    }

    pub fn snapshot(&self) -> DesktopUpdateSnapshot {
        self.inner.lock().unwrap().snapshot.clone()
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.inner.lock().unwrap().updates_dir.clone()
    }

    pub fn current_version_and_build(&self) -> Option<(Version, u64)> {
        let inner = self.inner.lock().unwrap();
        Some((
            Version::parse(&inner.current_version).ok()?,
            inner.current_build,
        ))
    }

    /// 清理前获取独占占位：若当前已有检查、下载、校验或拉起任务在途，立即返回 `None` 跳过本轮清理，
    /// 避免在 Windows 共享删除语义下误删正在写入的 `.tmp*` 下载临时文件导致 `persist` 失败。
    fn try_begin_cleanup(&self) -> Option<(PathBuf, Version, u64)> {
        let mut inner = self.inner.lock().unwrap();
        if inner.busy {
            return None;
        }
        let current = Version::parse(&inner.current_version).ok()?;
        inner.busy = true;
        Some((inner.updates_dir.clone(), current, inner.current_build))
    }

    fn finish_cleanup(&self) {
        self.inner.lock().unwrap().busy = false;
    }

    fn try_begin_check(
        &self,
        manual: bool,
    ) -> Result<DesktopUpdateSnapshot, DesktopUpdateSnapshot> {
        let mut inner = self.inner.lock().unwrap();
        if inner.busy {
            if manual && inner.checking_in_flight {
                // 在途静默检查期间收到手动检查请求：将其升级为需要手动异常反馈，避免吞掉报错。
                inner.pending_manual_feedback = true;
                if inner.snapshot.status == "idle" {
                    inner.snapshot.status = "checking".into();
                    inner.snapshot.error = None;
                    inner.snapshot.bump_seq();
                }
            }
            return Err(inner.snapshot.clone());
        }
        inner.busy = true;
        inner.checking_in_flight = true;
        inner.pending_manual_feedback = manual;
        if manual && inner.snapshot.status == "idle" {
            inner.snapshot.status = "checking".into();
            inner.snapshot.error = None;
            inner.snapshot.bump_seq();
        }
        Ok(inner.snapshot.clone())
    }

    fn finish_check_result(
        &self,
        manual: bool,
        outcome: anyhow::Result<Option<(Release, bool)>>,
    ) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        let effective_manual = manual || inner.pending_manual_feedback;
        inner.busy = false;
        inner.checking_in_flight = false;
        inner.pending_manual_feedback = false;
        match outcome {
            Ok(Some((release, has_valid_cache))) => {
                let version_str = release.version.to_string();
                let release_build = release.build_number.max(1);
                let version_label = updates::format_version_with_build(&version_str, release_build);
                let Some(installer) = release.installer.clone() else {
                    if effective_manual {
                        if inner.snapshot.status == "checking" {
                            inner.snapshot.status = "idle".into();
                        }
                        inner.snapshot.set_error_notice(format!(
                            "发现新版本 v{version_label}，但该发行版暂未提供 {}",
                            updates::current_platform_installer_label()
                        ));
                    } else if inner.snapshot.status == "checking" {
                        inner.snapshot.status = "idle".into();
                    }
                    inner.snapshot.bump_seq();
                    return inner.snapshot.clone();
                };
                if installer.sha256.is_none() {
                    if effective_manual {
                        if inner.snapshot.status == "checking" {
                            inner.snapshot.status = "idle".into();
                        }
                        inner.snapshot.set_error_notice(format!(
                            "发现新版本 v{version_label}，但缺少可校验的 SHA-256 摘要，请前往 GitHub 手动下载"
                        ));
                    } else if inner.snapshot.status == "checking" {
                        inner.snapshot.status = "idle".into();
                    }
                    inner.snapshot.bump_seq();
                    return inner.snapshot.clone();
                }

                inner.release = Some(release);
                inner.snapshot.latest_version = Some(version_str);
                inner.snapshot.latest_build = Some(release_build);
                inner.snapshot.installer_name = Some(installer.name.clone());
                inner.snapshot.total_bytes = installer.size;
                inner.snapshot.bytes_per_second = 0;
                inner.snapshot.error = None;
                inner.snapshot.visible_on_error = false;
                if has_valid_cache {
                    inner.snapshot.status = "ready".into();
                    inner.snapshot.downloaded_bytes = installer.size;
                    inner.snapshot.progress_percent = 100;
                } else {
                    inner.snapshot.status = "available".into();
                    inner.snapshot.downloaded_bytes = 0;
                    inner.snapshot.progress_percent = 0;
                }
                inner.snapshot.bump_seq();
            }
            Ok(None) => {
                inner.release = None;
                inner.snapshot.status = "idle".into();
                inner.snapshot.latest_version = None;
                inner.snapshot.latest_build = None;
                inner.snapshot.installer_name = None;
                inner.snapshot.downloaded_bytes = 0;
                inner.snapshot.total_bytes = 0;
                inner.snapshot.bytes_per_second = 0;
                inner.snapshot.progress_percent = 0;
                inner.snapshot.error = None;
                inner.snapshot.visible_on_error = false;
                inner.snapshot.bump_seq();
            }
            Err(error) => {
                if inner.snapshot.status == "checking" {
                    inner.snapshot.status = "idle".into();
                }
                if effective_manual {
                    inner
                        .snapshot
                        .set_error_notice(format!("检查更新失败：{error:#}"));
                }
                inner.snapshot.bump_seq();
            }
        }
        inner.snapshot.clone()
    }

    fn plan_user_action(&self) -> ActionPlan {
        let mut inner = self.inner.lock().unwrap();
        if inner.busy {
            return ActionPlan::Noop(inner.snapshot.clone());
        }
        let status = inner.snapshot.status.as_str();
        match status {
            "ready" => {
                if inner
                    .last_launch_at
                    .is_some_and(|at| at.elapsed() < LAUNCH_DEBOUNCE)
                {
                    return ActionPlan::Noop(inner.snapshot.clone());
                }
                let Some(release) = inner.release.clone() else {
                    return ActionPlan::Noop(inner.snapshot.clone());
                };
                let Some(installer) = release.installer.clone() else {
                    return ActionPlan::Noop(inner.snapshot.clone());
                };
                inner.busy = true;
                inner.last_launch_at = Some(Instant::now());
                inner.snapshot.status = "launching".into();
                inner.snapshot.error = None;
                inner.snapshot.bump_seq();
                let updates_dir = inner.updates_dir.clone();
                let snapshot = inner.snapshot.clone();
                ActionPlan::LaunchCachedOrRedownload {
                    release,
                    installer,
                    updates_dir,
                    snapshot,
                }
            }
            "available" | "error" => {
                let Some(release) = inner.release.clone() else {
                    return ActionPlan::CheckManual;
                };
                let Some(installer) = release.installer.clone() else {
                    inner.snapshot.set_error_notice(format!(
                        "当前发行版缺少可下载的 {}",
                        updates::current_platform_installer_label()
                    ));
                    inner.snapshot.bump_seq();
                    return ActionPlan::Noop(inner.snapshot.clone());
                };
                inner.busy = true;
                inner.snapshot.status = "downloading".into();
                inner.snapshot.downloaded_bytes = 0;
                inner.snapshot.total_bytes = installer.size;
                inner.snapshot.bytes_per_second = 0;
                inner.snapshot.progress_percent = 0;
                inner.snapshot.error = None;
                inner.snapshot.visible_on_error = false;
                inner.snapshot.bump_seq();
                let updates_dir = inner.updates_dir.clone();
                let snapshot = inner.snapshot.clone();
                ActionPlan::StartDownload {
                    release,
                    installer,
                    updates_dir,
                    snapshot,
                }
            }
            _ => ActionPlan::Noop(inner.snapshot.clone()),
        }
    }

    fn update_download_progress(
        &self,
        progress: updates::DownloadProgress,
    ) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.snapshot.downloaded_bytes = progress.downloaded_bytes;
        inner.snapshot.total_bytes = progress.total_bytes;
        inner.snapshot.bytes_per_second = progress.bytes_per_second;
        inner.snapshot.progress_percent =
            updates::compute_progress_percent(progress.downloaded_bytes, progress.total_bytes);
        inner.snapshot.status = if progress.verifying {
            "verifying".into()
        } else {
            "downloading".into()
        };
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_download_failed(&self, message: String) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.busy = false;
        inner.snapshot.status = "error".into();
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.error = Some(message.clone());
        inner.snapshot.visible_on_error = true;
        inner
            .snapshot
            .set_error_notice(format!("更新下载失败：{message}"));
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_cached_invalid_and_redownload(&self) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.snapshot.status = "downloading".into();
        inner.snapshot.downloaded_bytes = 0;
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.progress_percent = 0;
        inner.snapshot.error = None;
        inner.snapshot.visible_on_error = false;
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_launching(&self) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.last_launch_at = Some(Instant::now());
        inner.snapshot.status = "launching".into();
        inner.snapshot.downloaded_bytes = inner.snapshot.total_bytes;
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.progress_percent = 100;
        inner.snapshot.error = None;
        inner.snapshot.visible_on_error = false;
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_ready_after_launch(&self, launch_error: Option<String>) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.busy = false;
        inner.snapshot.status = "ready".into();
        inner.snapshot.downloaded_bytes = inner.snapshot.total_bytes;
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.progress_percent = 100;
        if let Some(error) = launch_error {
            inner.snapshot.error = Some(error.clone());
            inner
                .snapshot
                .set_error_notice(format!("安装包已就绪，但打开失败：{error}"));
        } else {
            inner.snapshot.error = None;
        }
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }
}

pub fn publish_snapshot(
    app: &tauri::AppHandle,
    content_label: &str,
    snapshot: &DesktopUpdateSnapshot,
) {
    let Some(content) = app.get_webview(content_label) else {
        return;
    };
    let Ok(json) = serde_json::to_string(snapshot) else {
        return;
    };
    let script = format!(
        "window.dispatchEvent(new CustomEvent('{UPDATE_EVENT_NAME}', {{ detail: {json} }}));"
    );
    let _ = content.eval(&script);
}

pub fn spawn_background_tasks(
    app: tauri::AppHandle,
    content_label: &'static str,
    coordinator: std::sync::Arc<DesktopUpdateCoordinator>,
    is_exiting: impl Fn() -> bool + Send + Sync + 'static,
) {
    // 用户要求（2026-12-11）：Debug 并存版禁止自动检查更新与自动拉起正式版安装包，避免覆盖生产环境。
    if elves_core::paths::is_debug_edition() {
        let _ = (app, content_label, coordinator, is_exiting);
        return;
    }
    let is_exiting = std::sync::Arc::new(is_exiting);
    tauri::async_runtime::spawn(async move {
        // 1. 安装完成新版首次启动后延迟 3s 清理 <= 当前版本的旧安装包与残留临时文件；
        //    清理前经 try_begin_cleanup 严格避让在途下载/检查，防止误删活跃 `.tmp*` 临时文件。
        tokio::time::sleep(STARTUP_CLEANUP_DELAY).await;
        if is_exiting() {
            return;
        }
        if let Some((dir, current, current_build)) = coordinator.try_begin_cleanup() {
            let _ = tokio::task::spawn_blocking(move || {
                updates::cleanup_obsolete_installers(&dir, &current, current_build, None, true)
            })
            .await;
            coordinator.finish_cleanup();
        }

        // 2. 启动 5s 后执行首次静默检查。
        if let Some(remaining) = STARTUP_CHECK_DELAY.checked_sub(STARTUP_CLEANUP_DELAY) {
            tokio::time::sleep(remaining).await;
        }
        if is_exiting() {
            return;
        }
        run_check(app.clone(), content_label, coordinator.clone(), false).await;

        // 3. 之后每 3 小时自动静默检查一次。
        let mut interval = tokio::time::interval(PERIODIC_CHECK_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            if is_exiting() {
                break;
            }
            if let Some((dir, current, current_build)) = coordinator.try_begin_cleanup() {
                let _ = tokio::task::spawn_blocking(move || {
                    updates::cleanup_obsolete_installers(&dir, &current, current_build, None, false)
                })
                .await;
                coordinator.finish_cleanup();
            }
            run_check(app.clone(), content_label, coordinator.clone(), false).await;
        }
    });
}

pub async fn run_check(
    app: tauri::AppHandle,
    content_label: &'static str,
    coordinator: std::sync::Arc<DesktopUpdateCoordinator>,
    manual: bool,
) -> DesktopUpdateSnapshot {
    if elves_core::paths::is_debug_edition() {
        let _ = (app, content_label, manual);
        return coordinator.snapshot();
    }
    let before = match coordinator.try_begin_check(manual) {
        Ok(snapshot) => snapshot,
        Err(snapshot) => {
            if manual {
                publish_snapshot(&app, content_label, &snapshot);
            }
            return snapshot;
        }
    };
    if manual {
        publish_snapshot(&app, content_label, &before);
    }

    let current_str = before.current_version.clone();
    let current_build = before.current_build;
    let updates_dir = coordinator.updates_dir();
    let outcome: anyhow::Result<Option<(Release, bool)>> = async {
        let Some(release) = updates::check_for(&current_str).await? else {
            return Ok(None);
        };
        if !release.newer_than_build(&current_str, current_build)? {
            return Ok(None);
        }
        let has_valid_cache = if let Some(installer) = release.installer.clone() {
            let dir = updates_dir.clone();
            tokio::task::spawn_blocking(move || {
                updates::verify_cached_installer(&installer, &dir).is_some()
            })
            .await
            .unwrap_or(false)
        } else {
            false
        };
        Ok(Some((release, has_valid_cache)))
    }
    .await;

    let after = coordinator.finish_check_result(manual, outcome);
    publish_snapshot(&app, content_label, &after);
    after
}

pub fn trigger_user_action(
    app: tauri::AppHandle,
    content_label: &'static str,
    coordinator: std::sync::Arc<DesktopUpdateCoordinator>,
) -> DesktopUpdateSnapshot {
    if elves_core::paths::is_debug_edition() {
        let _ = (app, content_label);
        return coordinator.snapshot();
    }
    match coordinator.plan_user_action() {
        ActionPlan::Noop(snapshot) => snapshot,
        ActionPlan::CheckManual => {
            let snapshot = coordinator.snapshot();
            tauri::async_runtime::spawn(async move {
                let _ = run_check(app, content_label, coordinator, true).await;
            });
            snapshot
        }
        ActionPlan::StartDownload {
            release,
            installer,
            updates_dir,
            snapshot,
        } => {
            publish_snapshot(&app, content_label, &snapshot);
            tauri::async_runtime::spawn(async move {
                execute_download_and_launch(
                    app,
                    content_label,
                    coordinator,
                    release,
                    installer,
                    updates_dir,
                )
                .await;
            });
            snapshot
        }
        ActionPlan::LaunchCachedOrRedownload {
            release,
            installer,
            updates_dir,
            snapshot,
        } => {
            publish_snapshot(&app, content_label, &snapshot);
            tauri::async_runtime::spawn(async move {
                let check_installer = installer.clone();
                let check_dir = updates_dir.clone();
                let verified = tokio::task::spawn_blocking(move || {
                    updates::verify_cached_installer(&check_installer, &check_dir)
                })
                .await
                .ok()
                .flatten();

                let Some(cached_path) = verified else {
                    // 本地缓存包已被外部清理或损坏：静默切回下载进度环重新下载（不弹正常态轻提示）。
                    let redownload_snap = coordinator.mark_cached_invalid_and_redownload();
                    publish_snapshot(&app, content_label, &redownload_snap);
                    execute_download_and_launch(
                        app,
                        content_label,
                        coordinator,
                        release,
                        installer,
                        updates_dir,
                    )
                    .await;
                    return;
                };

                let launching_snap = coordinator.mark_launching();
                publish_snapshot(&app, content_label, &launching_snap);
                let launch_result =
                    tokio::task::spawn_blocking(move || updates::launch_installer(&cached_path))
                        .await;
                let err_msg = match launch_result {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => Some(format!("{error:#}")),
                    Err(error) => Some(format!("启动任务异常：{error}")),
                };
                if err_msg.is_none() {
                    tokio::time::sleep(LAUNCH_RECOVERY_DELAY).await;
                }
                let ready_snap = coordinator.mark_ready_after_launch(err_msg);
                publish_snapshot(&app, content_label, &ready_snap);
            });
            snapshot
        }
    }
}

async fn execute_download_and_launch(
    app: tauri::AppHandle,
    content_label: &'static str,
    coordinator: std::sync::Arc<DesktopUpdateCoordinator>,
    release: Release,
    installer: Installer,
    updates_dir: PathBuf,
) {
    let app_for_progress = app.clone();
    let coord_for_progress = coordinator.clone();
    let result = updates::download_with_progress(&installer, &updates_dir, move |progress| {
        let snap = coord_for_progress.update_download_progress(progress);
        publish_snapshot(&app_for_progress, content_label, &snap);
    })
    .await;

    let downloaded_path = match result {
        Ok(path) => path,
        Err(error) => {
            let err_snap = coordinator.mark_download_failed(format!("{error:#}"));
            publish_snapshot(&app, content_label, &err_snap);
            return;
        }
    };

    // 下载更高版本或同版本热修校验落盘成功后，立即清理同目录中更旧的待装包，保证本地最多只保留最新 1 份。
    if let Some((current, current_build)) = coordinator.current_version_and_build() {
        let dir = updates_dir.clone();
        let keep_ver = release.version.clone();
        let keep_build = release.build_number.max(1);
        let _ = tokio::task::spawn_blocking(move || {
            updates::cleanup_obsolete_installers(
                &dir,
                &current,
                current_build,
                Some((&keep_ver, keep_build)),
                false,
            )
        })
        .await;
    }

    let launching_snap = coordinator.mark_launching();
    publish_snapshot(&app, content_label, &launching_snap);

    let launch_result =
        tokio::task::spawn_blocking(move || updates::launch_installer(&downloaded_path)).await;
    let err_msg = match launch_result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(format!("{error:#}")),
        Err(error) => Some(format!("启动任务异常：{error}")),
    };
    if err_msg.is_none() {
        tokio::time::sleep(LAUNCH_RECOVERY_DELAY).await;
    }
    let ready_snap = coordinator.mark_ready_after_launch(err_msg);
    publish_snapshot(&app, content_label, &ready_snap);
}

#[cfg(test)]
mod tests {
    use super::*;
    use url::Url;

    fn sample_release_with_build(version: &str, build_number: u64, with_sha: bool) -> Release {
        let parsed = Version::parse(version).unwrap();
        let name = format!("Elves-{parsed}-windows-x64-setup.exe");
        let cache_name = updates::installer_cache_name(&parsed, build_number);
        Release {
            version: parsed,
            build_number: build_number.max(1),
            page: Url::parse(&format!(
                "https://github.com/junxin367/Elves/releases/tag/v{version}"
            ))
            .unwrap(),
            installer: Some(Installer {
                url: Url::parse(&format!(
                    "https://github.com/junxin367/Elves/releases/download/v{version}/{name}"
                ))
                .unwrap(),
                name,
                cache_name,
                size: 4096,
                sha256: with_sha.then(|| "a".repeat(64)),
            }),
            manifest_url: None,
        }
    }

    fn sample_release(version: &str, with_sha: bool) -> Release {
        sample_release_with_build(version, 1, with_sha)
    }

    #[test]
    fn coordinator_transitions_cover_available_ready_error_and_silent_failures() {
        let temp = tempfile::tempdir().unwrap();
        let coord = DesktopUpdateCoordinator::with_version(temp.path().to_path_buf(), "0.1.0");

        // 1. 静默检查失败不显示红色错误入口，也不生成打扰提示
        assert!(coord.try_begin_check(false).is_ok());
        let after_silent_err =
            coord.finish_check_result(false, Err(anyhow::anyhow!("network down")));
        assert_eq!(after_silent_err.status, "idle");
        assert!(!after_silent_err.visible_on_error);
        assert!(after_silent_err.notice_message.is_none());

        // 2. 发现新版本且本地已有缓存包 -> 直接进入 ready
        assert!(coord.try_begin_check(false).is_ok());
        let ready =
            coord.finish_check_result(false, Ok(Some((sample_release("0.2.0", true), true))));
        assert_eq!(ready.status, "ready");
        assert_eq!(ready.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(ready.progress_percent, 100);

        // 3. 在 ready 态触发动作 -> 计划复验并直接拉起本地安装包
        match coord.plan_user_action() {
            ActionPlan::LaunchCachedOrRedownload { snapshot, .. } => {
                assert_eq!(snapshot.status, "launching");
            }
            _ => panic!("expected LaunchCachedOrRedownload"),
        }
        let recovered = coord.mark_ready_after_launch(None);
        assert_eq!(recovered.status, "ready");

        // 4. 发现未缓存新版本 -> available -> 下载（均不弹正常态提示）-> 失败后保留 visible_on_error 并弹出错误提示
        assert!(coord.try_begin_check(true).is_ok());
        let avail =
            coord.finish_check_result(true, Ok(Some((sample_release("0.3.0", true), false))));
        assert_eq!(avail.status, "available");
        assert!(avail.notice_message.is_none());

        match coord.plan_user_action() {
            ActionPlan::StartDownload { snapshot, .. } => {
                assert_eq!(snapshot.status, "downloading");
                assert!(snapshot.notice_message.is_none());
            }
            _ => panic!("expected StartDownload"),
        }
        let failed = coord.mark_download_failed("timeout".into());
        assert_eq!(failed.status, "error");
        assert!(failed.visible_on_error);
        assert!(failed.notice_is_error);
        assert!(
            failed
                .notice_message
                .as_deref()
                .unwrap()
                .contains("更新下载失败")
        );

        // 失败后再次点击应直接重试下载（不新增正常态提示）
        let failed_notice_seq = failed.notice_seq;
        match coord.plan_user_action() {
            ActionPlan::StartDownload { snapshot, .. } => {
                assert_eq!(snapshot.status, "downloading");
                assert_eq!(snapshot.notice_seq, failed_notice_seq);
            }
            _ => panic!("expected retry StartDownload"),
        }
        // 下载进行中：后台清理必须跳过，绝不触碰正在写入的临时文件
        assert!(coord.try_begin_cleanup().is_none());
        let _ = coord.mark_ready_after_launch(None);
        assert!(coord.try_begin_cleanup().is_some());
        coord.finish_cleanup();
    }

    #[test]
    fn manual_check_during_inflight_silent_check_upgrades_error_feedback_only() {
        let temp = tempfile::tempdir().unwrap();
        let coord = DesktopUpdateCoordinator::with_version(temp.path().to_path_buf(), "0.1.0");
        assert!(coord.try_begin_check(false).is_ok());

        // 静默检查尚在途中时用户手动点托盘“检查更新”
        let mid = coord.try_begin_check(true).unwrap_err();
        assert_eq!(mid.status, "checking");

        // 后台检查正常结束（已是最新）不弹正常态提示
        let done = coord.finish_check_result(false, Ok(None));
        assert_eq!(done.status, "idle");
        assert!(done.notice_message.is_none());
        assert!(done.state_seq > mid.state_seq);

        // 静默检查途中升级为手动检查且发生异常时，必须补发错误弹窗提示
        assert!(coord.try_begin_check(false).is_ok());
        let _ = coord.try_begin_check(true).unwrap_err();
        let failed = coord.finish_check_result(false, Err(anyhow::anyhow!("tls handshake failed")));
        assert_eq!(failed.status, "idle");
        assert!(failed.notice_is_error);
        assert!(
            failed
                .notice_message
                .as_deref()
                .unwrap()
                .contains("检查更新失败")
        );
    }

    #[test]
    fn coordinator_exposes_same_version_hotfix_build_numbers() {
        let temp = tempfile::tempdir().unwrap();
        let coord =
            DesktopUpdateCoordinator::with_version_and_build(temp.path().to_path_buf(), "0.1.3", 1);
        assert!(coord.try_begin_check(false).is_ok());
        let avail = coord.finish_check_result(
            false,
            Ok(Some((sample_release_with_build("0.1.3", 2, true), false))),
        );
        assert_eq!(avail.status, "available");
        assert_eq!(avail.current_version, "0.1.3");
        assert_eq!(avail.current_build, 1);
        assert_eq!(avail.latest_version.as_deref(), Some("0.1.3"));
        assert_eq!(avail.latest_build, Some(2));
    }
}
