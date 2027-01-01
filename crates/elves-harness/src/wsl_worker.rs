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
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use elves_core::diagnostic_log::DiagnosticLogger;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdout;

use crate::wsl_gateway::{
    ShutdownStage, SupervisedSpawnError, SupervisedWslChild, WakePolicy, WakeReason, WslTarget,
    check_wsl_wake, wrap_linux_oneshot_script_with_parent_watchdog,
    wrap_linux_script_with_parent_watchdog,
};
use crate::wsl_python::{
    CachedScript, GuardedRunError, RunError, RunOutput, WslPythonCommandOptions,
    build_stdin_bootstrap, encode_script_and_stdin_payload, encode_script_header,
    run_wsl_python_oneshot_after_wake_check, run_wsl_python_with_policy,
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

/// 常驻池内的单个受管 Worker：
/// 字段顺序刻意将 `stdout` 置于 `SupervisedWslChild` 之前，且 `stdin` 由 `SupervisedWslChild` 内部管理，
/// 彻底消除旧版先 Drop `Child`（触发 `kill_on_drop`）后关 `stdin` 的缺陷；所有退出路径统一经
/// `graceful_shutdown().await` 走 4 阶段有界优雅关闭（OPT-046）。
struct LiveWorker {
    stdout: BufReader<ChildStdout>,
    child: SupervisedWslChild,
    known_shas: HashSet<String>,
    next_id: u64,
    last_used: Instant,
}

impl LiveWorker {
    async fn graceful_shutdown(self) -> ShutdownStage {
        drop(self.stdout);
        self.child.graceful_shutdown().await
    }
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

struct PoolInner {
    buckets: PoolMap,
    reaper_running: bool,
}

/// 按 `(distribution, user, login_shell)` 分桶的常驻 Worker 池，每池最多运行 **1 个** 合并空闲巡检任务。
struct WorkerPool {
    inner: Mutex<PoolInner>,
    reaper_notify: tokio::sync::Notify,
    #[cfg(test)]
    reaper_spawns: std::sync::atomic::AtomicU64,
}

impl WorkerPool {
    fn new() -> Self {
        Self {
            inner: Mutex::new(PoolInner {
                buckets: HashMap::new(),
                reaper_running: false,
            }),
            reaper_notify: tokio::sync::Notify::new(),
            #[cfg(test)]
            reaper_spawns: std::sync::atomic::AtomicU64::new(0),
        }
    }
}

fn global_pool() -> &'static Arc<WorkerPool> {
    static POOL: OnceLock<Arc<WorkerPool>> = OnceLock::new();
    POOL.get_or_init(|| Arc::new(WorkerPool::new()))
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
        .get_or_init(|| {
            // 为常驻 Worker 脚本注入 Linux 端父管道 POLLHUP 2.0s 自毁进程组看门狗（OPT-046）。
            let wrapped = wrap_linux_script_with_parent_watchdog(WSL_PERSISTENT_WORKER_PY);
            encode_script_header(&wrapped)
        })
        .as_slice()
}

async fn retire_workers_parallel(workers: Vec<LiveWorker>) {
    if workers.is_empty() {
        return;
    }
    if workers.len() == 1 {
        let worker = workers.into_iter().next().unwrap();
        let _ = worker.graceful_shutdown().await;
        return;
    }
    let mut set = tokio::task::JoinSet::new();
    for worker in workers {
        set.spawn(async move {
            let _ = worker.graceful_shutdown().await;
        });
    }
    while set.join_next().await.is_some() {}
}

fn take_idle_worker_from_pool(
    pool: &WorkerPool,
    key: &WslWorkerKey,
    idle_ttl: Duration,
) -> (Option<LiveWorker>, Vec<LiveWorker>) {
    let mut expired = Vec::new();
    let mut chosen = None;
    {
        let mut guard = pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(bucket) = guard.buckets.get_mut(key) {
            while let Some(mut candidate) = bucket.pop() {
                if candidate.last_used.elapsed() >= idle_ttl {
                    expired.push(candidate);
                    continue;
                }
                if let Ok(None) = candidate.child.try_wait() {
                    chosen = Some(candidate);
                    break;
                }
                expired.push(candidate);
            }
            if bucket.is_empty() {
                guard.buckets.remove(key);
            }
        }
    }
    (chosen, expired)
}

async fn checkout_idle_worker(
    pool: &WorkerPool,
    key: &WslWorkerKey,
    idle_ttl: Duration,
) -> Option<LiveWorker> {
    let (chosen, expired) = take_idle_worker_from_pool(pool, key, idle_ttl);
    // 路径 1：取出时发现的过期/失效 Worker 在锁外经 4 阶段优雅关闭，禁止 0ms start_kill。
    retire_workers_parallel(expired).await;
    chosen
}

async fn run_pool_idle_reaper(pool: Arc<WorkerPool>, idle_ttl: Duration) {
    loop {
        let (expired, next_wait) = {
            let mut guard = pool.inner.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            let mut expired = Vec::new();
            let mut earliest_deadline: Option<Instant> = None;
            let mut empty_keys = Vec::new();
            for (key, bucket) in guard.buckets.iter_mut() {
                let mut i = 0;
                while i < bucket.len() {
                    if bucket[i].last_used.elapsed() >= idle_ttl {
                        expired.push(bucket.swap_remove(i));
                    } else {
                        let deadline = bucket[i].last_used + idle_ttl;
                        earliest_deadline = Some(match earliest_deadline {
                            Some(cur) => cur.min(deadline),
                            None => deadline,
                        });
                        i += 1;
                    }
                }
                if bucket.is_empty() {
                    empty_keys.push(key.clone());
                }
            }
            for key in empty_keys {
                guard.buckets.remove(&key);
            }
            match earliest_deadline {
                Some(deadline) => {
                    let wait = deadline.saturating_duration_since(now) + Duration::from_millis(25);
                    (expired, Some(wait))
                }
                None => {
                    guard.reaper_running = false;
                    (expired, None)
                }
            }
        };
        // 路径 3（evict_idle）：到期空闲 Worker 统一并行走 4 阶段优雅关闭，避免无界 spawn 与 0ms 硬杀。
        retire_workers_parallel(expired).await;
        let Some(wait) = next_wait else {
            return;
        };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = pool.reaper_notify.notified() => {}
        }
    }
}

