//! `[harness-exec · 组件 2：WSL 常驻脚本池]` 按 `(distribution, user, login_shell)` 复用的常驻 `WslPythonWorker` 守护进程池。
//!
//! 架构边界（用户要求 2026-12-23，隶属 `harness-exec` 加速执行器，为整个加速体系中**唯一常驻**的组件，仅适用于跨 WSL 边界调用，与 `fastsh` 彻底脱钩）：
//! - **适用端边界**：跨 `\\wsl.localhost\`（9P）读写会丢失 Linux 权限/属主且无法持有 Linux SQLite WAL 锁，必须在目标发行版内运行 Python 3；
//!   而 Windows 本机 Harness 自身即是常驻原生 Rust 进程，同类逻辑内存直跑更快且不应依赖用户机器安装 Python，因此本池仅面向 WSL；
//! 1. 同一 `(distribution, user, login_shell)` 最多保留 [`MAX_IDLE_WORKERS_PER_KEY`]（2 个）空闲常驻 Python 3 进程，
//!    既支持 `tokio::join!` 双路并发（如 MCP + Skills 同时刷新）零排队，又限制内存占用；
//! 2. Worker 进程在内存中按脚本 SHA-256 缓存编译后的 Python code 对象：首次调用传输脚本源码，
//!    后续热调用仅经已建立的 VMBus 管道发送几百字节 JSON 参数帧（实测单次往返 `< 3ms`，消除单次 `wsl.exe python3` `245~322ms` 冷启）；
//! 3. 空闲超过 [`WORKER_IDLE_TTL`]（60 秒）自动关闭 `stdin` 并回收子进程，绝不长期霸占并阻止闲置 WSL 发行版自动休眠；
//! 4. 完整兼容 `sys.stdin` / `sys.stdin.buffer`、`sys.stdout` / `sys.stdout.buffer`、`sys.argv`、`os.chdir` 与 `SystemExit`；
//! 5. 管道断开、发行版重启或协议异常时，记录 `wsl_worker.fallback` 诊断日志并无缝降级为单次 `wsl_python` 调用。

use std::collections::{HashMap, HashSet};
use std::io;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use elves_core::diagnostic_log::DiagnosticLogger;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};

use crate::wsl_python::{
    CachedScript, GuardedRunError, RunError, RunOutput, WslPythonCommandOptions,
    build_wsl_python_command, encode_script_header, run_child_with_stdin,
};

/// 常驻 WSL Python Worker 空闲存活时长（60 秒）：超时无人使用即自动退出，允许 WSL 发行版正常进入空闲挂起。
pub(crate) const WORKER_IDLE_TTL: Duration = Duration::from_secs(60);
const MAX_IDLE_WORKERS_PER_KEY: usize = 2;
const MAX_PROTOCOL_LINE_BYTES: usize = 32 * 1024 * 1024;
const WORKER_FRAME_SENTINEL: &[u8] = b"__ELVES_WSL_WORKER_FRAME__";
const MAX_SKIPPED_BANNER_LINES: usize = 32;
/// 常驻 Worker 与一次性回退共用的 Python 参数。`-I` 是隔离模式：脚本会切到用户主目录执行，
/// 不隔离时主目录里的 `hashlib.py` 等同名文件会顶替标准库，让额度统计等脚本直接报错。
const ISOLATED_PYTHON_ARGS: [&str; 2] = ["-I", "-u"];

const WSL_PERSISTENT_WORKER_PY: &str = r#"import base64, io, json, os, sys, traceback

REAL_STDIN = sys.stdin.buffer
REAL_STDOUT = sys.stdout.buffer
INIT_CWD = os.getcwd()
CODE_CACHE = {}
MAX_CACHE = 64


class _StdoutOverflow(BaseException):
    pass


