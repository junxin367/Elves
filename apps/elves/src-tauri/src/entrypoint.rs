//! Elves 桌面端（`elves.exe` 与 `elves-debug.exe`）共用进程入口分发。

/// 在 Tokio、WebView 及登录 Shell PATH 水合之前极速同步处理高频无窗口 stdio 钩子子命令（~5–15ms），兼容正式版与 Debug 版。
fn try_dispatch_fast_stdio_hook() -> bool {
    // 1. 只为所属 Codex 提供可复用的无窗口 stdio 计时入口；不初始化桌面、Tokio 或代理。
    let mut os_args = std::env::args_os().skip(1);
    if os_args.next().as_deref() == Some(std::ffi::OsStr::new(elves_harness::CODEX_TIMING_HOOK_ARG))
    {
        if let Some(scope) = os_args.next().and_then(|s| s.into_string().ok()) {
            elves_harness::run_codex_timing_hook(&scope);
        }
        return true;
    }
    let mut args_iter = std::env::args();
    let _ = args_iter.next();
    match args_iter.next().as_deref() {
        // 2. 用户要求（2026-12-03）优化 Antigravity 历史编辑与额度查询响应速度：
        // 用原生无窗口 `elves.exe --agy-statusline-sink rewind|quota` 替代每次冷启 powershell.exe（单次 300–800ms）。
        Some(arg) if arg == elves_harness::AGY_STATUSLINE_SINK_ARG => {
            let mode = args_iter.next().unwrap_or_default();
            if elves_harness::run_agy_statusline_sink(&mode).is_err() {
                std::process::exit(1);
            }
            true
        }
        // 3. 用户要求（2026-12-22）：Windows 本机受管钩子复用无窗口 `elves.exe --managed-hook <hook-name>` 极速同步评估 stdin JSON，
        // 零 Python 外部依赖、零黑屏闪窗，纯同步输出 JSON 后立即退出。
        Some(arg) if arg == elves_harness::MANAGED_HOOK_EXEC_ARG => {
            let hook_name = args_iter.next().unwrap_or_default();
            elves_harness::run_managed_hook_stdio(&hook_name);
            true
        }
        _ => false,
    }
}

