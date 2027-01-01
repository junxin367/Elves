//! Claude Agent SDK（stream-json 控制协议）传输。
//!
//! 取代原先的“daemon 后台任务 + 终端画面解析”：直接用 CLI 官方的结构化输入输出
//! （`--input-format stream-json --output-format stream-json`，与 Claude Agent SDK 是同一条协议）驱动指定 WSL 中的原版
//! Claude Code，审批、问答、计划确认、中断、模型/权限切换和消息回执都来自结构化帧，不再识别终端屏幕。
//!
//! 组成：
//! - `state`：纯状态机，把 CLI 帧折算成上层需要的状态（无 I/O，可用真实帧回放测试）。
//! - `peer`：异步对端，对上层说与旧共享对端相同的帧协议，所以队列、视图和历史投影不需要改动。
//! - `host.py`：WSL 内常驻宿主，持有 CLI，让执行中的任务不受 Harness 退出和安装影响。
//! - `claude_shared.py`（读取器角色）：历史读取器，只按原生 JSONL 规范化历史、网页消息身份、目标与压缩记录。
//!
//! 用户要求：不使用 bare、替代系统提示词或跳过审批参数，保持原生系统提示、MCP、Skills、Hooks 和权限；
//! 通过 WSL 登录 shell 启动，使 Claude 进程继承目标 WSL 用户的时区；账号、额度等官方信息仍只经同一 WSL 的 CLI 获取。

mod background;
pub(crate) mod local_host;
mod peer;
mod state;

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use async_trait::async_trait;
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;

use super::{Claude, WslConfig};
use peer::PeerSpec;
pub(super) use peer::{Backend, CliSpec, Io};

const HOST_SCRIPT: &[u8] = include_bytes!("host.py");
const READER_SCRIPT: &[u8] = include_bytes!("../claude_shared.py");

/// 2026-12-28 OPT-046 决策 2A：有存活 CLI 的 Claude 会话空闲回收阈值统一为 5 分钟（300s），
/// 与 `claude/reclaim.rs` Virtual Actor 钝化阈值保持单一真源；执行中、等待审批和有后台任务的会话不会被回收，
/// 回收后下次发送用 `--resume` 接上同一个原生会话。
const IDLE_STOP: Duration = super::reclaim::CLAUDE_IDLE_PASSIVATE_TTL;

/// 将 `claude-shared.py` 注入 `POLLHUP` 2.0s 父管道看门狗后原子写入数据目录，
/// 供 `install_scripts` 与实例级 `discovery`/`fast` 读取器共用，防止主进程被强杀后留 Linux 孤儿。
pub(super) fn write_reader_script(directory: &Path) -> anyhow::Result<std::path::PathBuf> {
    let reader = directory.join("claude-shared.py");
    let source = std::str::from_utf8(READER_SCRIPT).context("Claude 读取器脚本 UTF-8 编码无效")?;
    let wrapped = crate::wsl_gateway::wrap_linux_script_with_parent_watchdog(source);
    crate::settings::atomic_write(&reader, wrapped.as_bytes())?;
    Ok(reader)
}

/// 已写入本机数据目录的脚本在 WSL 内的路径。
#[derive(Clone)]
pub(super) struct Scripts {
    pub host: String,
    pub reader: String,
}

/// 把宿主和读取器脚本写到数据目录，并换算成指定 WSL 发行版里的路径。
pub(super) async fn install_scripts(
    directory: &Path,
    config: &WslConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> anyhow::Result<Scripts> {
    let host = directory.join("claude-sdk-host.py");
    crate::settings::atomic_write(&host, HOST_SCRIPT)?;
    let reader = write_reader_script(directory)?;
    Ok(Scripts {
        host: Claude::linux_cwd_with_policy(
            config,
            host.to_str().context("Claude 宿主脚本路径编码无效")?,
            wake_policy,
        )
        .await?,
        reader: Claude::linux_cwd_with_policy(
            config,
            reader.to_str().context("Claude 连接端路径编码无效")?,
            wake_policy,
        )
        .await?,
    })
}

pub(super) struct WslBackend {
    pub config: WslConfig,
    pub linux_cwd: String,
    pub scripts: Scripts,
    pub wake_policy: crate::wsl_gateway::WakePolicy,
}

impl WslBackend {
    fn command(&self, script: &str) -> anyhow::Result<Command> {
        let mut command = Claude::wsl(&self.config)?;
        command.args(["--cd", &self.linux_cwd]);
        Claude::wsl_login_exec(&mut command, "python3");
        command.args(["-u", script]);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(command)
    }

    fn take_supervised_io_pipes(
        supervised: &mut crate::wsl_gateway::SupervisedWslChild,
        role: &str,
    ) -> anyhow::Result<(
        tokio::process::ChildStdin,
        tokio::process::ChildStdout,
        tokio::process::ChildStderr,
    )> {
        let stdin = supervised
            .take_stdin()
            .with_context(|| format!("{role} stdin 不可用"))?;
        let stdout = supervised
            .take_stdout()
            .with_context(|| format!("{role} stdout 不可用"))?;
        let stderr = supervised
            .take_stderr()
            .with_context(|| format!("{role} stderr 不可用"))?;
        Ok((stdin, stdout, stderr))
    }

    async fn cli_arguments(&self, spec: &CliSpec) -> anyhow::Result<Vec<String>> {
        build_cli_arguments(&self.config, spec).await
    }
}

pub(super) async fn build_cli_arguments(
    config: &WslConfig,
    spec: &CliSpec,
) -> anyhow::Result<Vec<String>> {
    // 用户要求保持原生系统提示、MCP、Skills、Hooks 和权限；不传 bare、替代提示或跳过审批参数。
    let mut argv: Vec<String> = [
        config.executable.as_str(),
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
    ]
    .map(str::to_owned)
    .to_vec();
    if spec.resumed {
        argv.extend(["--resume".to_owned(), spec.native_id.clone()]);
    } else {
        argv.extend(["--session-id".to_owned(), spec.native_id.clone()]);
    }
    if let Some(mode) = spec
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|mode| !mode.is_empty() && *mode != "configured")
    {
        argv.extend(super::cli_permission_args(config, mode).await?);
    }
    Ok(argv)
}

