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
//! - `WslSidecar`（OPT-046 阶段 2）：WSL 会话历史读取器统一收编至单 `(distro, user)` 多路复用 Sidecar，
//!   以单 `inotify` fd + `shared_delta` 增量推送取代每会话独立 `claude-shared.py` 子进程。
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
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::process::Command;

use super::{Claude, WslConfig};
use peer::PeerSpec;
pub(super) use peer::{Backend, CliSpec, Io, ReaderTransport};

/// OPT-046（2-0 / 2-b3）：后端内部 Claude 原生历史传输载荷（不影响任何前端 E20 推送契约）。
/// `WslSidecar` 追加态发 `AppendDelta` 仅传新增规范化消息；首次无基线、截断、替换或 `/rewind` 发 `FullSnapshot`。
#[derive(Debug, Clone)]
pub(crate) enum SharedTranscriptPayload {
    FullSnapshot(Value),
    AppendDelta {
        base_offset: u64,
        new_offset: u64,
        inode: u64,
        appended_messages: Vec<Value>,
        tail_meta: Value,
    },
}

/// 已提交到本地内存快照的原生 JSONL 偏移与 inode 基线（供 `AppendDelta` 校验与 Sidecar 崩溃重连续订）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TranscriptBaseline {
    pub offset: u64,
    pub inode: u64,
    pub initialized: bool,
}

/// 增量合并失败原因：任意一种均不得脏改当前快照，必须触发一次全量 `FullSnapshot` 重同步。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TranscriptDeltaApplyError {
    MissingBaseSnapshot,
    InodeMismatch { expected: u64, actual: u64 },
    OffsetMismatch { expected: u64, actual: u64 },
    NativeIdMismatch,
}

const TRANSCRIPT_TAIL_META_KEYS: [&str; 14] = [
    "history_head",
    "native_status",
    "clients",
    "pending",
    "requests",
    "preview_basis",
    "updated_at",
    "context_configuration",
    "native_control",
    "compaction_anchor",
    "first_tokens",
    "background_task_results",
    "retired_usage",
    "job_id",
];

fn extract_u64_field(value: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|key| value.get(*key)?.as_u64())
}