pub fn run() {
    if try_dispatch_fast_stdio_hook() {
        return;
    }
    // macOS 从 Finder / Dock 启动时 launchd 仅提供极简 PATH（不含 Homebrew / nvm / fnm / Antigravity 等目录）；
    // 在高频毫秒级钩子（timing-hook / statusline-sink / managed-hook）退出之后、任何子服务与多线程运行时初始化之前一次性补齐用户登录 Shell PATH。
    elves_core::macos_env::hydrate_gui_path_once();

    // 本机 Windows Claude 常驻宿主模式：`elves.exe --claude-host --session <uuid>`。
    // 用户要求：托盘退出或重启 Harness 时保活执行中的本机 Claude 会话；安装程序覆盖升级时与代理服务一并关闭。
    {
        let mut args_iter = std::env::args();
        let _ = args_iter.next();
        if args_iter.next().as_deref() == Some(elves_harness::CLAUDE_HOST_ARG) {
            let mut session = String::new();
            while let Some(arg) = args_iter.next() {
                if arg == "--session" {
                    session = args_iter.next().unwrap_or_default();
                    break;
                }
                if let Some(value) = arg.strip_prefix("--session=") {
                    session = value.to_owned();
                    break;
                }
            }
            if let Err(error) = elves_harness::run_claude_host_process(&session) {
                eprintln!("本机 Claude 宿主运行失败：{error:#}");
                std::process::exit(1);
            }
            return;
        }
    }
    // 用户要求（2026-12-11）：Debug 并存版禁止执行仅限正式版/安装器的停服、清理、迁移与 45221 代理拉起子命令，
    // 防止误传参数时关闭正在运行的正式版 elves.exe、触碰 ~/.codex-session-delete 或抢占正式版代理端口。
    #[cfg(feature = "debug-edition")]
    if let Some(blocked) = std::env::args().find(|arg| {
        matches!(
            arg.as_str(),
            "--launch-unelevated"
                | "--stop-clients"
                | "--stop-remaining-elves"
                | "--uninstall-managed-hooks"
                | "--install-harness-upgrade"
                | "--migrate-legacy-data"
        ) || arg == elves_core::local_proxy_service::PROXY_SERVICE_ARG
    }) {
        installer_output(&format!(
            "Elves Debug 并存版不支持正式安装器/代理子命令（{blocked}），已中止以避免影响正式版。"
        ));
        std::process::exit(1);
    }
    // 提权安装完成页通过此入口以当前交互桌面 Shell 令牌安全降权启动普通用户权限的 Elves，
    // 避免经 explorer.exe 启动受路径逗号、独立文件夹选项或异账户 UAC 环境变量污染影响。
    if std::env::args().any(|arg| arg == "--launch-unelevated") {
        #[cfg(windows)]
        {
            let result = (|| -> anyhow::Result<()> {
                let target = optional_path_arg("--launch-unelevated")
                    .ok_or_else(|| anyhow::anyhow!("缺少有效的绝对目标程序路径"))?;
                elves_core::windows_integration::launch_unelevated(&target)
            })();
            if let Err(error) = result {
                let detail = format!("{error:#}");
                installer_output(&format!("降权启动 Elves 失败：{detail}"));
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "installer.launch_unelevated_failed",
                    serde_json::json!({ "message": detail }),
                );
                std::process::exit(1);
            }
        }
        return;
    }
    // 用户要求（2026-12-01）：安装和卸载必须先关闭 Harness 客户端与代理管理器，再关闭服务端，
    // 避免服务端先停止导致仍打开的客户端界面变成连接失败；此入口不启动窗口、代理或 Harness 后台。
    // 若检测到高权限运行中的 Elves 进程导致当前普通权限无法关闭，返回 740 触发 NSIS 按需提权。
    if std::env::args().any(|arg| arg == "--stop-clients") {
        let report = elves_harness::stop_clients_for_installer();
        for line in report.summary_lines() {
            installer_output(&line);
        }
        if report.elevation_required {
            std::process::exit(elves_harness::ClientShutdownReport::ELEVATION_REQUIRED_EXIT_CODE);
        }
        return;
    }
    // 停服后仅清理当前 Windows 会话内残余的 Elves 与代理管理器进程并等待内核句柄释放，
    // 替代无条件跨会话 taskkill /IM，绝不触碰其他登录会话进程或其他应用。
    if std::env::args().any(|arg| arg == "--stop-remaining-elves") {
        #[cfg(windows)]
        {
            let report =
                elves_core::windows_integration::terminate_remaining_elves_in_current_session(
                    std::time::Duration::from_secs(5),
                );
            if !report.terminated_pids.is_empty() {
                let ids = report
                    .terminated_pids
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join("、");
                installer_output(&format!("已清理当前会话中残余的 Elves 进程（PID {ids}）"));
            }
            if !report.still_running_pids.is_empty() {
                let ids = report
                    .still_running_pids
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join("、");
                installer_output(&format!("以下残余进程未在等待时间内完全退出（PID {ids}）"));
            }
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "installer.stop_remaining_elves",
                serde_json::json!({
                    "terminatedPids": report.terminated_pids,
                    "stillRunningPids": report.still_running_pids,
                    "skippedOtherSessionPids": report.skipped_other_session_pids,
                    "accessDeniedPids": report.access_denied_pids,
                }),
            );
        }
        return;
    }
    // OPT-036：NSIS 真正卸载（Section "Uninstall"）时在删除 elves.exe 前按正式版台账清理全部 Elves 受管钩子与脚本目录，
    // 复用 ELVES_USER_PROFILE 定位原交互用户目录，保留用户自有钩子及 ~/.elves 会话与设置数据，离线 WSL 跳过不阻塞卸载。
    if std::env::args().any(|arg| arg == elves_harness::UNINSTALL_MANAGED_HOOKS_ARG) {
        let report = elves_harness::run_uninstall_managed_hooks_for_installer();
        for line in &report.summary_lines {
            installer_output(line);
        }
        return;
    }
    // 用户要求旧格式仅在安装阶段迁移；此入口不启动窗口、代理、CLI 或任何会话任务。
    if std::env::args().any(|arg| arg == "--install-harness-upgrade") {
        let error_file = optional_path_arg("--error-file");
        let result = (|| -> anyhow::Result<_> {
            let arguments: Vec<_> = std::env::args_os().collect();
            let parameter = |name: &str| -> anyhow::Result<std::path::PathBuf> {
                let matches: Vec<_> = arguments
                    .iter()
                    .enumerate()
                    .filter(|(_, arg)| *arg == name)
                    .collect();
                anyhow::ensure!(matches.len() == 1, "安装参数 {name} 缺失或重复");
                let value = arguments
                    .get(matches[0].0 + 1)
                    .ok_or_else(|| anyhow::anyhow!("安装参数 {name} 缺少目录"))?;
                let path = std::path::PathBuf::from(value);
                anyhow::ensure!(path.is_absolute(), "安装参数 {name} 必须是绝对目录");
                Ok(path)
            };
            elves_harness::storage_upgrade::install(
                &elves_core::paths::default_app_state_dir(),
                &parameter("--install-dir")?,
                &parameter("--package-dir")?,
            )
        })();
        match result {
            Ok(report) => {
                installer_output("Harness 数据校验与程序更新已完成。");
                // 用户要求成功安装后不积累恢复副本；清理失败单独提示，不把已提交安装报成失败。
                installer_output(&format!(
                    "更新 {} 个文件，临时备份 {} 个旧文件；已清理 {} 个安装备份目录，释放 {:.2} MiB。",
                    report.changed_files,
                    report.backup_files,
                    report.cleanup.removed_directories,
                    report.cleanup.reclaimed_bytes as f64 / (1024.0 * 1024.0),
                ));
                for warning in &report.cleanup.warnings {
                    installer_output(&format!("部分备份已保留：{warning}"));
                }
                if let Err(error) = elves_core::diagnostic_log::append_diagnostic_log_sync(
                    "installer.harness_upgrade_completed",
                    serde_json::json!({
                        "alreadyCurrent": report.already_current,
                        "changedFiles": report.changed_files,
                        "backupFiles": report.backup_files,
                        "cleanup": report.cleanup,
                    }),
                ) {
                    installer_output(&format!("安装已完成，但诊断日志写入失败：{error}"));
                }
                for (kind, count) in report.imported_records {
                    installer_output(&format!("已核对 {kind}：{count} 条记录"));
                }
            }
            Err(error) => {
                let detail = format!("{error:#}");
                let log_path = elves_core::diagnostic_log::diagnostic_log_path();
                installer_output(
                    "Harness 升级未完成，请保留现有程序、数据及安装备份并根据失败原因重试。",
                );
                installer_output(&format!("失败原因：{detail}"));
                installer_output(&format!("完整诊断日志：{}", log_path.display()));
                if let Err(log_error) = elves_core::diagnostic_log::append_diagnostic_log_sync(
                    "installer.harness_upgrade_failed",
                    serde_json::json!({ "message": detail }),
                ) {
                    installer_output(&format!("诊断日志写入失败：{log_error}"));
                }
                if let Some(path) = error_file.as_deref() {
                    write_installer_error_file(
                        path,
                        &format!(
                            "Elves 升级未能完成。\r\n\r\n失败原因：\r\n{detail}\r\n\r\n诊断日志：\r\n{}\r\n\r\n请保留现有程序、数据及安装备份，根据上述原因处理后重试安装。",
                            log_path.display()
                        ),
                    );
                }
                std::process::exit(1);
            }
        }
        return;
    }
    // 用户要求在安装包阶段识别旧版目录并单向同步配置与数据到新版 `~/.elves` 目录，
    // 不干扰其他无关应用目录；由 NSIS 调用此专用模式并按系统代码页输出安装日志。
    if std::env::args().any(|arg| arg == "--migrate-legacy-data") {
        let error_file = optional_path_arg("--error-file");
        match elves_core::legacy_migration::migrate_default_legacy_data() {
            Ok(report) => {
                for line in report.summary_lines() {
                    installer_output(&line);
                }
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "installer.legacy_data_migration",
                    &report,
                );
                if report.has_failures() {
                    if let Some(path) = error_file.as_deref() {
                        let summary = report.summary_lines().join("\r\n");
                        write_installer_error_file(
                            path,
                            &format!(
                                "旧版配置与数据同步未完成，尚未替换已安装的 Elves 程序。\r\n\r\n同步详情：\r\n{summary}\r\n\r\n请处理后重新运行安装程序。"
                            ),
                        );
                    }
                    std::process::exit(1);
                }
            }
            Err(error) => {
                let detail = format!("{error:#}");
                installer_output(&format!("旧版数据同步失败：{detail}"));
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "installer.legacy_data_migration_failed",
                    serde_json::json!({"message": detail}),
                );
                if let Some(path) = error_file.as_deref() {
                    write_installer_error_file(
                        path,
                        &format!(
                            "旧版配置与数据同步失败，尚未替换已安装的 Elves 程序。\r\n\r\n失败原因：\r\n{detail}\r\n\r\n请处理后重新运行安装程序。"
                        ),
                    );
                }
                std::process::exit(1);
            }
        }
        return;
    }
    if std::env::args().any(|arg| arg == elves_core::local_proxy_service::PROXY_SERVICE_ARG) {
        if let Err(error) = elves_core::local_proxy_service::run_service_process() {
            eprintln!("独立本地代理服务启动失败：{error:#}");
            std::process::exit(1);
        }
        return;
    }
    if let Ok(executable) = std::env::current_exe() {
        elves_harness::set_service_executable(executable);
    }
    // 用户要求（2026-12-11）：Debug 并存版支持 `--reset-debug-state` 随时从正式版 `~/.elves` 重新拷贝一份干净基线。
    #[cfg(feature = "debug-edition")]
    if std::env::args().any(|arg| arg == "--reset-debug-state") {
        let result = tokio::runtime::Runtime::new()
            .map_err(anyhow::Error::from)
            .and_then(|runtime| {
                runtime.block_on(async {
                    let source = elves_core::paths::production_app_state_dir();
                    let target = elves_core::paths::default_app_state_dir();
                    // 先核对 Debug GUI 窗口未在运行，再请求后台优雅停服，避免把仍打开的 Debug 窗口后台停掉并删库。
                    elves_core::debug_baseline::ensure_debug_client_not_running(&target)?;
                    let shutdown =
                        elves_harness::prepare_service_shutdown_status("debug_reset").await?;
                    match shutdown["status"].as_str() {
                        Some("stopped" | "not_running") => {}
                        _ => {
                            let msg = shutdown["message"]
                                .as_str()
                                .unwrap_or("Elves Debug 后台尚未停止，请先退出 Elves Debug 后重试");
                            anyhow::bail!("{msg}");
                        }
                    }
                    elves_core::debug_baseline::reset_debug_baseline(&source, &target)
                })
            });
        match result {
            Ok(report) => {
                installer_output(&format!(
                    "已重置 Elves Debug 状态目录（settings={}, harness.db={}）。",
                    if report.copied_settings {
                        "已同步"
                    } else {
                        "默认"
                    },
                    if report.copied_harness_db {
                        "已同步"
                    } else {
                        "新建"
                    },
                ));
                for warning in &report.warnings {
                    installer_output(&format!("提示：{warning}"));
                }
            }
            Err(error) => {
                installer_output(&format!("重置 Elves Debug 状态失败：{error:#}"));
                std::process::exit(1);
            }
        }
        return;
    }
    // Debug 版首次在默认 `~/.elves-debug` 启动时自动从正式版 `~/.elves` 只读拷贝项目与配置基线（不阻塞启动）。
    #[cfg(feature = "debug-edition")]
    if !std::env::args().any(|arg| arg == "--prepare-shutdown") {
        match elves_core::debug_baseline::ensure_debug_baseline_if_needed() {
            Ok(report) => {
                if report.copied_settings || report.copied_harness_db || !report.warnings.is_empty()
                {
                    let _ = elves_core::diagnostic_log::append_diagnostic_log(
                        "debug_edition.baseline_seeded",
                        &report,
                    );
                }
            }
            Err(error) => {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "debug_edition.baseline_seed_failed",
                    serde_json::json!({ "message": format!("{error:#}") }),
                );
            }
        }
    }
    // 用户要求只安装独立客户端：后台及升级退出 helper 由同一个 EXE 的专用模式承载。
    if std::env::args().any(|arg| arg == "--prepare-shutdown" || arg == "--harness-service") {
        let shutdown = std::env::args().any(|arg| arg == "--prepare-shutdown");
        let result = tokio::runtime::Runtime::new()
            .map_err(anyhow::Error::from)
            .and_then(|runtime| {
                runtime.block_on(async {
                    if shutdown {
                        // 安装与卸载共用这个入口，两者都一律放行；卸载只改提示文字（任务同样在后台执行完，
                        // 但卸载后不会再有 Elves 接上）。NSIS 卸载时传 --shutdown-mode=uninstall，旧版忽略该参数。
                        let reason =
                            if std::env::args().any(|arg| arg == "--shutdown-mode=uninstall") {
                                "uninstall"
                            } else {
                                "installer"
                            };
                        let response =
                            elves_harness::prepare_service_shutdown_status(reason).await?;
                        // 安装器需要看到真实的关停边界；不能把 stdio handoff、旧服务版本、
                        // active 会话和未知状态都折叠成“Codex 正在执行”。
                        report_installer_shutdown(&response);
                        match response["status"].as_str() {
                            Some("stopped" | "not_running") => {}
                            Some("busy") => {
                                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                                    "harness.installer_shutdown_busy",
                                    serde_json::json!({
                                        "status":"busy",
                                        "message":response["message"]
                                    }),
                                );
                                std::process::exit(elves_harness::SERVICE_SHUTDOWN_BUSY_EXIT_CODE);
                            }
                            _ => {
                                let message = response["message"]
                                    .as_str()
                                    .unwrap_or("远程后台未确认安全退出，请等待当前任务完成后重试");
                                anyhow::bail!("{message}");
                            }
                        }
                    } else {
                        #[cfg(windows)]
                        {
                            let root = crate::bundled_tools::prepare(
                                &elves_core::paths::default_app_state_dir(),
                            )?;
                            elves_core::tool_runtime::register_bundled_root(root);
                        }
                        elves_harness::run_service().await?;
                    }
                    Ok(())
                })
            });
        if let Err(error) = result {
            if shutdown {
                installer_output(&format!("Elves 关停检查失败：{error:#}"));
            }
            let _ = elves_core::diagnostic_log::append_diagnostic_log(
                "harness.service_failed",
                serde_json::json!({"message":format!("{error:#}")}),
            );
            std::process::exit(1);
        }
        return;
    }
    #[cfg(windows)]
    let remote_debugging_port_spec =
        match crate::devtools_debug::parse_remote_debugging_port_spec(std::env::args()) {
            Ok(spec) => spec,
            Err(error) => {
                // 在拉起本地代理与守护进程前先校验命令行参数，避免非法参数白白启动后台服务。
                crate::desktop::show_startup_error(&error.to_string());
                std::process::exit(1);
            }
        };
    #[cfg(all(windows, feature = "debug-edition"))]
    let replay_url_spec = match crate::devtools_debug::parse_replay_url_spec(std::env::args()) {
        Ok(spec) => spec,
        Err(error) => {
            crate::desktop::show_startup_error(&error.to_string());
            std::process::exit(1);
        }
    };
    // 本地代理拉起与守护已移入 desktop::run() 单实例门禁与建窗之后的异步任务，
    // 避免单实例唤回白跑端口探测，也避免启动主线程被临时 Tokio Runtime 与代理检查同步阻塞。
    #[cfg(all(windows, feature = "debug-edition"))]
    if let Err(error) = crate::desktop::run(remote_debugging_port_spec, replay_url_spec) {
        crate::desktop::show_startup_error(&error.to_string());
        std::process::exit(1);
    }
    #[cfg(all(windows, not(feature = "debug-edition")))]
    if let Err(error) = crate::desktop::run(remote_debugging_port_spec) {
        crate::desktop::show_startup_error(&error.to_string());
        std::process::exit(1);
    }

    #[cfg(target_os = "macos")]
    if let Err(error) = crate::macos::run() {
        eprintln!("Elves macOS 客户端启动失败：{error:#}");
        std::process::exit(1);
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    eprintln!("Elves currently supports Windows and macOS.");
}