async fn checkin_worker_to_pool(
    pool: &Arc<WorkerPool>,
    key: WslWorkerKey,
    mut worker: LiveWorker,
    idle_ttl: Duration,
) {
    worker.last_used = Instant::now();
    let mut to_retire = Vec::new();
    let mut spawn_reaper = false;
    let mut notify_reaper = false;
    {
        let mut guard = pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        let pushed_worker = {
            let bucket = guard.buckets.entry(key.clone()).or_default();
            let mut i = 0;
            while i < bucket.len() {
                if bucket[i].last_used.elapsed() >= idle_ttl {
                    to_retire.push(bucket.swap_remove(i));
                } else {
                    i += 1;
                }
            }
            if bucket.len() >= MAX_IDLE_WORKERS_PER_KEY {
                // 路径 2：池满淘汰，释放锁后经 4 阶段优雅关闭，不再直接 start_kill。
                to_retire.push(worker);
                false
            } else {
                bucket.push(worker);
                true
            }
        };
        if guard.buckets.get(&key).is_some_and(Vec::is_empty) {
            guard.buckets.remove(&key);
        }
        if pushed_worker {
            if !guard.reaper_running {
                guard.reaper_running = true;
                spawn_reaper = true;
            } else {
                notify_reaper = true;
            }
        }
    }
    if spawn_reaper {
        #[cfg(test)]
        pool.reaper_spawns
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        tokio::spawn(run_pool_idle_reaper(Arc::clone(pool), idle_ttl));
    } else if notify_reaper {
        pool.reaper_notify.notify_one();
    }
    retire_workers_parallel(to_retire).await;
}