class _BoundedBuffer(io.BytesIO):
    def __init__(self, limit, raise_on_exceed):
        super().__init__()
        self._limit = limit
        self._raise = raise_on_exceed
        self._size = 0

    def write(self, b):
        data = bytes(b)
        n = len(data)
        if self._size + n > self._limit:
            if self._raise:
                raise _StdoutOverflow()
            keep = max(0, self._limit - self._size)
            if keep > 0:
                super().write(data[:keep])
                self._size += keep
            return n
        self._size += n
        return super().write(data)


def _make_text_input(raw_bytes):
    buf = io.BytesIO(raw_bytes)
    wrapper = io.TextIOWrapper(buf, encoding="utf-8", errors="replace")
    return wrapper


def _make_text_output(limit, raise_on_exceed):
    buf = _BoundedBuffer(limit, raise_on_exceed)
    wrapper = io.TextIOWrapper(buf, encoding="utf-8", errors="replace", write_through=True)
    return wrapper, buf


def _handle_one(req):
    req_id = req.get("id", 0)
    sha = req.get("sha", "")
    label = req.get("label", "script.py")
    compiled = CODE_CACHE.get(sha)
    if compiled is None:
        code_b64 = req.get("codeB64")
        if not code_b64:
            return {"id": req_id, "needCode": True}
        src = base64.b64decode(code_b64.encode("ascii")).decode("utf-8")
        compiled = compile(src, label, "exec")
        if len(CODE_CACHE) >= MAX_CACHE:
            CODE_CACHE.clear()
        CODE_CACHE[sha] = compiled

    raw_in = base64.b64decode((req.get("stdinB64") or "").encode("ascii"))
    max_out = int(req.get("maxStdout") or (4 * 1024 * 1024))
    max_err = int(req.get("maxStderr") or (64 * 1024))
    args = req.get("args") or []
    cd = req.get("cd")

    in_stream = _make_text_input(raw_in)
    out_text, out_buf = _make_text_output(max_out, True)
    err_text, err_buf = _make_text_output(max_err, False)

    saved = (sys.stdin, sys.stdout, sys.stderr, sys.argv[:])
    saved_env = os.environ.copy()
    exit_code = 0
    overflow = False
    try:
        target_cwd = os.path.expanduser(cd) if cd else INIT_CWD
        os.chdir(target_cwd)
        sys.stdin = in_stream
        sys.stdout = out_text
        sys.stderr = err_text
        sys.argv = [label] + [str(a) for a in args]
        ns = {"__name__": "__main__", "__file__": label}
        exec(compiled, ns, ns)
    except _StdoutOverflow:
        overflow = True
    except SystemExit as exc:
        c = exc.code
        if c is None:
            exit_code = 0
        elif isinstance(c, bool):
            exit_code = 1 if c else 0
        elif isinstance(c, int):
            exit_code = c
        else:
            exit_code = 1
            try:
                err_text.write(str(c) + "\n")
            except Exception:
                pass
    except BaseException:
        exit_code = 1
        try:
            err_text.write(traceback.format_exc())
        except Exception:
            pass
    finally:
        try:
            out_text.flush()
        except _StdoutOverflow:
            overflow = True
        except Exception:
            pass
        try:
            err_text.flush()
        except Exception:
            pass
        sys.stdin, sys.stdout, sys.stderr, sys.argv = saved
        try:
            os.environ.clear()
            os.environ.update(saved_env)
        except Exception:
            pass
        try:
            os.chdir(INIT_CWD)
        except Exception:
            pass

    if overflow:
        return {"id": req_id, "overflow": True}
    return {
        "id": req_id,
        "code": int(exit_code),
        "outB64": base64.b64encode(out_buf.getvalue()).decode("ascii"),
        "errB64": base64.b64encode(err_buf.getvalue()).decode("ascii"),
    }


def _loop():
    while True:
        line = REAL_STDIN.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        req = json.loads(line.decode("utf-8"))
        resp = _handle_one(req)
        REAL_STDOUT.write(("__ELVES_WSL_WORKER_FRAME__" + json.dumps(resp, separators=(",", ":")) + "\n").encode("utf-8"))
        REAL_STDOUT.flush()


if __name__ == "__main__":
    _loop()