pub(super) struct LocalBackend {
    pub config: WslConfig,
    pub cwd: String,
}

#[async_trait]
impl Backend for LocalBackend {
    async fn spawn_cli(&self, spec: &CliSpec) -> anyhow::Result<Io> {
        let argv = build_cli_arguments(&self.config, spec).await?;
        let mut env = BTreeMap::new();
        env.insert(
            "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS".to_owned(),
            "1".to_owned(),
        );
        let mut default_env = BTreeMap::new();
        // 用户要求三端未填自动压缩阈值时默认均按 95% 处理：仅当环境及用户/项目 settings(.local).json 均未显式配置时才注入。
        default_env.insert(
            "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE".to_owned(),
            crate::instance_settings::AUTO_COMPACT_DEFAULT_PERCENT.to_string(),
        );
        let host_spec = local_host::LocalHostSpec {
            argv,
            cwd: self.cwd.clone(),
            attach_only: spec.attach_only,
            env,
            default_env,
            pipe_name: None,
            lock_dir: None,
        };
        local_host::connect_or_spawn_host(&spec.native_id, host_spec).await
    }

    async fn spawn_reader(&self, native_id: &str) -> anyhow::Result<Io> {
        super::local::reader::spawn_local_sdk_reader(
            self.config.executable.clone(),
            native_id.to_owned(),
        )
    }
}

#[async_trait]
impl Backend for WslBackend {
    async fn spawn_cli(&self, spec: &CliSpec) -> anyhow::Result<Io> {
        let cli_wake_policy = if spec.attach_only {
            crate::wsl_gateway::WakePolicy::RequireRunning
        } else {
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            )
        };
        // OPT-046（R3-MUST-2）：attach_only 只附着已有宿主、绝不冷启新 CLI，
        // 必须跳过 cli_arguments -> cli_permission_args -> permissions::claude_modes，防止在 Stopped WSL 下冷唤醒。
        let argv = if spec.attach_only {
            Vec::new()
        } else {
            self.cli_arguments(spec).await?
        };
        let mut command = self.command(&self.scripts.host)?;
        command.args(["--session", &spec.native_id]);
        let mut supervised = Claude::spawn_supervised_wsl_command(
            &self.config,
            command,
            "无法启动指定 WSL 中的 Claude 宿主",
            cli_wake_policy,
        )
        .await?;
        let (mut stdin, stdout, stderr) =
            Self::take_supervised_io_pipes(&mut supervised, "Claude 宿主")?;
        // 第一行告诉连接端：没有宿主时如何启动 CLI（会话状态事件是对端判断执行状态的依据）。
        // 用户要求三端未填自动压缩阈值时默认均按 95% 处理：default_env 仅在目标 WSL 环境及用户/项目 settings.json 均未显式配置时才注入，绝不覆盖显式设置。
        let attach_spec = json!({
            "argv":argv,"cwd":self.linux_cwd,"attach_only":spec.attach_only,
            "env":{"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS":"1"},
            "default_env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": crate::instance_settings::AUTO_COMPACT_DEFAULT_PERCENT.to_string()}});
        let attach = json!({"type":"host_attach","spec": attach_spec});
        stdin.write_all(format!("{attach}\n").as_bytes()).await?;
        stdin.flush().await?;
        Ok(Io {
            writer: Box::new(stdin),
            reader: Box::new(stdout),
            stderr: Some(Box::new(stderr)),
            guard: Box::new(supervised),
        })
    }

    async fn spawn_reader(&self, native_id: &str) -> anyhow::Result<Io> {
        let mut command = self.command(&self.scripts.reader)?;
        command.args(["--cli", &self.config.executable, "--native-id", native_id]);
        let mut supervised = Claude::spawn_supervised_wsl_command(
            &self.config,
            command,
            "无法启动指定 WSL 中的 Claude 历史读取器",
            self.wake_policy,
        )
        .await?;
        let (stdin, stdout, stderr) =
            Self::take_supervised_io_pipes(&mut supervised, "Claude 连接端")?;
        Ok(Io {
            writer: Box::new(stdin),
            reader: Box::new(stdout),
            stderr: Some(Box::new(stderr)),
            guard: Box::new(supervised),
        })
    }
}