async fn spawn_wsl_worker(
    key: &WslWorkerKey,
    policy: WakePolicy,
) -> Result<LiveWorker, SupervisedSpawnError> {
    let target = WslTarget::new(&key.distribution, Some(&key.user));
    let login_shell = key.login_shell;
    let supervised = SupervisedWslChild::spawn_wsl(target, policy, |cmd| {
        if login_shell {
            cmd.args(["--exec", "/bin/bash", "-lc", "exec \"$@\"", "--", "python3"]);
        } else {
            cmd.args(["--exec", "python3"]);
        }
        cmd.args(ISOLATED_PYTHON_ARGS);
        let bootstrap = build_stdin_bootstrap("wsl_persistent_worker.py");
        cmd.args(["-c", &bootstrap]);
        cmd.stderr(Stdio::null());
    })
    .await?;
    let worker = init_spawned_worker(supervised)
        .await
        .map_err(SupervisedSpawnError::Io)?;
    if matches!(policy, WakePolicy::AllowWake(_)) {
        // Worker 握手成功时目标 WSL 已处于 Running 态，二次失效 1.5s 快照避免写后 RequireRunning 回读误判离线。
        crate::wsl_gateway::wake_policy::invalidate_running_wsl_cache();
    }
    Ok(worker)
}

async fn init_spawned_worker(mut child: SupervisedWslChild) -> io::Result<LiveWorker> {
    let stdout = child
        .take_stdout()
        .ok_or_else(|| io::Error::other("WSL Worker 缺少 stdout 管道"))?;
    let stdin = child
        .stdin_mut()
        .ok_or_else(|| io::Error::other("WSL Worker 缺少 stdin 管道"))?;
    if let Err(err) = async {
        stdin.write_all(worker_header_bytes()).await?;
        stdin.flush().await
    }
    .await
    {
        drop(stdout);
        let _ = child.graceful_shutdown().await;
        return Err(err);
    }
    Ok(LiveWorker {
        stdout: BufReader::new(stdout),
        child,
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
    let stdin = worker
        .child
        .stdin_mut()
        .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "WSL Worker stdin 已关闭"))?;
    stdin.write_all(&line).await?;
    stdin.flush().await?;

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

async fn run_oneshot_fallback(
    req: &PooledScriptRequest<'_>,
    policy: WakePolicy,
    already_checked_allow_wake: bool,
) -> Result<RunOutput, RunError> {
    let opts = WslPythonCommandOptions {
        distribution: req.distribution,
        user: req.user,
        cd: req.cd,
        login_shell: req.login_shell,
        python_args: &ISOLATED_PYTHON_ARGS,
        script_label: req.script.label(),
        capture_stderr: true,
    };
    let wrapped_source = wrap_linux_oneshot_script_with_parent_watchdog(req.script.source());
    let payload = encode_script_and_stdin_payload(&wrapped_source, req.stdin_bytes);
    if already_checked_allow_wake && matches!(policy, WakePolicy::AllowWake(_)) {
        run_wsl_python_oneshot_after_wake_check(
            &opts,
            req.script_args,
            payload,
            req.timeout,
            req.max_stdout_bytes,
            req.max_stderr_bytes,
        )
        .await
    } else {
        run_wsl_python_with_policy(
            &opts,
            req.script_args,
            payload,
            req.timeout,
            req.max_stdout_bytes,
            req.max_stderr_bytes,
            policy,
        )
        .await
    }
}

/// 优先经按 `(distribution, user, login_shell)` 复用的常驻 `WslPythonWorker` 执行嵌入式脚本，
/// 遇到闲置管道断开或协议异常时记录诊断日志并自动回退至受管单次 `wsl_python` 执行。
/// 默认保留既有 `AllowWake` 语义，避免破坏主动保存类调用方；被动读取路径请使用 [`run_pooled_script_with_policy`]。
pub(crate) async fn run_pooled_script(
    req: &PooledScriptRequest<'_>,
) -> Result<RunOutput, RunError> {
    run_pooled_script_with_policy(req, WakePolicy::AllowWake(WakeReason::UserConfigSave)).await
}

/// 带显式 [`WakePolicy`] 门控的常驻池脚本执行入口：
/// `RequireRunning` 下目标发行版未运行时零唤醒直接返回带 [`crate::wsl_gateway::WslStoppedError`] 的 `RunError`。
pub(crate) async fn run_pooled_script_with_policy(
    req: &PooledScriptRequest<'_>,
    policy: WakePolicy,
) -> Result<RunOutput, RunError> {
    if matches!(policy, WakePolicy::RequireRunning) {
        check_wsl_wake(req.distribution, WakePolicy::RequireRunning).await?;
    }
    Box::pin(run_pooled_script_inner(req, policy)).await
}

async fn run_pooled_script_inner(
    req: &PooledScriptRequest<'_>,
    policy: WakePolicy,
) -> Result<RunOutput, RunError> {
    let started = Instant::now();
    let key = WslWorkerKey {
        distribution: req.distribution.to_owned(),
        user: req.user.to_owned(),
        login_shell: req.login_shell,
    };
    let pool = global_pool();
    let mut allow_wake_already_recorded = false;

    // 1. 优先复用池中存活的热 Worker；若热 Worker 在闲置期间管道已断，经 4 阶段优雅淘汰并尝试新建 Worker。
    if let Some(mut warm) = checkout_idle_worker(pool, &key, WORKER_IDLE_TTL).await {
        // 热 Worker 存活已证明目标发行版正在运行：仅按原因刷新前台活跃时钟，避免遇瞬态空缓存误记 wake_count。
        if let WakePolicy::AllowWake(reason) = policy
            && reason.refreshes_foreground_activity()
        {
            crate::wsl_gateway::record_foreground_activity(req.distribution);
        }
        match execute_on_worker(&mut warm, req).await {
            WorkerAttempt::Done(out) => {
                checkin_worker_to_pool(pool, key, warm, WORKER_IDLE_TTL).await;
                return Ok(out);
            }
            WorkerAttempt::Fatal(err) => {
                // 路径 4：超时/输出超限经 4 阶段优雅关闭。
                let _ = warm.graceful_shutdown().await;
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
                // 路径 5：热 Worker 断管/故障剔除经 4 阶段优雅关闭。
                let _ = warm.graceful_shutdown().await;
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

    // 2. 冷启动新常驻 Worker；若准入被 RequireRunning 拦截直接返回（绝不降级绕过），
    //    若新建或握手失败则记录 `wsl_worker.fallback` 并无缝退回受管一次性调用。
    let spawn_policy = if allow_wake_already_recorded {
        WakePolicy::RequireRunning
    } else {
        policy
    };
    match spawn_wsl_worker(&key, spawn_policy).await {
        Ok(mut fresh) => {
            if matches!(policy, WakePolicy::AllowWake(_)) {
                allow_wake_already_recorded = true;
            }
            match execute_on_worker(&mut fresh, req).await {
                WorkerAttempt::Done(out) => {
                    checkin_worker_to_pool(pool, key, fresh, WORKER_IDLE_TTL).await;
                    Ok(out)
                }
                WorkerAttempt::Fatal(err) => {
                    let _ = fresh.graceful_shutdown().await;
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
                    let _ = fresh.graceful_shutdown().await;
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
                    run_oneshot_fallback(req, policy, allow_wake_already_recorded).await
                }
            }
        }
        Err(SupervisedSpawnError::Stopped(stopped)) => {
            if allow_wake_already_recorded {
                // 极罕见竞态：刚用热 Worker 时发行版正好停机，按原 AllowWake 策略回退一次性执行。
                run_oneshot_fallback(req, policy, false).await
            } else {
                Err(RunError::from(stopped))
            }
        }
        Err(SupervisedSpawnError::Io(spawn_err)) => {
            if matches!(policy, WakePolicy::AllowWake(_)) {
                allow_wake_already_recorded = true;
            }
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
            run_oneshot_fallback(req, policy, allow_wake_already_recorded).await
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
    run_pooled_script_guarded_with_policy(
        req,
        guard,
        WakePolicy::AllowWake(WakeReason::UserConfigSave),
    )
    .await
}

/// 带 `ServiceDispatchGuard` 与显式 [`WakePolicy`] 的常驻池脚本执行入口。
pub(crate) async fn run_pooled_script_guarded_with_policy(
    req: &PooledScriptRequest<'_>,
    guard: &dyn crate::codex_service::ServiceDispatchGuard,
    policy: WakePolicy,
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
    run_pooled_script_with_policy(req, policy)
        .await
        .map_err(GuardedRunError::AfterDispatch)
}

async fn shutdown_pool(pool: &WorkerPool) {
    let workers: Vec<LiveWorker> = {
        let mut guard = pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .buckets
            .drain()
            .flat_map(|(_, bucket)| bucket)
            .collect()
    };
    pool.reaper_notify.notify_one();
    // 路径 6：并行优雅排空池内全部 Worker，确保每个 Worker 走 Stage 1 EOF 自然退出。
    retire_workers_parallel(workers).await;
}

/// 服务受控关停时并行优雅排空全局常驻 `WslPythonWorker` 池（经 `SupervisedWslChild::graceful_shutdown`）。
pub(crate) async fn shutdown_all_workers() {
    shutdown_pool(global_pool()).await;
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
            .kill_on_drop(false);
        let child = cmd.spawn().map_err(|err| {
            io::Error::new(
                err.kind(),
                format!("启动本地 {candidate} 常驻 Worker 失败: {err}"),
            )
        })?;
        let supervised =
            SupervisedWslChild::from_spawned(child, None, crate::wsl_gateway::next_wsl_token());
        let worker = init_spawned_worker(supervised).await.map_err(|err| {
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

        // 7. 断管淘汰与诊断日志记录边界：让热 Worker 经 os._exit(0) 自行断开后入池，触发 run_pooled_script 自动记录 evicted_stale + fallback 日志。
        let temp_dir = tempfile::tempdir().expect("tempdir");
        let log_path = temp_dir.path().join("worker-diag.log");
        let logger = DiagnosticLogger::with_path(log_path.clone());
        static EXIT_NOW_SCRIPT: CachedScript =
            CachedScript::new("exit_now.py", "import os; os._exit(0)\n");
        let _ = execute_on_worker(
            &mut worker,
            &PooledScriptRequest {
                script: &EXIT_NOW_SCRIPT,
                stdin_bytes: b"",
                ..req1
            },
        )
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), worker.child.wait()).await;
        let test_key = WslWorkerKey {
            distribution: "__nonexistent_distro_for_worker_test__".to_owned(),
            user: "nobody".to_owned(),
            login_shell: false,
        };
        checkin_worker_to_pool(global_pool(), test_key, worker, WORKER_IDLE_TTL).await;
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

    #[tokio::test]
    async fn pool_eviction_merged_reaper_and_shutdown_all_use_graceful_stage1_without_stage4() {
        let _metrics_guard = crate::wsl_gateway::stage_metrics_test_lock().lock().await;
        let require_worker = |res: io::Result<LocalPythonWorker>, label: &str| match res {
            Ok(LocalPythonWorker::Ready(worker)) => worker,
            Ok(LocalPythonWorker::Python3Unavailable) => {
                panic!("UNMEASURED: 测试宿主机缺少本机 python3，无法启动 {label}")
            }
            Err(err) => panic!("启动测试 {label} 失败：{err}"),
        };
        let w1 = require_worker(spawn_local_python_worker().await, "Worker 1");
        let w2 = require_worker(spawn_local_python_worker().await, "Worker 2");
        let w3 = require_worker(spawn_local_python_worker().await, "Worker 3");
        let pid1 = w1.child.id().expect("pid1");
        let pid2 = w2.child.id().expect("pid2");
        let pid3 = w3.child.id().expect("pid3");

        let before = crate::wsl_gateway::metrics_snapshot();
        let pool = Arc::new(WorkerPool::new());
        let key = WslWorkerKey {
            distribution: "opt046-local-pool-test".to_owned(),
            user: "dev".to_owned(),
            login_shell: false,
        };
        let idle_ttl = Duration::from_millis(250);

        // 连续归还 3 个 Worker（池上限为 2）：第 3 个应触发池满优雅淘汰，且合并空闲巡检仅 spawn 1 次。
        checkin_worker_to_pool(&pool, key.clone(), w1, idle_ttl).await;
        checkin_worker_to_pool(&pool, key.clone(), w2, idle_ttl).await;
        checkin_worker_to_pool(&pool, key.clone(), w3, idle_ttl).await;
        assert_eq!(
            pool.reaper_spawns
                .load(std::sync::atomic::Ordering::Acquire),
            1,
            "多次归还只允许启动 1 个合并空闲巡检任务"
        );
        assert!(
            !elves_core::process::process_id_is_running(pid3),
            "池满淘汰的 Worker 必须经 Stage 1 优雅退出"
        );

        // 等待超过 idle_ttl 后，合并巡检任务应自动经 Stage 1 优雅回收剩余 2 个空闲 Worker 并自行退出。
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline
            && (elves_core::process::process_id_is_running(pid1)
                || elves_core::process::process_id_is_running(pid2)
                || pool
                    .inner
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .reaper_running)
        {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        assert!(!elves_core::process::process_id_is_running(pid1));
        assert!(!elves_core::process::process_id_is_running(pid2));
        assert!(
            !pool
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reaper_running,
            "池空后合并空闲巡检任务必须自行退出"
        );

        // 验证 shutdown_pool 并行优雅排空全部活跃池内 Worker。
        let s1 = require_worker(spawn_local_python_worker().await, "shutdown Worker 1");
        let s2 = require_worker(spawn_local_python_worker().await, "shutdown Worker 2");
        let spid1 = s1.child.id().expect("spid1");
        let spid2 = s2.child.id().expect("spid2");
        checkin_worker_to_pool(&pool, key.clone(), s1, Duration::from_secs(60)).await;
        checkin_worker_to_pool(&pool, key, s2, Duration::from_secs(60)).await;

        let started = Instant::now();
        shutdown_pool(&pool).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "并行优雅排空应远快于超时阈值，实耗 {:?}",
            started.elapsed()
        );
        assert!(!elves_core::process::process_id_is_running(spid1));
        assert!(!elves_core::process::process_id_is_running(spid2));

        let after = crate::wsl_gateway::metrics_snapshot();
        assert!(
            after.stage1_eof_exits >= before.stage1_eof_exits + 5,
            "全部 5 个 Worker 退出均应命中 Stage 1 EOF"
        );
        assert_eq!(
            after.stage4_forced_kills, before.stage4_forced_kills,
            "常态回收与排空不得触发 Stage 4 强杀"
        );
    }

    #[tokio::test]
    async fn run_pooled_script_with_policy_blocks_stopped_wsl_without_wake() {
        let distro = "opt046-worker-stopped-distro";
        let _guard = crate::wsl_gateway::wake_policy::override_wsl_running_for_test(distro, false);
        let before = crate::wsl_gateway::metrics_snapshot();
        static NOOP_SCRIPT: CachedScript = CachedScript::new("noop.py", "print('ok')\n");
        let err = run_pooled_script_with_policy(
            &PooledScriptRequest {
                distribution: distro,
                user: "elves-test",
                cd: None,
                login_shell: false,
                script: &NOOP_SCRIPT,
                script_args: &[],
                stdin_bytes: b"",
                timeout: Duration::from_secs(2),
                max_stdout_bytes: 1024,
                max_stderr_bytes: 1024,
                logger: None,
            },
            WakePolicy::RequireRunning,
        )
        .await
        .expect_err("RequireRunning 遇到 Stopped 发行版必须拦截");
        assert!(err.is_wsl_stopped());
        let after = crate::wsl_gateway::metrics_snapshot();
        assert_eq!(after.wake_count, before.wake_count);
        assert!(after.blocked_stopped_count >= before.blocked_stopped_count + 1);
    }
}
