//! `WslSidecar` Python 宿主引导与受管子进程启动封装（OPT-046 阶段 2 / 组 a）。
//!
//! 约束红线：
//! - 所有嵌入式 `.py` 源码严格通过 `CachedScript::new` 经 `stdin` 引导传输，满足 `arch-ratchets.json` `wslPythonStdin`；
//! - 唯一子进程入口经 `wsl_gateway::SupervisedWslChild::spawn_wsl`（去垫片 `resolve_wsl_executable()`、
//!   `WakePolicy` 准入、`ELVES_WSL_TOKEN` 注入、`kill_on_drop(false)` 与 4 阶段有界优雅关闭）；
//! - 绝不外层包裹监听 `fd 0` 的看门狗：`sidecar.py` 在起任何线程前即完成 `dup2(0->3, 1->4)`、
//!   `fd 0/1 -> /dev/null`、预 fork 单线程 `Zygote`，并自行启动 `fd 3` `POLLHUP` 2.0s 看门狗线程。

use std::future::Future;
use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::wsl_gateway::{SupervisedSpawnError, SupervisedWslChild, WakePolicy};
use crate::wsl_python::CachedScript;

use super::protocol::{SidecarError, SidecarKey};

const BOOTSTRAP_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const STDERR_TAIL_LIMIT: usize = 4096;

/// `sidecar.py` 主宿主脚本：严格经 `CachedScript::new` 走 `stdin` 引导，满足 `arch-ratchets.json` `wslPythonStdin` 门禁。
pub(crate) static SIDECAR_SCRIPT: CachedScript =
    CachedScript::new("sidecar.py", include_str!("sidecar.py"));

/// `claude_shared.py` 模块化复用源码：经 `stdin` 在引导阶段加载进 `sidecar.py` 内存命名空间，禁止平行复制解析逻辑。
pub(crate) static CLAUDE_SHARED_SCRIPT: CachedScript =
    CachedScript::new("claude_shared.py", include_str!("../claude_shared.py"));

/// 拼装 Sidecar `stdin` 双行引导载荷：
/// - 第 1 行：`sidecar.py` 单行 Base64（由 `-c` `bootstrap` 读走并执行）；
/// - 第 2 行：`{"op":"bootstrap","claude_shared_b64":"..."}`（由 `sidecar.py` 单线程阶段读取并载入模块命名空间）。
pub(crate) fn sidecar_bootstrap_payload() -> &'static [u8] {
    static PAYLOAD: OnceLock<Vec<u8>> = OnceLock::new();
    PAYLOAD
        .get_or_init(|| {
            let sidecar_header = SIDECAR_SCRIPT.encode_header();
            let shared_header = CLAUDE_SHARED_SCRIPT.encode_header();
            let shared_b64 = shared_header.strip_suffix(b"\n").unwrap_or(shared_header);
            let prefix = br#"{"op":"bootstrap","claude_shared_b64":""#;
            let suffix = b"\"}\n";
            let mut out = Vec::with_capacity(
                sidecar_header.len() + prefix.len() + shared_b64.len() + suffix.len(),
            );
            out.extend_from_slice(sidecar_header);
            out.extend_from_slice(prefix);
            out.extend_from_slice(shared_b64);
            out.extend_from_slice(suffix);
            out
        })
        .as_slice()
}

/// Sidecar 底层受管进程关闭句柄抽象（生产实现持有 `SupervisedWslChild` 走 4 阶段优雅关闭）。
pub(crate) trait SidecarTransportHandle: Send + Sync {
    fn graceful_shutdown(self: Box<Self>) -> Pin<Box<dyn Future<Output = ()> + Send>>;
}

/// 已完成引导写入、就绪待接收 `Ready` 握手帧的 Sidecar 双向通道。
pub(crate) struct SpawnedSidecarIo {
    pub writer: Box<dyn AsyncWrite + Send + Unpin>,
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    pub handle: Box<dyn SidecarTransportHandle>,
}

/// Sidecar 进程构造器抽象（生产走 `WslSidecarSpawner`，单测可注入内存双工管道）。
pub(crate) trait SidecarSpawner: Send + Sync {
    fn spawn<'a>(
        &'a self,
        key: &'a SidecarKey,
        policy: WakePolicy,
    ) -> Pin<Box<dyn Future<Output = Result<SpawnedSidecarIo, SidecarError>> + Send + 'a>>;
}

struct SupervisedSidecarHandle {
    child: SupervisedWslChild,
    stderr_task: tokio::task::JoinHandle<Vec<u8>>,
}

impl SidecarTransportHandle for SupervisedSidecarHandle {
    fn graceful_shutdown(self: Box<Self>) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async move {
            let _ = self.child.graceful_shutdown().await;
            self.stderr_task.abort();
        })
    }
}