"#;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct WslWorkerKey {
    pub distribution: String,
    pub user: String,
    pub login_shell: bool,
}

#[derive(Clone, Copy)]
pub(crate) struct PooledScriptRequest<'a> {
    pub distribution: &'a str,
    pub user: &'a str,
    pub cd: Option<&'a str>,
    pub login_shell: bool,
    pub script: &'a CachedScript,
    pub script_args: &'a [&'a str],
    pub stdin_bytes: &'a [u8],
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub logger: Option<&'a DiagnosticLogger>,
}

struct LiveWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    known_shas: HashSet<String>,
    next_id: u64,
    last_used: Instant,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireRequest<'a> {
    id: u64,
    label: &'a str,
    sha: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    code_b64: Option<String>,
    args: &'a [&'a str],
    #[serde(skip_serializing_if = "Option::is_none")]
    cd: Option<&'a str>,
    stdin_b64: String,
    max_stdout: usize,
    max_stderr: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireResponse {
    id: u64,
    #[serde(default)]
    need_code: bool,
    #[serde(default)]
    overflow: bool,
    #[serde(default)]
    code: i32,
    #[serde(default)]
    out_b64: String,
    #[serde(default)]
    err_b64: String,
}

type PoolMap = HashMap<WslWorkerKey, Vec<LiveWorker>>;

fn global_pool() -> &'static Mutex<PoolMap> {
    static POOL: OnceLock<Mutex<PoolMap>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn emit_worker_log(logger: Option<&DiagnosticLogger>, event: &str, detail: serde_json::Value) {
    if let Some(log) = logger {
        let _ = log.append_sync(event, detail);
    } else {
        let _ = elves_core::diagnostic_log::append_diagnostic_log(event, detail);
    }
}

fn worker_header_bytes() -> &'static [u8] {
    static HEADER: OnceLock<Vec<u8>> = OnceLock::new();
    HEADER
        .get_or_init(|| encode_script_header(WSL_PERSISTENT_WORKER_PY))
        .as_slice()
}

fn checkout_idle_worker(
    pool: &Mutex<PoolMap>,
    key: &WslWorkerKey,
    idle_ttl: Duration,
) -> Option<LiveWorker> {
    let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
    let bucket = guard.get_mut(key)?;
    while let Some(mut candidate) = bucket.pop() {
        if candidate.last_used.elapsed() >= idle_ttl {
            let _ = candidate.child.start_kill();
            continue;
        }
        if let Ok(None) = candidate.child.try_wait() {
            return Some(candidate);
        }
    }
    if bucket.is_empty() {
        guard.remove(key);
    }
    None
}

fn checkin_worker_to_pool(
    pool: &'static Mutex<PoolMap>,
    key: WslWorkerKey,
    mut worker: LiveWorker,
    idle_ttl: Duration,
) {
    worker.last_used = Instant::now();
    {
        let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
        let bucket = guard.entry(key.clone()).or_default();
        bucket.retain(|w| w.last_used.elapsed() < idle_ttl);
        if bucket.len() >= MAX_IDLE_WORKERS_PER_KEY {
            let _ = worker.child.start_kill();
            return;
        }
        bucket.push(worker);
    }
    tokio::spawn(async move {
        tokio::time::sleep(idle_ttl + Duration::from_millis(50)).await;
        let mut expired = Vec::new();
        {
            let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(bucket) = guard.get_mut(&key) {
                let mut i = 0;
                while i < bucket.len() {
                    if bucket[i].last_used.elapsed() >= idle_ttl {
                        expired.push(bucket.swap_remove(i));
                    } else {
                        i += 1;
                    }
                }
                if bucket.is_empty() {
                    guard.remove(&key);
                }
            }
        }
        for mut w in expired {
            drop(w.stdin);
            let _ = w.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(200), w.child.wait()).await;
        }
    });
}