/// 用户要求（2026-11-21）：安装器只做一次关停检查，不再轮询 150 次，并把 Harness 返回的状态、每条说明
/// 和完整日志位置直接写进安装日志。新版 Harness 一律放行（第二次确认）：执行中的 Codex 留在私有服务里
/// 继续，没有执行中的会话时 Codex 一并关闭；等待审批、随退出中断和已保存待续的工作逐条列出。
/// busy 只会来自尚未升级的旧版 Harness。NSIS 详情列表会截断长行，所以每条说明单独一行。
/// 第三次确认：安装程序自己关闭 Elves，不论这里的结论如何都不再中止安装（见 Elves.nsi `PrepareShutdown`）；
/// 后台端点失效时列出的剩余进程来自 helper 自己的检查，对应诊断事件 `harness.shutdown_not_running`。
fn report_installer_shutdown(response: &serde_json::Value) {
    let status = response["status"].as_str().unwrap_or("unknown");
    let summary = match status {
        "stopped" if response["codex"] == "continuing" => {
            "Harness 已停止，执行中的 Codex 任务留在后台继续".to_owned()
        }
        "stopped" if response["message"].is_string() => {
            "Harness 已停止，Codex 已一并关闭".to_owned()
        }
        "stopped" => "已确认空闲，Harness 与 Codex 已一并关闭".to_owned(),
        "not_running" => "Elves 后台未运行".to_owned(),
        "busy" => format!(
            "正在运行的旧版 Elves 未停止（{}，Codex 连接：{}）",
            response["reason"].as_str().unwrap_or("busy"),
            response["transport"].as_str().unwrap_or("未知")
        ),
        other => format!("未确认（{other}）"),
    };
    installer_output(&format!("Elves 关停检查：{summary}"));
    for line in response["message"].as_str().unwrap_or("").lines() {
        if !line.trim().is_empty() {
            installer_output(line);
        }
    }
    let event = match status {
        "stopped" if response["message"].is_string() => "harness.shutdown_confirmed",
        "not_running" if response["message"].is_string() => "harness.shutdown_not_running",
        "stopped" | "not_running" => return,
        _ => "harness.shutdown_blocked",
    };
    installer_output(&format!(
        "完整记录：{}（事件 {event}）",
        elves_core::diagnostic_log::diagnostic_log_path().display()
    ));
}