/// 生产 `WslSidecar` 启动器：统一走 `wsl_gateway::SupervisedWslChild::spawn_wsl`（去垫片、无窗口、4 阶段优雅关闭）。
pub(crate) struct WslSidecarSpawner;

impl SidecarSpawner for WslSidecarSpawner {
    fn spawn<'a>(
        &'a self,
        key: &'a SidecarKey,
        policy: WakePolicy,
    ) -> Pin<Box<dyn Future<Output = Result<SpawnedSidecarIo, SidecarError>> + Send + 'a>> {
        Box::pin(spawn_wsl_sidecar_process(key, policy))
    }
}

async fn spawn_wsl_sidecar_process(
    key: &SidecarKey,
    policy: WakePolicy,
) -> Result<SpawnedSidecarIo, SidecarError> {
    let target = key.to_wsl_target();
    let bootstrap = SIDECAR_SCRIPT.bootstrap();
    let mut supervised = SupervisedWslChild::spawn_wsl(target, policy, |cmd| {
        cmd.args([
            "--cd", "~", "--exec", "python3", "-I", "-u", "-c", &bootstrap,
        ]);
    })
    .await
    .map_err(|spawn_err| match spawn_err {
        SupervisedSpawnError::Stopped(stopped) => SidecarError::WslStopped(stopped),
        SupervisedSpawnError::Io(io_err) => SidecarError::PreDispatchDisconnected {
            reason: io_err.to_string(),
        },
    })?;

    let mut stdin =
        supervised
            .take_stdin()
            .ok_or_else(|| SidecarError::PreDispatchDisconnected {
                reason: "WSL Sidecar 缺少 stdin 管道".to_owned(),
            })?;
    let stdout = supervised
        .take_stdout()
        .ok_or_else(|| SidecarError::PreDispatchDisconnected {
            reason: "WSL Sidecar 缺少 stdout 管道".to_owned(),
        })?;
    let stderr = supervised.take_stderr();

    // 后台持续排空 stderr 并保留末尾诊断，防止远端错误输出写满管道缓冲区阻塞退出。
    let stderr_task = tokio::spawn(async move {
        let mut tail = Vec::new();
        if let Some(mut reader) = stderr {
            let mut buf = [0u8; 2048];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if tail.len() < STDERR_TAIL_LIMIT {
                            let keep = (STDERR_TAIL_LIMIT - tail.len()).min(n);
                            tail.extend_from_slice(&buf[..keep]);
                        }
                    }
                }
            }
        }
        tail
    });

    let write_outcome = tokio::time::timeout(BOOTSTRAP_WRITE_TIMEOUT, async {
        stdin.write_all(sidecar_bootstrap_payload()).await?;
        stdin.flush().await
    })
    .await;

    match write_outcome {
        Ok(Ok(())) => Ok(SpawnedSidecarIo {
            writer: Box::new(stdin),
            reader: Box::new(stdout),
            handle: Box::new(SupervisedSidecarHandle {
                child: supervised,
                stderr_task,
            }),
        }),
        Ok(Err(io_err)) => {
            drop(stdin);
            drop(stdout);
            let _ = supervised.graceful_shutdown().await;
            let stderr_bytes = tokio::time::timeout(Duration::from_millis(200), stderr_task)
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            let detail = crate::wsl_gateway::summarize_wsl_diagnostic(&stderr_bytes, b"");
            if detail.is_empty() {
                Err(SidecarError::PreDispatchDisconnected {
                    reason: io_err.to_string(),
                })
            } else {
                Err(SidecarError::PreDispatchDisconnected {
                    reason: format!("WSL Sidecar 引导写入失败：{detail}"),
                })
            }
        }
        Err(_) => {
            drop(stdin);
            drop(stdout);
            let _ = supervised.graceful_shutdown().await;
            stderr_task.abort();
            Err(SidecarError::Timeout(BOOTSTRAP_WRITE_TIMEOUT))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sidecar_bootstrap_payload_encodes_both_scripts_over_stdin() {
        let payload = sidecar_bootstrap_payload();
        let first_nl = payload
            .iter()
            .position(|&b| b == b'\n')
            .expect("第 1 行必须以 LF 结束");
        let second_slice = &payload[first_nl + 1..];
        let second_nl = second_slice
            .iter()
            .position(|&b| b == b'\n')
            .expect("第 2 行必须以 LF 结束");
        let line2: serde_json::Value =
            serde_json::from_slice(&second_slice[..second_nl]).expect("第 2 行必须是合法 JSON");
        assert_eq!(line2["op"], "bootstrap");
        let b64 = line2["claude_shared_b64"]
            .as_str()
            .expect("claude_shared_b64 必须存在");
        assert!(!b64.is_empty());
        assert_eq!(SIDECAR_SCRIPT.label(), "sidecar.py");
        assert_eq!(CLAUDE_SHARED_SCRIPT.label(), "claude_shared.py");
        assert!(SIDECAR_SCRIPT.bootstrap().len() < 300);
    }
}