async fn spawn_wsl_worker(key: &WslWorkerKey) -> io::Result<LiveWorker> {
    let mut cmd = build_wsl_python_command(&WslPythonCommandOptions {
        distribution: &key.distribution,
        user: &key.user,
        cd: None,
        login_shell: key.login_shell,
        python_args: &ISOLATED_PYTHON_ARGS,
        script_label: "wsl_persistent_worker.py",
        capture_stderr: false,
    });
    init_spawned_worker(cmd.spawn()?).await
}

async fn init_spawned_worker(mut child: Child) -> io::Result<LiveWorker> {
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("WSL Worker 缺少 stdin 管道"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("WSL Worker 缺少 stdout 管道"))?;
    stdin.write_all(worker_header_bytes()).await?;
    stdin.flush().await?;
    Ok(LiveWorker {
        child,
        stdin,
        stdout: BufReader::new(stdout),
        known_shas: HashSet::new(),
        next_id: 1,
        last_used: Instant::now(),
    })
}

enum WorkerAttempt {
    Done(RunOutput),
    Fatal(RunError),
    RetryableIo(String),
}

async fn exchange_once(
    worker: &mut LiveWorker,
    req: &PooledScriptRequest<'_>,
    send_code: bool,
) -> io::Result<WireResponse> {
    let req_id = worker.next_id;
    worker.next_id = worker.next_id.wrapping_add(1).max(1);
    let sha = req.script.code_sha256();
    let frame = WireRequest {
        id: req_id,
        label: req.script.label(),
        sha,
        code_b64: send_code.then(|| STANDARD.encode(req.script.source().as_bytes())),
        args: req.script_args,
        cd: req.cd,
        stdin_b64: STANDARD.encode(req.stdin_bytes),
        max_stdout: req.max_stdout_bytes,
        max_stderr: req.max_stderr_bytes,
    };
    let mut line = serde_json::to_vec(&frame).map_err(io::Error::other)?;
    line.push(b'\n');
    worker.stdin.write_all(&line).await?;
    worker.stdin.flush().await?;

    let mut skipped_lines = 0usize;
    let json_slice: Vec<u8> = loop {
        let mut resp_line = Vec::new();
        loop {
            let buf = worker.stdout.fill_buf().await?;
            if buf.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "WSL Worker stdout 提前关闭",
                ));
            }
            if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                let take = pos + 1;
                if resp_line.len().saturating_add(take) > MAX_PROTOCOL_LINE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "WSL Worker 响应帧超过安全上限",
                    ));
                }
                resp_line.extend_from_slice(&buf[..take]);
                worker.stdout.consume(take);
                break;
            }
            let len = buf.len();
            if resp_line.len().saturating_add(len) > MAX_PROTOCOL_LINE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "WSL Worker 响应帧超过安全上限",
                ));
            }
            resp_line.extend_from_slice(buf);
            worker.stdout.consume(len);
        }
        if let Some(pos) = resp_line
            .windows(WORKER_FRAME_SENTINEL.len())
            .position(|w| w == WORKER_FRAME_SENTINEL)
        {
            break resp_line[pos + WORKER_FRAME_SENTINEL.len()..].to_vec();
        }
        skipped_lines += 1;
        if skipped_lines > MAX_SKIPPED_BANNER_LINES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "WSL Worker 输出缺少协议哨兵头",
            ));
        }
    };

    let parsed: WireResponse = serde_json::from_slice(&json_slice)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;
    if parsed.id != req_id {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "WSL Worker 响应帧序号失步",
        ));
    }
    Ok(parsed)
}