/// 启动一个 SDK 对端，返回与上层相连的读写两端（上层按旧共享连接端的帧协议收发）。
///
/// 两个方向各用一条独立管道：上层丢弃写端时对端读到结束，随即释放 CLI 和读取器连接，
/// 执行中的任务留给宿主继续，空闲则宿主自行收尾。
pub(super) fn connect(
    backend: Arc<dyn Backend>,
    native_id: &str,
    resumed: bool,
) -> (
    impl AsyncWrite + Send + Unpin + 'static,
    impl AsyncRead + Send + Unpin + 'static,
) {
    connect_with(backend, native_id, resumed, IDLE_STOP)
}

pub(super) fn connect_with(
    backend: Arc<dyn Backend>,
    native_id: &str,
    resumed: bool,
    idle_stop: Duration,
) -> (
    impl AsyncWrite + Send + Unpin + 'static,
    impl AsyncRead + Send + Unpin + 'static,
) {
    // 共享快照含整段原生历史投影，单帧可达 64 MiB；管道缓冲只影响吞吐，不限制帧大小。
    let (host_writer, peer_reader) = tokio::io::duplex(1 << 20);
    let (peer_writer, host_reader) = tokio::io::duplex(1 << 20);
    let spec = PeerSpec {
        native_id: native_id.to_owned(),
        resumed,
        idle_stop,
    };
    drop(peer::start(backend, spec, peer_reader, peer_writer));
    (host_writer, host_reader)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn build_cli_arguments_includes_bypass_flag_when_mode_is_bypass_permissions() {
        let config = WslConfig {
            distribution: "test-dist".into(),
            user: "tester".into(),
            executable: "/tmp/claude-sdk-args-test/claude".into(),
        };
        crate::permissions::cache_test_claude_modes(&config, &["default", "bypassPermissions"])
            .await;

        let bypass_spec = CliSpec {
            native_id: "11111111-1111-4111-8111-111111111111".into(),
            resumed: false,
            permission_mode: Some("bypassPermissions".into()),
            attach_only: false,
        };
        let bypass_argv = build_cli_arguments(&config, &bypass_spec).await.unwrap();
        let mode_pos = bypass_argv
            .iter()
            .position(|arg| arg == "--permission-mode")
            .expect("bypassPermissions 必须传入 --permission-mode");
        assert_eq!(
            &bypass_argv[mode_pos..mode_pos + 3],
            [
                "--permission-mode",
                "bypassPermissions",
                "--allow-dangerously-skip-permissions",
            ]
        );

        for mode in [None, Some("configured".to_owned()), Some(String::new())] {
            let spec = CliSpec {
                native_id: "11111111-1111-4111-8111-111111111111".into(),
                resumed: true,
                permission_mode: mode,
                attach_only: false,
            };
            let argv = build_cli_arguments(&config, &spec).await.unwrap();
            assert!(
                !argv.iter().any(|arg| arg == "--permission-mode"),
                "未解析或 configured 占位不应透传为 --permission-mode"
            );
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn opt046_r3_must2_wsl_attach_only_skips_claude_modes_and_zero_wakes() {
        let distro = "opt046-r3m2-attach-only";
        let _stopped =
            crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let config = WslConfig {
            distribution: distro.into(),
            user: "elves-test".into(),
            executable: "/usr/local/bin/claude".into(),
        };
        crate::permissions::clear_test_claude_modes(&config).await;
        let backend = WslBackend {
            config,
            linux_cwd: "/home/elves-test".into(),
            scripts: Scripts {
                host: "/tmp/host.py".into(),
                reader: "/tmp/reader.py".into(),
            },
            wake_policy: crate::wsl_gateway::WakePolicy::RequireRunning,
        };
        let spec = CliSpec {
            native_id: "11111111-1111-4111-8111-111111111112".into(),
            resumed: true,
            permission_mode: Some("bypassPermissions".into()),
            attach_only: true,
        };
        let w0 = crate::wsl_gateway::wake_policy::wake_count_for_distro_for_test(distro);
        let b0 = crate::wsl_gateway::wake_policy::blocked_stopped_count_for_distro_for_test(distro);
        let err = match backend.spawn_cli(&spec).await {
            Err(err) => err,
            Ok(_) => panic!("attach_only 在 Stopped WSL 下不得启动"),
        };
        assert!(
            err.chain()
                .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>()),
            "attach_only 必须命中 RequireRunning 拦截：{err:#}"
        );
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 1);
    }
}
