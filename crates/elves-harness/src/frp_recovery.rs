use std::path::Path;

use super::frp_tunnel::Saved;

fn matching_mapping(text: &str, saved: &Saved) -> bool {
    let Ok(config) = text.parse::<toml::Value>() else {
        return false;
    };
    let Some(proxies) = config.get("proxies").and_then(toml::Value::as_array) else {
        return false;
    };
    if proxies.len() != 1 {
        return false;
    }
    let proxy = &proxies[0];
    let token = config
        .get("auth")
        .and_then(|auth| auth.get("token"))
        .and_then(toml::Value::as_str);
    config.get("serverAddr").and_then(toml::Value::as_str)
        == Some(saved.config.server_addr.as_str())
        && config.get("serverPort").and_then(toml::Value::as_integer)
            == Some(i64::from(saved.config.server_port))
        && token.is_some_and(|token| super::constant_time_eq(token, &saved.token))
        && proxy.get("type").and_then(toml::Value::as_str) == Some("tcp")
        && proxy
            .get("name")
            .and_then(toml::Value::as_str)
            .is_some_and(|name| name.starts_with("elves-"))
        && proxy.get("localIP").and_then(toml::Value::as_str) == Some("127.0.0.1")
        && proxy.get("remotePort").and_then(toml::Value::as_integer)
            == Some(i64::from(saved.config.remote_port))
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) async fn release_local_mapping(_: &Path, _: &Path, _: &Saved) -> anyhow::Result<usize> {
    Ok(0)
}

#[cfg(any(target_os = "macos", test))]
fn parse_unix_ps_pid_and_command(line: &str) -> Option<(u32, &str)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let split_idx = trimmed.find(char::is_whitespace)?;
    let pid = trimmed[..split_idx].parse::<u32>().ok()?;
    let command = trimmed[split_idx..].trim();
    if pid == 0 || command.is_empty() {
        return None;
    }
    Some((pid, command))
}

#[cfg(any(target_os = "macos", test))]
fn extract_unix_frpc_config_arg(
    command_line: &str,
    candidate_programs: &[String],
) -> Option<(String, String)> {
    let trimmed = command_line.trim();
    for candidate in candidate_programs {
        if candidate.is_empty() {
            continue;
        }
        let Some(rest) = trimmed.strip_prefix(candidate.as_str()) else {
            continue;
        };
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let args_str = rest.trim();
        let config = if let Some(after) = args_str.strip_prefix("-c") {
            after
                .starts_with(char::is_whitespace)
                .then(|| after.trim())?
        } else if let Some(after) = args_str.strip_prefix("--config=") {
            after.trim()
        } else if let Some(after) = args_str.strip_prefix("--config") {
            after
                .starts_with(char::is_whitespace)
                .then(|| after.trim())?
        } else {
            continue;
        };
        let cleaned = config
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| config.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .unwrap_or(config)
            .trim();
        if !cleaned.is_empty() {
            return Some((candidate.clone(), cleaned.to_owned()));
        }
    }
    None
}