/// 将 Sidecar 推送帧或 Pipe 帧解析为统一的 [`SharedTranscriptPayload`] 与可选游标 `(offset, inode)`。
pub(crate) fn parse_shared_transcript_payload(
    event_type: &str,
    frame_offset: Option<u64>,
    frame_inode: Option<u64>,
    mut payload: Value,
) -> Option<(SharedTranscriptPayload, Option<(u64, u64)>)> {
    match event_type {
        "shared_snapshot" => {
            if let Some(obj) = payload.as_object_mut() {
                obj.entry("type".to_owned())
                    .or_insert_with(|| json!("shared_snapshot"));
            }
            let offset =
                frame_offset.or_else(|| extract_u64_field(&payload, &["new_offset", "offset"]));
            let inode = frame_inode.or_else(|| extract_u64_field(&payload, &["inode"]));
            let cursor = match (offset, inode) {
                (Some(o), Some(i)) if i > 0 => Some((o, i)),
                _ => None,
            };
            Some((SharedTranscriptPayload::FullSnapshot(payload), cursor))
        }
        "shared_delta" => {
            let base_offset = extract_u64_field(&payload, &["base_offset", "baseOffset"])?;
            let new_offset = frame_offset
                .or_else(|| extract_u64_field(&payload, &["new_offset", "newOffset", "offset"]))?;
            let inode = frame_inode.or_else(|| extract_u64_field(&payload, &["inode"]))?;
            let appended_messages = payload
                .get("appended_messages")
                .or_else(|| payload.get("appendedMessages"))
                .or_else(|| payload.get("messages"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut tail_meta = payload
                .get("tail_meta")
                .or_else(|| payload.get("tailMeta"))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(obj) = payload.as_object() {
                for key in TRANSCRIPT_TAIL_META_KEYS
                    .iter()
                    .copied()
                    .chain(["native_id", "retired_usage_append"])
                {
                    if !tail_meta.contains_key(key)
                        && let Some(val) = obj.get(key)
                    {
                        tail_meta.insert(key.to_owned(), val.clone());
                    }
                }
            }
            Some((
                SharedTranscriptPayload::AppendDelta {
                    base_offset,
                    new_offset,
                    inode,
                    appended_messages,
                    tail_meta: Value::Object(tail_meta),
                },
                Some((new_offset, inode)),
            ))
        }
        _ => None,
    }
}

/// 将 `FullSnapshot` 或 `AppendDelta` 合并到当前会话的权威 `shared_snapshot` 缓存与偏移基线；
/// `AppendDelta` 遇到缺基线、inode 变更或偏移不衔接时保持原快照不动并返回结构化失配错误，
/// 由调用方单飞触发 `FullSnapshot` 重同步。
pub(crate) fn apply_shared_transcript_payload(
    current: &mut Option<Value>,
    baseline: &mut TranscriptBaseline,
    payload: SharedTranscriptPayload,
    cursor: Option<(u64, u64)>,
) -> Result<(), TranscriptDeltaApplyError> {
    match payload {
        SharedTranscriptPayload::FullSnapshot(mut snapshot) => {
            if let Some(obj) = snapshot.as_object_mut() {
                obj.insert("type".into(), json!("shared_snapshot"));
            }
            if let Some((offset, inode)) = cursor {
                *baseline = TranscriptBaseline {
                    offset,
                    inode,
                    initialized: true,
                };
            } else {
                *baseline = TranscriptBaseline::default();
            }
            *current = Some(snapshot);
            Ok(())
        }
        SharedTranscriptPayload::AppendDelta {
            base_offset,
            new_offset,
            inode,
            appended_messages,
            tail_meta,
        } => {
            if !baseline.initialized {
                return Err(TranscriptDeltaApplyError::MissingBaseSnapshot);
            }
            let Some(base) = current.as_mut() else {
                return Err(TranscriptDeltaApplyError::MissingBaseSnapshot);
            };
            if baseline.inode != inode {
                return Err(TranscriptDeltaApplyError::InodeMismatch {
                    expected: baseline.inode,
                    actual: inode,
                });
            }
            if baseline.offset != base_offset || new_offset < base_offset {
                return Err(TranscriptDeltaApplyError::OffsetMismatch {
                    expected: baseline.offset,
                    actual: base_offset,
                });
            }
            if let (Some(delta_native), Some(base_native)) = (
                tail_meta
                    .get("native_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
                base.get("native_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty()),
            ) && delta_native != base_native
            {
                return Err(TranscriptDeltaApplyError::NativeIdMismatch);
            }
            if !base["messages"].is_array() {
                base["messages"] = json!([]);
            }
            if let Some(messages) = base["messages"].as_array_mut() {
                for incoming in appended_messages {
                    let incoming_uuid = incoming
                        .get("uuid")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    let tail_start = messages.len().saturating_sub(16);
                    if let Some(uuid) = incoming_uuid
                        && let Some(pos) = messages[tail_start..].iter().rposition(|existing| {
                            existing.get("uuid").and_then(Value::as_str) == Some(uuid)
                        })
                    {
                        messages[tail_start + pos] = incoming;
                    } else {
                        messages.push(incoming);
                    }
                }
            }
            if let Some(meta_obj) = tail_meta.as_object()
                && let Some(base_obj) = base.as_object_mut()
            {
                if let Some(extra_retired) = meta_obj
                    .get("retired_usage_append")
                    .and_then(Value::as_array)
                    && !extra_retired.is_empty()
                {
                    let slot = base_obj
                        .entry("retired_usage".to_owned())
                        .or_insert_with(|| json!([]));
                    if let Some(existing) = slot.as_array_mut() {
                        existing.extend(extra_retired.iter().cloned());
                    }
                }
                for key in TRANSCRIPT_TAIL_META_KEYS {
                    if let Some(val) = meta_obj.get(key) {
                        base_obj.insert(key.to_owned(), val.clone());
                    }
                }
            }
            baseline.offset = new_offset;
            baseline.inode = inode;
            baseline.initialized = true;
            Ok(())
        }
    }
}

const HOST_SCRIPT: &[u8] = include_bytes!("host.py");

/// 2026-12-28 OPT-046 决策 2A：有存活 CLI 的 Claude 会话空闲回收阈值统一为 5 分钟（300s），
/// 与 `claude/reclaim.rs` Virtual Actor 钝化阈值保持单一真源；执行中、等待审批和有后台任务的会话不会被回收，
/// 回收后下次发送用 `--resume` 接上同一个原生会话。
const IDLE_STOP: Duration = super::reclaim::CLAUDE_IDLE_PASSIVATE_TTL;

/// 已写入本机数据目录的宿主脚本在 WSL 内的路径（读取器已收编至 `WslSidecar`，不再落盘独立脚本）。
#[derive(Clone)]
pub(super) struct Scripts {
    pub host: String,
}

/// 把宿主脚本写到数据目录，并换算成指定 WSL 发行版里的路径。
pub(super) async fn install_scripts(
    directory: &Path,
    config: &WslConfig,
    wake_policy: crate::wsl_gateway::WakePolicy,
) -> anyhow::Result<Scripts> {
    let host = directory.join("claude-sdk-host.py");
    crate::settings::atomic_write(&host, HOST_SCRIPT)?;
    Ok(Scripts {
        host: Claude::linux_cwd_with_policy(
            config,
            host.to_str().context("Claude 宿主脚本路径编码无效")?,
            wake_policy,
        )
        .await?,
    })
}

pub(super) struct WslBackend {
    pub session_id: String,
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

    async fn spawn_reader(
        &self,
        native_id: &str,
        _last_offset: u64,
        _last_inode: u64,
    ) -> anyhow::Result<ReaderTransport> {
        let io = super::local::reader::spawn_local_sdk_reader(
            self.config.executable.clone(),
            native_id.to_owned(),
        )?;
        Ok(ReaderTransport::Pipe(io))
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

    async fn spawn_reader(
        &self,
        native_id: &str,
        last_offset: u64,
        last_inode: u64,
    ) -> anyhow::Result<ReaderTransport> {
        // OPT-046（2-b3）：WSL 会话级历史读取器收编至单 `(distro, user)` `WslSidecar` 多路复用订阅，
        // 已彻底物理删除每会话启动独立 WSL `python3 -u claude-shared.py` 子进程的路径。
        let key = crate::wsl_sidecar::SidecarKey::new(&self.config.distribution, &self.config.user);
        let session_id = if self.session_id.is_empty() {
            native_id.to_owned()
        } else {
            self.session_id.clone()
        };
        let spec = crate::wsl_sidecar::WatchSessionSpec {
            session_id,
            native_id: native_id.to_owned(),
            cli: self.config.executable.clone(),
            transcript_path: None,
            last_committed_offset: last_offset,
            last_inode,
        };
        let handle = crate::wsl_sidecar::WslSidecarManager::global()
            .watch_session(&key, spec, self.wake_policy)
            .await
            .map_err(|err| match err {
                crate::wsl_sidecar::SidecarError::WslStopped(stopped) => {
                    anyhow::Error::new(stopped)
                }
                other => anyhow::Error::new(other),
            })?;
        Ok(ReaderTransport::Sidecar(handle))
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
            session_id: "claude-opt046-attach".into(),
            config,
            linux_cwd: "/home/elves-test".into(),
            scripts: Scripts {
                host: "/tmp/host.py".into(),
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

        // 同步验证 WslBackend::spawn_reader 走 WslSidecar::watch_session 且 Stopped WSL 零唤醒。
        let reader_err = match backend.spawn_reader(&spec.native_id, 0, 0).await {
            Err(err) => err,
            Ok(_) => panic!("Stopped WSL 下 WslBackend::spawn_reader 不得返回成功"),
        };
        assert!(
            reader_err
                .chain()
                .any(|e| e.is::<crate::wsl_gateway::WslStoppedError>()),
            "WslBackend::spawn_reader 必须透传 WslStoppedError：{reader_err:#}"
        );
        crate::wsl_gateway::wake_policy::assert_stopped_zero_wake_for_test(distro, w0, b0, 2);
    }

    #[test]
    fn shared_transcript_append_delta_merges_and_rejects_offset_or_inode_mismatch() {
        let mut current: Option<Value> = None;
        let mut baseline = TranscriptBaseline::default();
        let initial_frame = json!({
            "type": "shared_snapshot",
            "native_id": "11111111-1111-4111-8111-111111111111",
            "messages": [
                {"type": "user", "uuid": "u1", "message": {"content": "hello"}}
            ],
            "history_head": "h1",
            "retired_usage": [{"requestId": "r1"}],
            "clients": {"c1": "u1"},
            "pending": [],
            "updated_at": 1000
        });
        let (full, cursor) = parse_shared_transcript_payload(
            "shared_snapshot",
            Some(128),
            Some(9001),
            initial_frame,
        )
        .expect("应解析 FullSnapshot");
        apply_shared_transcript_payload(&mut current, &mut baseline, full, cursor).unwrap();
        assert_eq!(
            baseline,
            TranscriptBaseline {
                offset: 128,
                inode: 9001,
                initialized: true,
            }
        );

        // 1) 偏移与 inode 衔接的 AppendDelta 增量追加并更新尾元数据
        let delta_frame = json!({
            "base_offset": 128,
            "new_offset": 256,
            "inode": 9001,
            "appended_messages": [
                {"type": "assistant", "uuid": "a1", "message": {"content": [{"type": "text", "text": "world"}]}}
            ],
            "tail_meta": {
                "native_id": "11111111-1111-4111-8111-111111111111",
                "history_head": "h2",
                "updated_at": 2000,
                "retired_usage_append": [{"requestId": "r2"}]
            }
        });
        let (delta, delta_cursor) =
            parse_shared_transcript_payload("shared_delta", Some(256), Some(9001), delta_frame)
                .expect("应解析 AppendDelta");
        apply_shared_transcript_payload(&mut current, &mut baseline, delta, delta_cursor).unwrap();
        let merged = current.as_ref().unwrap();
        assert_eq!(merged["messages"].as_array().unwrap().len(), 2);
        assert_eq!(merged["messages"][1]["uuid"], "a1");
        assert_eq!(merged["history_head"], "h2");
        assert_eq!(merged["updated_at"], 2000);
        assert_eq!(merged["retired_usage"].as_array().unwrap().len(), 2);
        assert_eq!(baseline.offset, 256);

        // 2) 偏移失配绝不脏写已有快照
        let bad_offset = SharedTranscriptPayload::AppendDelta {
            base_offset: 300,
            new_offset: 400,
            inode: 9001,
            appended_messages: vec![json!({"type": "user", "uuid": "u-bad"})],
            tail_meta: json!({"history_head": "h-bad"}),
        };
        assert_eq!(
            apply_shared_transcript_payload(
                &mut current,
                &mut baseline,
                bad_offset,
                Some((400, 9001))
            ),
            Err(TranscriptDeltaApplyError::OffsetMismatch {
                expected: 256,
                actual: 300,
            })
        );
        assert_eq!(
            current.as_ref().unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(current.as_ref().unwrap()["history_head"], "h2");

        // 3) inode 变化（文件替换）绝不脏写已有快照
        let bad_inode = SharedTranscriptPayload::AppendDelta {
            base_offset: 256,
            new_offset: 310,
            inode: 9002,
            appended_messages: vec![json!({"type": "user", "uuid": "u-replaced"})],
            tail_meta: json!({}),
        };
        assert_eq!(
            apply_shared_transcript_payload(
                &mut current,
                &mut baseline,
                bad_inode,
                Some((310, 9002))
            ),
            Err(TranscriptDeltaApplyError::InodeMismatch {
                expected: 9001,
                actual: 9002,
            })
        );
        assert_eq!(
            current.as_ref().unwrap()["messages"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn opt046_d06_append_delta_propagates_compaction_anchor_in_tail_meta() {
        let mut current = Some(json!({
            "type": "shared_snapshot",
            "native_id": "nid-compact",
            "messages": [{"type": "user", "uuid": "u1"}],
            "compaction_anchor": "old-anchor",
        }));
        let mut baseline = TranscriptBaseline {
            offset: 100,
            inode: 777,
            initialized: true,
        };
        let delta = SharedTranscriptPayload::AppendDelta {
            base_offset: 100,
            new_offset: 220,
            inode: 777,
            appended_messages: vec![json!({"type": "assistant", "uuid": "a1"})],
            tail_meta: json!({
                "history_head": "a1",
                "compaction_anchor": "new-anchor-after-compact",
            }),
        };
        apply_shared_transcript_payload(&mut current, &mut baseline, delta, Some((220, 777)))
            .expect("delta with compaction_anchor ok");
        assert_eq!(
            current.as_ref().unwrap()["compaction_anchor"],
            json!("new-anchor-after-compact"),
            "D-06/R-04：shared_delta 必须回写 compaction_anchor"
        );
    }
}