async fn execute_on_worker(
    worker: &mut LiveWorker,
    req: &PooledScriptRequest<'_>,
) -> WorkerAttempt {
    let sha = req.script.code_sha256().to_owned();
    let initially_known = worker.known_shas.contains(&sha);
    let fut = async {
        let mut resp = exchange_once(worker, req, !initially_known).await?;
        if resp.need_code {
            resp = exchange_once(worker, req, true).await?;
        }
        Ok::<WireResponse, io::Error>(resp)
    };

    match tokio::time::timeout(req.timeout, fut).await {
        Err(_) => WorkerAttempt::Fatal(RunError::Timeout(req.timeout)),
        Ok(Err(io_err)) => WorkerAttempt::RetryableIo(io_err.to_string()),
        Ok(Ok(resp)) => {
            worker.known_shas.insert(sha);
            if resp.overflow {
                return WorkerAttempt::Fatal(RunError::StdoutLimitExceeded {
                    limit: req.max_stdout_bytes,
                });
            }
            let Ok(stdout) = STANDARD.decode(resp.out_b64.as_bytes()) else {
                return WorkerAttempt::RetryableIo("WSL Worker stdout Base64 解码失败".to_owned());
            };
            let stderr = STANDARD.decode(resp.err_b64.as_bytes()).unwrap_or_default();
            if stdout.len() > req.max_stdout_bytes {
                return WorkerAttempt::Fatal(RunError::StdoutLimitExceeded {
                    limit: req.max_stdout_bytes,
                });
            }
            WorkerAttempt::Done(RunOutput {
                status: elves_core::process::exit_status_from_code(resp.code),
                stdout,
                stderr,
            })
        }
    }
}

async fn kill_broken_worker(mut worker: LiveWorker) {
    drop(worker.stdin);
    let _ = worker.child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(200), worker.child.wait()).await;
}

async fn run_oneshot_fallback(req: &PooledScriptRequest<'_>) -> Result<RunOutput, RunError> {
    let mut cmd = build_wsl_python_command(&WslPythonCommandOptions {
        distribution: req.distribution,
        user: req.user,
        cd: req.cd,
        login_shell: req.login_shell,
        python_args: &ISOLATED_PYTHON_ARGS,
        script_label: req.script.label(),
        capture_stderr: true,
    });
    cmd.args(req.script_args);
    let child = cmd.spawn().map_err(RunError::Io)?;
    let payload = req.script.encode_payload(req.stdin_bytes);
    run_child_with_stdin(
        child,
        payload,
        req.timeout,
        req.max_stdout_bytes,
        req.max_stderr_bytes,
    )
    .await
}

/// 优先经按 `(distribution, user, login_shell)` 复用的常驻 `WslPythonWorker` 执行嵌入式脚本，
/// 遇到闲置管道断开或协议异常时记录诊断日志并自动回退至单次 `wsl.exe` 执行。
pub(crate) async fn run_pooled_script(
    req: &PooledScriptRequest<'_>,
) -> Result<RunOutput, RunError> {
    let started = Instant::now();
    let key = WslWorkerKey {
        distribution: req.distribution.to_owned(),
        user: req.user.to_owned(),
        login_shell: req.login_shell,
    };
    let pool = global_pool();

    // 1. 优先复用池中存活的热 Worker；若热 Worker 在闲置期间管道已断，自动淘汰并尝试新建 Worker。
    if let Some(mut warm) = checkout_idle_worker(pool, &key, WORKER_IDLE_TTL) {
        match execute_on_worker(&mut warm, req).await {
            WorkerAttempt::Done(out) => {
                checkin_worker_to_pool(pool, key, warm, WORKER_IDLE_TTL);
                return Ok(out);
            }
            WorkerAttempt::Fatal(err) => {
                kill_broken_worker(warm).await;
                emit_worker_log(
                    req.logger,
                    "wsl_worker.error",
                    json!({
                        "distribution": req.distribution,
                        "script": req.script.label(),
                        "phase": "warm_worker",
                        "error": err.to_string(),
                        "durationMs": started.elapsed().as_millis() as u64,
                    }),
                );
                return Err(err);
            }
            WorkerAttempt::RetryableIo(reason) => {
                kill_broken_worker(warm).await;
                emit_worker_log(
                    req.logger,
                    "wsl_worker.evicted_stale",
                    json!({
                        "distribution": req.distribution,
                        "script": req.script.label(),
                        "reason": reason,
                    }),
                );
            }
        }
    }

    // 2. 冷启动新常驻 Worker；若新建或握手失败，记录 `wsl_worker.fallback` 并无缝退回一次性调用。
    match spawn_wsl_worker(&key).await {
        Ok(mut fresh) => match execute_on_worker(&mut fresh, req).await {
            WorkerAttempt::Done(out) => {
                checkin_worker_to_pool(pool, key, fresh, WORKER_IDLE_TTL);
                Ok(out)
            }
            WorkerAttempt::Fatal(err) => {
                kill_broken_worker(fresh).await;
                emit_worker_log(
                    req.logger,
                    "wsl_worker.error",
                    json!({
                        "distribution": req.distribution,
                        "script": req.script.label(),
                        "phase": "fresh_worker",
                        "error": err.to_string(),
                        "durationMs": started.elapsed().as_millis() as u64,
                    }),
                );
                Err(err)
            }
            WorkerAttempt::RetryableIo(reason) => {
                kill_broken_worker(fresh).await;
                emit_worker_log(
                    req.logger,
                    "wsl_worker.fallback",
                    json!({
                        "distribution": req.distribution,
                        "script": req.script.label(),
                        "reason": reason,
                        "durationMs": started.elapsed().as_millis() as u64,
                    }),
                );
                run_oneshot_fallback(req).await
            }
        },
        Err(spawn_err) => {
            emit_worker_log(
                req.logger,
                "wsl_worker.fallback",
                json!({
                    "distribution": req.distribution,
                    "script": req.script.label(),
                    "reason": format!("spawn_failed: {spawn_err}"),
                    "durationMs": started.elapsed().as_millis() as u64,
                }),
            );
            run_oneshot_fallback(req).await
        }
    }
}