#[cfg(target_os = "macos")]
async fn unix_pid_matches_command(pid: u32, expected_command: &str) -> bool {
    use std::process::Stdio;
    use std::time::Duration;

    let mut command = crate::process::hidden_tokio_command("/bin/ps");
    command
        .args(["-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(3), command.output()).await
    else {
        return false;
    };
    output.status.success()
        && String::from_utf8_lossy(&output.stdout).trim() == expected_command.trim()
}

#[cfg(target_os = "macos")]
async fn terminate_verified_unix_frpc(pid: u32, expected_command: &str) -> bool {
    use std::process::Stdio;
    use std::time::Duration;

    if !unix_pid_matches_command(pid, expected_command).await {
        return false;
    }
    let pid_str = pid.to_string();
    let term_ok = crate::process::hidden_command("/bin/kill")
        .args(["-TERM", &pid_str])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !term_ok {
        return false;
    }
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let still_alive = crate::process::hidden_command("/bin/kill")
            .args(["-0", &pid_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !still_alive {
            return true;
        }
    }
    if !unix_pid_matches_command(pid, expected_command).await {
        return true;
    }
    crate::process::hidden_command("/bin/kill")
        .args(["-KILL", &pid_str])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[cfg(target_os = "macos")]
pub(super) async fn release_local_mapping(
    directory: &Path,
    program: &Path,
    saved: &Saved,
) -> anyhow::Result<usize> {
    use anyhow::Context;
    use std::process::Stdio;
    use std::time::Duration;

    let Ok(expected_program) = program.canonicalize() else {
        return Ok(0);
    };
    let mut candidate_programs = vec![expected_program.to_string_lossy().into_owned()];
    let raw_program = program.to_string_lossy().into_owned();
    if !candidate_programs.contains(&raw_program) {
        candidate_programs.push(raw_program);
    }

    let mut command = crate::process::hidden_tokio_command("/bin/ps");
    command
        .args(["-axo", "pid=,command="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .context("核对本机旧 FRP 映射超时")??;
    anyhow::ensure!(
        output.status.success(),
        "无法核对本机旧 FRP 映射，未停止任何未知进程"
    );

    let roots = [
        directory.join("remote-access-frp"),
        directory.join("remote-access-secrets/frp-test"),
    ];
    let self_pid = std::process::id();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut released = 0;
    for line in stdout.lines() {
        let Some((pid, cmd_line)) = parse_unix_ps_pid_and_command(line) else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        let Some((matched_prog, config_raw)) =
            extract_unix_frpc_config_arg(cmd_line, &candidate_programs)
        else {
            continue;
        };
        if Path::new(&matched_prog).canonicalize().ok().as_ref() != Some(&expected_program) {
            continue;
        }
        let Ok(config_path) = Path::new(&config_raw).canonicalize() else {
            continue;
        };
        if !roots
            .iter()
            .filter_map(|root| root.canonicalize().ok())
            .any(|root| config_path.starts_with(root))
        {
            continue;
        }
        if !std::fs::metadata(&config_path).is_ok_and(|meta| meta.len() <= 64 * 1024) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&config_path) else {
            continue;
        };
        if matching_mapping(&text, saved) && terminate_verified_unix_frpc(pid, cmd_line).await {
            released += 1;
        }
    }
    Ok(released)
}

#[cfg(windows)]
pub(super) async fn release_local_mapping(
    directory: &Path,
    program: &Path,
    saved: &Saved,
) -> anyhow::Result<usize> {
    use anyhow::Context;
    use std::process::Stdio;
    use std::time::Duration;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Process {
        id: u32,
        created: u64,
        image: String,
        command_line: String,
    }
    // 用户要求减少 Harness 内部无必要的 PowerShell 冷启动（`Get-CimInstance Win32_Process` 耗时约 600~900ms）：
    // 先复用 `elves_core::windows_integration::enumerate_processes`（Win32 内核快照 < 1ms）检查是否存在 `frpc.exe`，
    // 无残留进程时直接短路返回，仅在确实存在 `frpc.exe` 时才采集完整命令行做归属校验。
    let existing = elves_core::windows_integration::enumerate_processes();
    if !existing.is_empty()
        && !existing
            .iter()
            .any(|p| p.exe_file.eq_ignore_ascii_case("frpc.exe"))
    {
        return Ok(0);
    }

    // Enumerate only. The pinned native process handle below checks creation time
    // again before termination, so a recycled PID cannot select a new process.
    let script = r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$rows = @(Get-CimInstance Win32_Process -Filter "Name = 'frpc.exe'" | ForEach-Object {
    try {
        $item = Get-Process -Id $_.ProcessId -ErrorAction Stop
        if ($_.ExecutablePath -and $_.CommandLine) {
            [pscustomobject]@{ id = $_.ProcessId; created = $item.StartTime.ToFileTimeUtc(); image = $_.ExecutablePath; commandLine = $_.CommandLine }
        }
    } catch {}
})
ConvertTo-Json -InputObject $rows -Compress
"#;
    let mut command = crate::process::hidden_tokio_command("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .context("核对本机旧 FRP 映射超时")??;
    anyhow::ensure!(
        output.status.success(),
        "无法核对本机旧 FRP 映射，未停止任何未知进程"
    );
    let processes: Vec<Process> =
        serde_json::from_slice(&output.stdout).context("无法读取旧 FRP 映射归属")?;
    let expected_program = program.canonicalize()?;
    let legacy_program = directory
        .join("tools/frp/0.54.0/frpc.exe")
        .canonicalize()
        .ok();
    let roots = [
        directory.join("remote-access-frp"),
        directory.join("remote-access-secrets/frp-test"),
    ];
    let mut released = 0;
    for process in processes {
        let Ok(image) = Path::new(&process.image).canonicalize() else {
            continue;
        };
        if image != expected_program {
            // Upgrading the managed client must also release the previously
            // shipped 0.54.0 mapping, but never trust an arbitrary old binary.
            use sha2::{Digest, Sha256};
            if legacy_program.as_ref() != Some(&image)
                || !std::fs::metadata(&image).is_ok_and(|metadata| metadata.len() == 14_196_736)
                || !std::fs::read(&image).is_ok_and(|bytes| {
                    format!("{:x}", Sha256::digest(bytes))
                        == "15846490706281424a0f5b0b7d3e6ea92173dbeaf6a10a566f4dc8a6a1e977bb"
                })
            {
                continue;
            }
        }
        let Some(path) = config_argument(&process.command_line) else {
            continue;
        };
        let Ok(path) = Path::new(&path).canonicalize() else {
            continue;
        };
        if !roots
            .iter()
            .filter_map(|root| root.canonicalize().ok())
            .any(|root| path.starts_with(root))
        {
            continue;
        }
        if !std::fs::metadata(&path).is_ok_and(|meta| meta.len() <= 64 * 1024) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        if matching_mapping(&text, saved)
            && elves_core::windows_integration::terminate_process_verified(
                process.id,
                elves_core::windows_integration::TerminateVerifiedOptions {
                    expected_created: Some(process.created),
                    exit_code: 0,
                    wait_timeout: None,
                    check_exit_code_before_terminate: false,
                },
            ) == elves_core::windows_integration::TerminateVerifiedOutcome::Terminated
        {
            released += 1;
        }
    }
    Ok(released)
}

#[cfg(windows)]
fn config_argument(command: &str) -> Option<String> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::UI::Shell::CommandLineToArgvW;
    use windows::core::PCWSTR;
    let wide: Vec<u16> = command.encode_utf16().chain(Some(0)).collect();
    let mut count = 0;
    unsafe {
        let args = CommandLineToArgvW(PCWSTR(wide.as_ptr()), &mut count);
        if args.is_null() {
            return None;
        }
        let values: Option<Vec<String>> = std::slice::from_raw_parts(args, count as usize)
            .iter()
            .map(|arg| arg.to_string().ok())
            .collect();
        let _ = LocalFree(HLOCAL(args.cast()));
        let values = values?;
        if values.len() == 3 && matches!(values[1].as_str(), "-c" | "--config") {
            return Some(values[2].clone());
        }
        if values.len() == 2 {
            return values[1].strip_prefix("--config=").map(str::to_owned);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frp_recovery_only_selects_the_same_single_owned_mapping() {
        let saved = Saved {
            config: super::super::frp_tunnel::Config {
                server_addr: "relay.example.com".into(),
                server_port: 7000,
                remote_port: 39399,
                ..Default::default()
            },
            token: "test-secret".into(),
            ..Default::default()
        };
        let config = r#"serverAddr = "relay.example.com"
serverPort = 7000
auth.token = "test-secret"
[[proxies]]
name = "elves-test"
type = "tcp"
localIP = "127.0.0.1"
localPort = 45222
remotePort = 39399
"#;
        assert!(matching_mapping(config, &saved));
        for changed in [
            config.replace("test-secret", "another-secret"),
            config.replace("39399", "39400"),
            config.replace("relay.example.com", "another.example.com"),
            config.replace("7000", "7001"),
            config.replace("elves-test", "other-application"),
            format!("{config}\n[[proxies]]\nname = \"unrelated\"\n"),
        ] {
            assert!(!matching_mapping(&changed, &saved));
        }
    }

    #[test]
    fn unix_frpc_ps_parser_handles_spaces_in_paths_and_rejects_foreign_binaries() {
        let candidates = vec![
            "/Users/Jane Doe/.elves/tools/frp/0.71.1/frpc".to_owned(),
            "/opt/elves/tools/frp/0.71.1/frpc".to_owned(),
        ];
        let line = "  4821 /Users/Jane Doe/.elves/tools/frp/0.71.1/frpc -c /Users/Jane Doe/.elves/remote-access-frp/active.toml";
        let (pid, cmd) = parse_unix_ps_pid_and_command(line).expect("should parse pid and command");
        assert_eq!(pid, 4821);
        assert_eq!(
            extract_unix_frpc_config_arg(cmd, &candidates),
            Some((
                "/Users/Jane Doe/.elves/tools/frp/0.71.1/frpc".to_owned(),
                "/Users/Jane Doe/.elves/remote-access-frp/active.toml".to_owned()
            ))
        );
        assert_eq!(
            extract_unix_frpc_config_arg(
                "/opt/elves/tools/frp/0.71.1/frpc --config=/tmp/test.toml",
                &candidates
            ),
            Some((
                "/opt/elves/tools/frp/0.71.1/frpc".to_owned(),
                "/tmp/test.toml".to_owned()
            ))
        );
        assert!(
            extract_unix_frpc_config_arg("/usr/local/bin/frpc -c /etc/frp/frpc.toml", &candidates)
                .is_none()
        );
    }
}