/// NSIS 的 nsExec::ExecToLog 按系统 ANSI 代码页解码子进程输出，直接写 UTF-8 会出现
/// “鍏冲仠璇婃柇”这类乱码；输出到管道时先转换为 CP_ACP，在终端运行时保持 UTF-8。
fn installer_output(line: &str) {
    #[cfg(windows)]
    use std::io::IsTerminal;
    use std::io::Write;
    let mut stderr = std::io::stderr();
    #[cfg(windows)]
    if !stderr.is_terminal() {
        let mut bytes = ansi_code_page_bytes(line);
        bytes.extend_from_slice(b"\r\n");
        let _ = stderr.write_all(&bytes);
        let _ = stderr.flush();
        return;
    }
    let _ = writeln!(stderr, "{line}");
}

fn optional_path_arg(name: &str) -> Option<std::path::PathBuf> {
    let arguments: Vec<_> = std::env::args_os().collect();
    let index = arguments.iter().position(|arg| arg == name)?;
    let value = arguments.get(index + 1)?;
    let path = std::path::PathBuf::from(value);
    path.is_absolute().then_some(path)
}

/// 写出无 BOM 的 UTF-16LE 文本供 Unicode NSIS 安装器通过 `FileReadUTF16LE` 逐行读取并在失败弹窗中完整展示，
/// 避免窄安装日志列表把关键失败原因截断。
fn write_installer_error_file(path: &std::path::Path, text: &str) {
    let mut bytes = Vec::with_capacity(text.len() * 2);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let _ = std::fs::write(path, bytes);
}

#[cfg(windows)]
fn ansi_code_page_bytes(text: &str) -> Vec<u8> {
    use windows_sys::Win32::Globalization::{CP_ACP, WideCharToMultiByte};
    let wide: Vec<u16> = text.encode_utf16().collect();
    let Ok(wide_len) = i32::try_from(wide.len()) else {
        return text.as_bytes().to_vec();
    };
    if wide_len == 0 {
        return Vec::new();
    }
    // 第一次调用只取所需长度，第二次写入；任一步失败都退回原始 UTF-8，至少保留可复制的内容。
    let size = unsafe {
        WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
            std::ptr::null_mut(),
        )
    };
    if size <= 0 {
        return text.as_bytes().to_vec();
    }
    let mut bytes = vec![0u8; size as usize];
    let written = unsafe {
        WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            bytes.as_mut_ptr(),
            size,
            std::ptr::null(),
            std::ptr::null_mut(),
        )
    };
    if written <= 0 {
        return text.as_bytes().to_vec();
    }
    bytes.truncate(written as usize);
    bytes
}