/// 带 `ServiceDispatchGuard` 授权门控的常驻池脚本执行：
/// 授权拒绝时严格返回 `GuardedRunError::BeforeDispatch`（未向任何 WSL 进程派发请求）；
/// 授权提交通过后再复用常驻 `WslPythonWorker` 执行。
pub(crate) async fn run_pooled_script_guarded(
    req: &PooledScriptRequest<'_>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
) -> Result<RunOutput, GuardedRunError> {
    let permit = guard
        .prepare_dispatch()
        .await
        .map_err(GuardedRunError::BeforeDispatch)?;
    let dispatched = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = std::sync::Arc::clone(&dispatched);
    if let Err(err) = permit.commit(Box::new(move || {
        flag.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    })) {
        if dispatched.load(std::sync::atomic::Ordering::Acquire) {
            return Err(GuardedRunError::AfterDispatch(RunError::Io(
                io::Error::other(err.to_string()),
            )));
        }
        return Err(GuardedRunError::BeforeDispatch(err));
    }
    run_pooled_script(req)
        .await
        .map_err(GuardedRunError::AfterDispatch)
}

#[cfg(test)]
mod tests {
    use std::process::Stdio;

    use super::*;
    use crate::wsl_python::build_stdin_bootstrap;

    enum LocalPythonWorker {
        Python3Unavailable,
        Ready(LiveWorker),
    }

