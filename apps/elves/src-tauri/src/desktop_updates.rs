//! PC 独立客户端自动更新状态机、定时静默检查、启动清理、流式下载广播与本地安装包复用拉起。
//!
//! 用户要求（2026-12-07）：
//! - 全程无页面内更新弹窗，仅通过主导航「设置」上方按钮（含版本号角标与圆形进度环）及顶部轻提示交互；
//! - 平时无更新隐藏，仅发现新版本 / 下载中 / 校验中 / 已下载待安装 / 下载失败时显示；
//! - 顶栏「帮助」菜单与系统托盘均提供手动「检查更新」入口，启动 3s 清理 <= 当前版本旧包，5s 首次静默检查，之后每 6h 检查一次；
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
const PERIODIC_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3600);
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
    pub latest_version: Option<String>,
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
    pub fn initial(current_version: &str) -> Self {
        Self {
            state_seq: 0,
            status: "idle".into(),
            current_version: current_version.to_owned(),
            latest_version: None,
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

    fn set_notice(&mut self, message: impl Into<String>, is_error: bool) {
        self.notice_seq = self.notice_seq.saturating_add(1);
        self.notice_message = Some(message.into());
        self.notice_is_error = is_error;
    }
}

struct CoordinatorInner {
    updates_dir: PathBuf,
    current_version: String,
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
        Self::with_version(desktop_data_dir, env!("CARGO_PKG_VERSION"))
    }

    pub fn with_version(desktop_data_dir: PathBuf, current_version: &str) -> Self {
        Self {
            inner: Mutex::new(CoordinatorInner {
                updates_dir: desktop_data_dir.join(UPDATES_SUBDIR),
                current_version: current_version.to_owned(),
                snapshot: DesktopUpdateSnapshot::initial(current_version),
                release: None,
                busy: false,
                checking_in_flight: false,
                pending_manual_feedback: false,
                last_launch_at: None,
            }),
        }
    }

    pub fn snapshot(&self) -> DesktopUpdateSnapshot {
        self.inner.lock().unwrap().snapshot.clone()
    }

    pub fn updates_dir(&self) -> PathBuf {
        self.inner.lock().unwrap().updates_dir.clone()
    }

    pub fn current_semver(&self) -> Option<Version> {
        let current = self.inner.lock().unwrap().current_version.clone();
        Version::parse(&current).ok()
    }

    /// 清理前获取独占占位：若当前已有检查、下载、校验或拉起任务在途，立即返回 `None` 跳过本轮清理，
    /// 避免在 Windows 共享删除语义下误删正在写入的 `.tmp*` 下载临时文件导致 `persist` 失败。
    fn try_begin_cleanup(&self) -> Option<(PathBuf, Version)> {
        let mut inner = self.inner.lock().unwrap();
        if inner.busy {
            return None;
        }
        let current = Version::parse(&inner.current_version).ok()?;
        inner.busy = true;
        Some((inner.updates_dir.clone(), current))
    }

    fn finish_cleanup(&self) {
        self.inner.lock().unwrap().busy = false;
    }

    fn try_begin_check(&self, manual: bool) -> Result<DesktopUpdateSnapshot, DesktopUpdateSnapshot> {
        let mut inner = self.inner.lock().unwrap();
        if inner.busy {
            if manual {
                if inner.checking_in_flight {
                    // 在途静默检查期间收到手动检查请求：将其升级为需要手动结果反馈，避免吞掉提示。
                    inner.pending_manual_feedback = true;
                    if inner.snapshot.status == "idle" {
                        inner.snapshot.status = "checking".into();
                        inner.snapshot.error = None;
                        inner.snapshot.bump_seq();
                    }
                } else if inner.snapshot.status == "downloading" {
                    let pct = inner.snapshot.progress_percent.min(99);
                    let ver = inner
                        .snapshot
                        .latest_version
                        .clone()
                        .unwrap_or_default();
                    inner.snapshot.set_notice(
                        format!("正在下载 v{ver}：{pct}%，下载完成后将自动打开安装程序"),
                        false,
                    );
                    inner.snapshot.bump_seq();
                } else if inner.snapshot.status == "verifying" {
                    inner
                        .snapshot
                        .set_notice("安装包下载完成，正在校验完整性…", false);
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
        let current = inner.current_version.clone();
        match outcome {
            Ok(Some((release, has_valid_cache))) => {
                let version_str = release.version.to_string();
                let Some(installer) = release.installer.clone() else {
                    if effective_manual {
                        if inner.snapshot.status == "checking" {
                            inner.snapshot.status = "idle".into();
                        }
                        inner.snapshot.set_notice(
                            format!("发现新版本 v{version_str}，但该发行版暂未提供 Windows 安装包"),
                            true,
                        );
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
                        inner.snapshot.set_notice(
                            format!("发现新版本 v{version_str}，但缺少可校验的 SHA-256 摘要，请前往 GitHub 手动下载"),
                            true,
                        );
                    } else if inner.snapshot.status == "checking" {
                        inner.snapshot.status = "idle".into();
                    }
                    inner.snapshot.bump_seq();
                    return inner.snapshot.clone();
                }

                inner.release = Some(release);
                inner.snapshot.latest_version = Some(version_str.clone());
                inner.snapshot.installer_name = Some(installer.name.clone());
                inner.snapshot.total_bytes = installer.size;
                inner.snapshot.bytes_per_second = 0;
                inner.snapshot.error = None;
                inner.snapshot.visible_on_error = false;
                if has_valid_cache {
                    inner.snapshot.status = "ready".into();
                    inner.snapshot.downloaded_bytes = installer.size;
                    inner.snapshot.progress_percent = 100;
                    if effective_manual {
                        inner.snapshot.set_notice(
                            format!("v{version_str} 安装包已就绪，点击左侧更新图标即可直接安装"),
                            false,
                        );
                    }
                } else {
                    inner.snapshot.status = "available".into();
                    inner.snapshot.downloaded_bytes = 0;
                    inner.snapshot.progress_percent = 0;
                    if effective_manual {
                        inner.snapshot.set_notice(
                            format!("发现新版本 v{version_str}，点击左侧更新图标即可下载"),
                            false,
                        );
                    }
                }
                inner.snapshot.bump_seq();
            }
            Ok(None) => {
                inner.release = None;
                inner.snapshot.status = "idle".into();
                inner.snapshot.latest_version = None;
                inner.snapshot.installer_name = None;
                inner.snapshot.downloaded_bytes = 0;
                inner.snapshot.total_bytes = 0;
                inner.snapshot.bytes_per_second = 0;
                inner.snapshot.progress_percent = 0;
                inner.snapshot.error = None;
                inner.snapshot.visible_on_error = false;
                if effective_manual {
                    inner
                        .snapshot
                        .set_notice(format!("当前已是最新版本 v{current}"), false);
                }
                inner.snapshot.bump_seq();
            }
            Err(error) => {
                if inner.snapshot.status == "checking" {
                    inner.snapshot.status = "idle".into();
                }
                if effective_manual {
                    inner
                        .snapshot
                        .set_notice(format!("检查更新失败：{error:#}"), true);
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
                    inner.snapshot.set_notice("当前发行版缺少可下载的 Windows 安装包", true);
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
                let version = release.version.to_string();
                inner
                    .snapshot
                    .set_notice(format!("开始下载 Elves v{version}…"), false);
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

    fn update_download_progress(&self, progress: updates::DownloadProgress) -> DesktopUpdateSnapshot {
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
            .set_notice(format!("更新下载失败：{message}"), true);
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_cached_invalid_and_redownload(&self, version: &str) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.snapshot.status = "downloading".into();
        inner.snapshot.downloaded_bytes = 0;
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.progress_percent = 0;
        inner.snapshot.error = None;
        inner.snapshot.visible_on_error = false;
        inner.snapshot.set_notice(
            format!("本地安装包已失效，正在重新下载 v{version}…"),
            false,
        );
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }

    fn mark_launching(&self, notice_text: String) -> DesktopUpdateSnapshot {
        let mut inner = self.inner.lock().unwrap();
        inner.last_launch_at = Some(Instant::now());
        inner.snapshot.status = "launching".into();
        inner.snapshot.downloaded_bytes = inner.snapshot.total_bytes;
        inner.snapshot.bytes_per_second = 0;
        inner.snapshot.progress_percent = 100;
        inner.snapshot.error = None;
        inner.snapshot.visible_on_error = false;
        inner.snapshot.set_notice(notice_text, false);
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
                .set_notice(format!("安装包已就绪，但打开失败：{error}"), true);
        } else {
            inner.snapshot.error = None;
        }
        inner.snapshot.bump_seq();
        inner.snapshot.clone()
    }
}

pub fn publish_snapshot(app: &tauri::AppHandle, content_label: &str, snapshot: &DesktopUpdateSnapshot) {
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
    let is_exiting = std::sync::Arc::new(is_exiting);
    tauri::async_runtime::spawn(async move {
        // 1. 安装完成新版首次启动后延迟 3s 清理 <= 当前版本的旧安装包与残留临时文件；
        //    清理前经 try_begin_cleanup 严格避让在途下载/检查，防止误删活跃 `.tmp*` 临时文件。
        tokio::time::sleep(STARTUP_CLEANUP_DELAY).await;
        if is_exiting() {
            return;
        }
        if let Some((dir, current)) = coordinator.try_begin_cleanup() {
            let _ = tokio::task::spawn_blocking(move || {
                updates::cleanup_obsolete_installers(&dir, &current, None, true)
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

        // 3. 之后每 6 小时自动静默检查一次。
        let mut interval = tokio::time::interval(PERIODIC_CHECK_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            if is_exiting() {
                break;
            }
            if let Some((dir, current)) = coordinator.try_begin_cleanup() {
                let _ = tokio::task::spawn_blocking(move || {
                    updates::cleanup_obsolete_installers(&dir, &current, None, false)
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
    let updates_dir = coordinator.updates_dir();
    let outcome: anyhow::Result<Option<(Release, bool)>> = async {
        let Some(release) = updates::check().await? else {
            return Ok(None);
        };
        if !release.newer_than(&current_str)? {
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
                execute_download_and_launch(app, content_label, coordinator, release, installer, updates_dir).await;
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
                let version = release.version.to_string();
                let check_installer = installer.clone();
                let check_dir = updates_dir.clone();
                let verified = tokio::task::spawn_blocking(move || {
                    updates::verify_cached_installer(&check_installer, &check_dir)
                })
                .await
                .ok()
                .flatten();

                let Some(cached_path) = verified else {
                    // 本地缓存包已被外部清理或损坏：自动提示并无缝重新下载。
                    let redownload_snap = coordinator.mark_cached_invalid_and_redownload(&version);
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

                let launching_snap = coordinator.mark_launching(format!(
                    "正在打开已下载的 v{version} 安装包…"
                ));
                publish_snapshot(&app, content_label, &launching_snap);
                let launch_result = tokio::task::spawn_blocking(move || {
                    updates::launch_installer(&cached_path)
                })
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

    // 下载更高版本校验落盘成功后，立即清理同目录中更旧的待装包，保证本地最多只保留最新 1 份。
    if let Some(current) = coordinator.current_semver() {
        let dir = updates_dir.clone();
        let keep = release.version.clone();
        let _ = tokio::task::spawn_blocking(move || {
            updates::cleanup_obsolete_installers(&dir, &current, Some(&keep), false)
        })
        .await;
    }

    let version = release.version.to_string();
    let launching_snap = coordinator.mark_launching(format!(
        "v{version} 下载完成，正在打开安装程序…"
    ));
    publish_snapshot(&app, content_label, &launching_snap);

    let launch_result = tokio::task::spawn_blocking(move || {
        updates::launch_installer(&downloaded_path)
    })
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use url::Url;

    fn sample_release(version: &str, with_sha: bool) -> Release {
        let parsed = Version::parse(version).unwrap();
        let name = format!("Elves-{parsed}-windows-x64-setup.exe");
        Release {
            version: parsed,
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
                size: 4096,
                sha256: with_sha.then(|| "a".repeat(64)),
            }),
        }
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
        let ready = coord.finish_check_result(false, Ok(Some((sample_release("0.2.0", true), true))));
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

        // 4. 发现未缓存新版本 -> available -> 下载 -> 失败后保留 visible_on_error 供一键重试
        assert!(coord.try_begin_check(true).is_ok());
        let avail =
            coord.finish_check_result(true, Ok(Some((sample_release("0.3.0", true), false))));
        assert_eq!(avail.status, "available");
        assert!(avail.notice_message.as_deref().unwrap().contains("0.3.0"));

        match coord.plan_user_action() {
            ActionPlan::StartDownload { snapshot, .. } => {
                assert_eq!(snapshot.status, "downloading");
            }
            _ => panic!("expected StartDownload"),
        }
        let failed = coord.mark_download_failed("timeout".into());
        assert_eq!(failed.status, "error");
        assert!(failed.visible_on_error);
        assert!(failed.notice_is_error);

        // 失败后再次点击应直接重试下载
        match coord.plan_user_action() {
            ActionPlan::StartDownload { snapshot, .. } => {
                assert_eq!(snapshot.status, "downloading");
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
    fn manual_check_during_inflight_silent_check_upgrades_feedback() {
        let temp = tempfile::tempdir().unwrap();
        let coord = DesktopUpdateCoordinator::with_version(temp.path().to_path_buf(), "0.1.0");
        assert!(coord.try_begin_check(false).is_ok());

        // 静默检查尚在途中时用户手动点托盘“检查更新”
        let mid = coord.try_begin_check(true).unwrap_err();
        assert_eq!(mid.status, "checking");

        // 后台检查完成后（即使原参数 manual=false）也必须补发手动检查结果提示
        let done = coord.finish_check_result(false, Ok(None));
        assert_eq!(done.status, "idle");
        assert!(done.notice_message.as_deref().unwrap().contains("已是最新版本"));
        assert!(done.state_seq > mid.state_seq);
    }
}