    async fn find_local_python3() -> Option<&'static str> {
        for candidate in ["python3", "python"] {
            let mut probe = elves_core::process::hidden_tokio_command(candidate);
            probe
                .args(ISOLATED_PYTHON_ARGS)
                .args([
                    "-c",
                    "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if let Ok(status) = probe.status().await
                && status.success()
            {
                return Some(candidate);
            }
        }
        None
    }

    async fn spawn_local_python_worker() -> io::Result<LocalPythonWorker> {
        let Some(candidate) = find_local_python3().await else {
            return Ok(LocalPythonWorker::Python3Unavailable);
        };
        let bootstrap = build_stdin_bootstrap("wsl_persistent_worker.py");
        let mut cmd = elves_core::process::hidden_tokio_command(candidate);
        cmd.args(ISOLATED_PYTHON_ARGS)
            .args(["-c", &bootstrap])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let child = cmd.spawn().map_err(|err| {
            io::Error::new(
                err.kind(),
                format!("启动本地 {candidate} 常驻 Worker 失败: {err}"),
            )
        })?;
        let worker = init_spawned_worker(child).await.map_err(|err| {
            io::Error::new(
                err.kind(),
                format!("初始化/握手本地 {candidate} 常驻 Worker 失败: {err}"),
            )
        })?;
        Ok(LocalPythonWorker::Ready(worker))
    }

    #[tokio::test]
    async fn persistent_worker_handles_warm_cache_isolation_exit_codes_and_overflow_boundaries() {
        let mut worker = match spawn_local_python_worker().await {
            Ok(LocalPythonWorker::Ready(worker)) => worker,
            Ok(LocalPythonWorker::Python3Unavailable) => return,
            Err(err) => panic!("本机已检测到可用 Python 3，但常驻 Worker 启动/握手失败：{err}"),
        };
        let worker_pid = worker.child.id();

        static ECHO_SCRIPT: CachedScript = CachedScript::new(
            "echo_boundary.py",
            r#"import json, os, sys
raw = sys.stdin.buffer.read().decode("utf-8")
data = json.loads(raw) if raw else {}
if data.get("mode") == "exit_code":
    sys.stderr.write("custom-err")
    sys.exit(7)
if data.get("mode") == "raise":
    raise RuntimeError("boom-trace")
if data.get("mode") == "overflow":
    sys.stdout.write("X" * 4096)
    sys.exit(0)
out = {"pid": os.getpid(), "argv": sys.argv, "val": data.get("val")}
sys.stdout.write(json.dumps(out))
"#,
        );

        // 1. 首次冷编译调用 + 第二次热字节码缓存复用（同一个 Python PID，不重启进程，不重发源码！）
        let req1 = PooledScriptRequest {
            distribution: "test",
            user: "dev",
            cd: None,
            login_shell: false,
            script: &ECHO_SCRIPT,
            script_args: &["a1", "a2"],
            stdin_bytes: br#"{"val":42}"#,
            timeout: Duration::from_secs(5),
            max_stdout_bytes: 1024,
            max_stderr_bytes: 1024,
            logger: None,
        };
        let out1 = match execute_on_worker(&mut worker, &req1).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("首次调用应成功"),
        };
        assert!(out1.status.success());
        let v1: serde_json::Value = serde_json::from_slice(&out1.stdout).unwrap();
        assert_eq!(v1["val"], 42);
        assert_eq!(v1["argv"], json!(["echo_boundary.py", "a1", "a2"]));

        // 第二次调用不同的参数与 stdin，确认命中 known_shas 且 argv 无串扰、PID 完全一致
        assert!(worker.known_shas.contains(ECHO_SCRIPT.code_sha256()));
        let req2 = PooledScriptRequest {
            script_args: &["only_one"],
            stdin_bytes: br#"{"val":99}"#,
            ..req1
        };
        let out2 = match execute_on_worker(&mut worker, &req2).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("热缓存调用应成功"),
        };
        let v2: serde_json::Value = serde_json::from_slice(&out2.stdout).unwrap();
        assert_eq!(
            v2["pid"], v1["pid"],
            "必须复用同一个常驻 Python Worker 进程"
        );
        assert_eq!(v2["argv"], json!(["echo_boundary.py", "only_one"]));
        assert_eq!(v2["val"], 99);

        // 2. SystemExit(7) 边界：精确保留退出码 7 与 stderr，且不杀死常驻 Worker！
        let req_exit = PooledScriptRequest {
            stdin_bytes: br#"{"mode":"exit_code"}"#,
            ..req1
        };
        let out_exit = match execute_on_worker(&mut worker, &req_exit).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("SystemExit 应正常回包而非断管"),
        };
        assert_eq!(out_exit.status.code(), Some(7));
        assert_eq!(String::from_utf8_lossy(&out_exit.stderr), "custom-err");
        assert_eq!(worker.child.id(), worker_pid);

        // 3. 未捕获异常边界：捕获 traceback 进 stderr、退出码 1，且后续请求依然正常健康运行！
        let req_err = PooledScriptRequest {
            stdin_bytes: br#"{"mode":"raise"}"#,
            ..req1
        };
        let out_err = match execute_on_worker(&mut worker, &req_err).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("异常应被隔离捕获"),
        };
        assert_eq!(out_err.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&out_err.stderr).contains("boom-trace"));

        // 4. StdoutLimitExceeded 边界：精确触发 Fatal(StdoutLimitExceeded)
        let req_over = PooledScriptRequest {
            stdin_bytes: br#"{"mode":"overflow"}"#,
            max_stdout_bytes: 512,
            ..req1
        };
        match execute_on_worker(&mut worker, &req_over).await {
            WorkerAttempt::Fatal(RunError::StdoutLimitExceeded { limit: 512 }) => {}
            other => panic!(
                "应触发输出超限拦截，实得 {:?}",
                std::mem::discriminant(&other)
            ),
        }

        // 5. 登录 Shell 横幅噪声免疫边界：模拟 `.bash_profile` / `/etc/profile` 在协议帧前向真实 stdout 打印多行噪声，仍能精准对齐哨兵帧。
        static BANNER_NOISE_SCRIPT: CachedScript = CachedScript::new(
            "banner_noise.py",
            r#"import os, sys
os.write(1, b"Welcome to Ubuntu 24.04 LTS\nLast login: Mon Dec 22\n")
sys.stdout.write("clean-payload")
"#,
        );
        let req_banner = PooledScriptRequest {
            script: &BANNER_NOISE_SCRIPT,
            stdin_bytes: b"",
            max_stdout_bytes: 1024,
            ..req1
        };
        let out_banner = match execute_on_worker(&mut worker, &req_banner).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("带登录横幅噪声的响应仍应精准提取协议帧"),
        };
        assert_eq!(String::from_utf8_lossy(&out_banner.stdout), "clean-payload");

        // 6. 标准库隔离边界：脚本会切到用户主目录执行，那里的 `.py` 文件不得被当成模块导入。
        static HOME_MODULE_SCRIPT: CachedScript = CachedScript::new(
            "home_module.py",
            r#"import sys
try:
    import elves_home_module
    sys.stdout.write("imported")
except ModuleNotFoundError:
    sys.stdout.write("isolated")
"#,
        );
        let home = tempfile::tempdir().expect("tempdir");
        std::fs::write(home.path().join("elves_home_module.py"), "").expect("写入主目录模块");
        let home_path = home.path().to_string_lossy().into_owned();
        let req_home = PooledScriptRequest {
            cd: Some(&home_path),
            script: &HOME_MODULE_SCRIPT,
            stdin_bytes: b"",
            ..req1
        };
        let out_home = match execute_on_worker(&mut worker, &req_home).await {
            WorkerAttempt::Done(o) => o,
            _ => panic!("主目录隔离检查应正常回包"),
        };
        assert_eq!(String::from_utf8_lossy(&out_home.stdout), "isolated");

        // 7. 断管淘汰与诊断日志记录边界：主动杀死热 Worker 后入池，触发 run_pooled_script 自动记录 evicted_stale + fallback 日志。
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let log_path = temp_dir.path().join("worker-diag.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());
        let _ = worker.child.start_kill();
        let _ = worker.child.wait().await;
        let test_key = WslWorkerKey {
            distribution: "__nonexistent_distro_for_worker_test__".to_owned(),
            user: "nobody".to_owned(),
            login_shell: false,
        };
        checkin_worker_to_pool(global_pool(), test_key, worker, WORKER_IDLE_TTL);
        let req_broken = PooledScriptRequest {
            distribution: "__nonexistent_distro_for_worker_test__",
            user: "nobody",
            logger: Some(&logger),
            ..req1
        };
        let _ = run_pooled_script(&req_broken).await;
        let logged = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            logged.contains("wsl_worker.evicted_stale") || logged.contains("wsl_worker.fallback"),
            "Worker 断管回退必须记录诊断日志，实得: {logged}"
        );
    }
}
