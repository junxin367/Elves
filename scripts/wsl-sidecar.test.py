#!/usr/bin/env python3
"""OPT-046 阶段 2 `WslSidecar` 综合行为与非功能门禁回归套件（组 a / 2-a6）。

覆盖范围：
1. `fd 3/4` 帧通道隔离与防 `stdout` 污染（`fd 0/1 -> /dev/null`、Zygote 关闭 `fd 3/4`、SHA 缓存与溢出）；
2. 多线程并发下预 fork 单线程 `Zygote` 100 次 `os.fork()` 零死锁与 `SIGSEGV`/超时 `killpg` 隔离；
3. 45 MiB 大会话并发解析期间同 Sidecar 其他小会话推送延迟 P95 < 50ms；
4. 30×10 MiB 双层有界工作集（`ParsedTranscriptCache <= 8 / 32 MiB`、单会话 `> 16 MiB` 流式不驻留、
   持 `flock` 的 `SessionControlBlock` 零驱逐、`VmRSS < 96 MiB`、单进程 `inotify` fd 恒为 1）；
5. `shared_delta` 追加态增量推送与截断/原子替换/`last-prompt` 回退自动回退 `shared_snapshot`；
6. `v9fs` 自适应 `stat` 降级（250ms 活跃 / 2s 静止）与 `IN_Q_OVERFLOW` 全量 `stat` 对账；
7. `Draining` 跨步事务（`sdk_prepare -> sdk_delivered`）不撕裂与 `ClaudeDiscover` 发现；
8. 原生 `ReadTextFile` / `AtomicWriteTextFile` 属主/`0o640` 权限保真、修订冲突 `409`、只读/软链/目录 `403`；
9. `Shutdown` 帧、Stage 1 EOF 与 `fd 3` `POLLHUP` 2.0s 看门狗自毁零孤儿。

退出码语义（严格三态）：
- `0`: 全部测试通过；
- `1`: 存在断言失败或运行时错误；
- `2`: 未测到（前置 WSL/Python 环境未就绪或 0 用例命中）。
"""

import base64
import concurrent.futures
import errno
import hashlib
import json
import os
from pathlib import Path
import queue
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid


WSL_TEST_DISTRO = "wsl-elves-us"
WSL_TEST_USER = "elves-test"
CREATE_NO_WINDOW = 0x08000000


def _resolve_windows_wsl_exe():
    prog_w6432 = os.environ.get("ProgramW6432") or os.environ.get("ProgramFiles")
    if prog_w6432:
        candidate = Path(prog_w6432) / "WSL" / "wsl.exe"
        if candidate.is_file():
            return str(candidate)
    sys_root = os.environ.get("SystemRoot", r"C:\Windows")
    fallback = Path(sys_root) / "System32" / "wsl.exe"
    if fallback.is_file():
        return str(fallback)
    return "wsl.exe"


def _windows_path_to_wsl_mnt(path: Path) -> str:
    resolved = str(path.resolve())
    if len(resolved) >= 2 and resolved[1] == ":":
        drive = resolved[0].lower()
        rest = resolved[2:].replace("\\", "/")
        return f"/mnt/{drive}{rest}"
    return resolved.replace("\\", "/")


def _forward_to_wsl_on_windows() -> int:
    wsl_exe = _resolve_windows_wsl_exe()
    script_wsl = _windows_path_to_wsl_mnt(Path(__file__).resolve())
    override_sidecar = os.environ.get("ELVES_OPT046_SIDECAR_PY", "").strip()
    exec_args = []
    if override_sidecar:
        if len(override_sidecar) >= 2 and override_sidecar[1] == ":":
            sidecar_wsl = _windows_path_to_wsl_mnt(Path(override_sidecar))
        else:
            sidecar_wsl = override_sidecar
        exec_args.extend(["env", f"ELVES_OPT046_SIDECAR_PY={sidecar_wsl}"])
    exec_args.extend(["python3", "-u", script_wsl, *sys.argv[1:]])
    cmd = [
        wsl_exe,
        "-d",
        WSL_TEST_DISTRO,
        "-u",
        WSL_TEST_USER,
        "--exec",
        *exec_args,
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
    except OSError as exc:
        print(f"UNMEASURED: 无法经无窗口 wsl.exe 转发测试到 {WSL_TEST_DISTRO}: {exc}", file=sys.stderr)
        return 2
    return proc.returncode


if sys.platform == "win32":
    if __name__ == "__main__":
        sys.exit(_forward_to_wsl_on_windows())


import fcntl  # noqa: E402  (仅 Linux/WSL 环境执行)


REPO_ROOT = Path(__file__).resolve().parents[1]
SIDECAR_PY_PATH = Path(
    os.environ.get("ELVES_OPT046_SIDECAR_PY", "").strip()
    or str(REPO_ROOT / "crates/elves-harness/src/wsl_sidecar/sidecar.py")
)
CLAUDE_SHARED_PY_PATH = REPO_ROOT / "crates/elves-harness/src/claude_shared.py"


def build_stdin_bootstrap(label: str) -> str:
    return (
        "import base64,sys;exec(compile(base64.b64decode("
        f"sys.stdin.buffer.readline()).decode('utf-8'),'{label}','exec'),{{'__name__':'__main__'}})"
    )


def proc_exists(pid: int) -> bool:
    if pid <= 1:
        return False
    stat_path = Path(f"/proc/{pid}/stat")
    if not stat_path.exists():
        return False
    try:
        raw = stat_path.read_text(encoding="utf-8", errors="replace")
        state = raw.rsplit(") ", 1)[1].split()[0]
        return state not in ("Z", "X")
    except (OSError, IndexError):
        return False


def count_proc_inotify_fds(pid: int) -> int:
    fd_dir = Path(f"/proc/{pid}/fd")
    count = 0
    for entry in fd_dir.iterdir():
        try:
            target = os.readlink(entry)
        except OSError:
            continue
        if "inotify" in target:
            count += 1
    return count


def read_proc_vm_rss_bytes(pid: int) -> int:
    status = Path(f"/proc/{pid}/status").read_text(encoding="utf-8", errors="replace")
    for line in status.splitlines():
        if line.startswith("VmRSS:"):
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                return int(parts[1]) * 1024
    return 0


def make_user_row(row_uuid: str, text: str, parent_uuid=None, session_id="", ts=1700000000000, cwd="/tmp"):
    row = {
        "type": "user",
        "uuid": row_uuid,
        "timestamp": ts,
        "cwd": cwd,
        "message": {"role": "user", "content": text},
    }
    if parent_uuid is not None:
        row["parentUuid"] = parent_uuid
    if session_id:
        row["sessionId"] = session_id
    return row


def make_assistant_row(row_uuid: str, text: str, parent_uuid: str, session_id="", ts=1700000001000):
    row = {
        "type": "assistant",
        "uuid": row_uuid,
        "parentUuid": parent_uuid,
        "timestamp": ts,
        "message": {
            "id": f"msg-{row_uuid}",
            "role": "assistant",
            "model": "claude-sonnet-4-5",
            "stop_reason": "end_turn",
            "content": [{"type": "text", "text": text}],
            "usage": {"input_tokens": 10, "output_tokens": 12},
        },
    }
    if session_id:
        row["sessionId"] = session_id
    return row


def write_large_jsonl(path: Path, session_id: str, target_bytes: int, cwd="/tmp"):
    """生成体积不小于 target_bytes 的真实形态 Claude JSONL 转录文件（含 thinking.signature 与正文）。"""
    thinking_sig = "S" * 6144
    reply_text = "R" * 2048
    written = 0
    idx = 0
    parent = None
    with path.open("wb") as stream:
        while written < target_bytes:
            u_id = f"u-{idx:06d}"
            a_id = f"a-{idx:06d}"
            u_line = (
                json.dumps(
                    make_user_row(u_id, f"prompt-{idx}", parent, session_id=session_id, ts=1700000000000 + idx * 10, cwd=cwd),
                    separators=(",", ":"),
                )
                + "\n"
            ).encode("utf-8")
            a_row = make_assistant_row(a_id, f"{idx}:{reply_text}", u_id, session_id=session_id, ts=1700000000005 + idx * 10)
            a_row["message"]["content"].insert(0, {"type": "thinking", "thinking": "step", "signature": thinking_sig})
            a_line = (json.dumps(a_row, separators=(",", ":")) + "\n").encode("utf-8")
            stream.write(u_line)
            stream.write(a_line)
            written += len(u_line) + len(a_line)
            parent = a_id
            idx += 1
    return written, parent, idx


class SidecarHarness:
    """按与 Rust `sidecar.rs` 相同的 stdin Base64 引导方式启动真实 `sidecar.py` 进程。"""

    def __init__(self, env_overrides=None, ready_timeout=10.0):
        env = os.environ.copy()
        if env_overrides:
            env.update(env_overrides)
        bootstrap = build_stdin_bootstrap("sidecar.py")
        self.proc = subprocess.Popen(
            [sys.executable, "-I", "-u", "-c", bootstrap],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        sidecar_b64 = base64.b64encode(SIDECAR_PY_PATH.read_bytes()) + b"\n"
        shared_b64 = base64.b64encode(CLAUDE_SHARED_PY_PATH.read_bytes()).decode("ascii")
        init_line = (json.dumps({"op": "bootstrap", "claude_shared_b64": shared_b64}, separators=(",", ":")) + "\n").encode("utf-8")
        # 故意一次合并写入两行，验证 sidecar.py 能正确衔接 BufferedReader 预读字节再切换至 fd 3。
        self.proc.stdin.write(sidecar_b64 + init_line)
        self.proc.stdin.flush()

        self._write_lock = threading.Lock()
        self._id_lock = threading.Lock()
        self._next_id = 1
        self._pending = {}
        self._events = {}
        self._all_events = queue.Queue()
        self._ready_queue = queue.Queue()
        self._bad_lines = []
        self._closed = threading.Event()
        self._stderr_lines = []

        self._reader_thread = threading.Thread(target=self._read_loop, daemon=True)
        self._reader_thread.start()
        self._stderr_thread = threading.Thread(target=self._stderr_loop, daemon=True)
        self._stderr_thread.start()

        try:
            ready = self._ready_queue.get(timeout=ready_timeout)
        except queue.Empty as exc:
            stderr_tail = "".join(self._stderr_lines)[-1000:]
            self.kill()
            raise AssertionError(
                f"Sidecar 未在 {ready_timeout}s 内发送 Ready 帧 (rc={self.proc.poll()}, bad={self._bad_lines[:3]}, stderr={stderr_tail!r})"
            ) from exc
        if ready is None:
            stderr_tail = "".join(self._stderr_lines)[-1000:]
            raise AssertionError(
                f"Sidecar 在 Ready 握手前异常退出 (rc={self.proc.poll()}, bad={self._bad_lines[:3]}, stderr={stderr_tail!r})"
            )
        self.ready_frame = ready
        self.pid = int(ready["pid"])
        self.zygote_pid = int(ready["zygote_pid"])

    def _stderr_loop(self):
        try:
            for raw in self.proc.stderr:
                self._stderr_lines.append(raw.decode("utf-8", errors="replace"))
        except Exception:
            pass

    def _read_loop(self):
        try:
            for raw in self.proc.stdout:
                line = raw.decode("utf-8", errors="strict").strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except ValueError:
                    self._bad_lines.append(line[:200])
                    continue
                kind = frame.get("frame")
                if kind == "ready":
                    self._ready_queue.put(frame)
                elif kind == "response":
                    req_id = frame.get("id")
                    with self._id_lock:
                        waiter = self._pending.pop(req_id, None)
                    if waiter is not None:
                        waiter.put(frame)
                elif kind == "event":
                    stamped = (time.monotonic(), frame)
                    sub_id = frame.get("sub_id", "")
                    with self._id_lock:
                        q = self._events.setdefault(sub_id, queue.Queue())
                    q.put(stamped)
                    self._all_events.put(stamped)
                else:
                    self._bad_lines.append(line[:200])
        finally:
            self._closed.set()
            self._ready_queue.put(None)
            with self._id_lock:
                for waiter in list(self._pending.values()):
                    waiter.put(None)
                self._pending.clear()

    def rpc(self, op: str, lease: str = "active_foreground", timeout: float = 15.0, **fields):
        with self._id_lock:
            req_id = self._next_id
            self._next_id += 1
            waiter = queue.Queue(maxsize=1)
            self._pending[req_id] = waiter
        frame = {"id": req_id, "lease": lease, "op": op, **fields}
        encoded = (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        with self._write_lock:
            self.proc.stdin.write(encoded)
            self.proc.stdin.flush()
        try:
            resp = waiter.get(timeout=timeout)
        except queue.Empty as exc:
            with self._id_lock:
                self._pending.pop(req_id, None)
            raise TimeoutError(f"Sidecar RPC {op} 超时 ({timeout}s)") from exc
        if resp is None:
            raise EOFError(f"Sidecar 在 RPC {op} 期间关闭连接")
        return resp

    def recv_event(self, sub_id: str, timeout: float = 5.0, predicate=None):
        with self._id_lock:
            q = self._events.setdefault(sub_id, queue.Queue())
        deadline = time.monotonic() + timeout
        while True:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise TimeoutError(f"等待订阅 {sub_id} 事件超时 ({timeout}s)")
            ts, frame = q.get(timeout=remain)
            if predicate is None or predicate(frame):
                return ts, frame

    def drain_events(self, sub_id: str):
        with self._id_lock:
            q = self._events.setdefault(sub_id, queue.Queue())
        items = []
        while True:
            try:
                items.append(q.get_nowait())
            except queue.Empty:
                return items

    def shutdown(self, timeout: float = 5.0) -> int:
        try:
            self.rpc("shutdown", timeout=min(timeout, 3.0))
        except Exception:
            pass
        try:
            if self.proc.stdin and not self.proc.stdin.closed:
                self.proc.stdin.close()
        except OSError:
            pass
        try:
            return self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.kill()
            raise

    def kill(self):
        for pid in (self.proc.pid, getattr(self, "zygote_pid", 0)):
            if pid and pid > 1:
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        try:
            self.proc.wait(timeout=2.0)
        except Exception:
            pass


class WslSidecarTests(unittest.TestCase):
    def _tempdir(self):
        td = tempfile.TemporaryDirectory(prefix="elves-opt046-sidecar-")
        self.addCleanup(td.cleanup)
        return Path(td.name)

    def _start_sidecar(self, env_overrides=None):
        harness = SidecarHarness(env_overrides=env_overrides)
        self.addCleanup(harness.shutdown)
        return harness

    def test_01_fd34_isolation_and_stdout_pollution_defense(self):
        sidecar = self._start_sidecar()
        self.assertEqual(sidecar.ready_frame["version"], 1)
        self.assertGreater(sidecar.pid, 1)
        self.assertGreater(sidecar.zygote_pid, 1)
        self.assertNotEqual(sidecar.pid, sidecar.zygote_pid)

        # 验证主进程 fd 0 与 fd 1 已重绑至 /dev/null
        self.assertEqual(os.readlink(f"/proc/{sidecar.pid}/fd/0"), "/dev/null")
        self.assertEqual(os.readlink(f"/proc/{sidecar.pid}/fd/1"), "/dev/null")

        # 验证 Zygote 已关闭 fd 3/4（不继承父协议管道）
        main_fd3 = os.readlink(f"/proc/{sidecar.pid}/fd/3")
        main_fd4 = os.readlink(f"/proc/{sidecar.pid}/fd/4")
        for fd_num in (3, 4):
            z_fd = Path(f"/proc/{sidecar.zygote_pid}/fd/{fd_num}")
            if z_fd.exists():
                target = os.readlink(z_fd)
                self.assertNotIn(target, (main_fd3, main_fd4), f"Zygote 不得继承父协议管道 fd {fd_num}")

        # 往 stdout / stderr 乱打垃圾与伪造帧，验证 fd 3/4 协议零污染，且孙进程拿不到协议管道 fd 3/4
        noisy_script = (
            "import json, os, sys\n"
            "print('GARBAGE_NOISE_NOT_JSON {{{')\n"
            "os.write(1, b'RAW_FD1_NOISE\\x00\\xff\\n')\n"
            "print('STDERR_NOISE', file=sys.stderr)\n"
            "fd3_accessible = False\n"
            "for fd in (3, 4):\n"
            "    try:\n"
            "        target = os.readlink(f'/proc/self/fd/{fd}')\n"
            "        if target in (sys.argv[1], sys.argv[2]):\n"
            "            fd3_accessible = True\n"
            "    except OSError:\n"
            "        pass\n"
            "data = sys.stdin.buffer.read().decode('utf-8')\n"
            "print(json.dumps({'echo': data, 'fd3_accessible': fd3_accessible, 'has_path': bool(os.environ.get('PATH'))}))\n"
        )
        sha = "sha-noisy-01"
        # 1) 未缓存时 script=None 必须返回 need_code=True
        miss = sidecar.rpc(
            "exec_isolated",
            label="noisy.py",
            sha=sha,
            args=[main_fd3, main_fd4],
            stdin_b64=base64.b64encode(b"hello-fd34").decode("ascii"),
            use_login_env=True,
            timeout_ms=5000,
            max_stdout_bytes=65536,
            max_stderr_bytes=16384,
        )
        self.assertFalse(miss["ok"])
        self.assertTrue(miss["error"]["need_code"])

        # 2) 带源码执行并缓存
        res = sidecar.rpc(
            "exec_isolated",
            label="noisy.py",
            sha=sha,
            script=noisy_script,
            args=[main_fd3, main_fd4],
            stdin_b64=base64.b64encode(b"hello-fd34").decode("ascii"),
            use_login_env=True,
            timeout_ms=5000,
            max_stdout_bytes=65536,
            max_stderr_bytes=16384,
        )
        self.assertTrue(res["ok"], f"noisy exec failed: {res}")
        self.assertEqual(res["result"]["exitCode"], 0)
        raw_out = base64.b64decode(res["result"]["stdoutB64"])
        raw_err = base64.b64decode(res["result"]["stderrB64"])
        self.assertIn(b"GARBAGE_NOISE_NOT_JSON", raw_out)
        self.assertIn(b"RAW_FD1_NOISE", raw_out)
        self.assertIn(b"STDERR_NOISE", raw_err)
        last_line = json.loads(raw_out.splitlines()[-1].decode("utf-8"))
        self.assertEqual(last_line["echo"], "hello-fd34")
        self.assertFalse(last_line["fd3_accessible"], "孙进程绝不能触及父进程协议管道 fd 3/4")
        self.assertTrue(last_line["has_path"])

        # 3) 热缓存命中：不传 script 直接执行
        hot = sidecar.rpc(
            "exec_isolated",
            label="noisy.py",
            sha=sha,
            args=[main_fd3, main_fd4],
            stdin_b64=base64.b64encode(b"hot-call").decode("ascii"),
            use_login_env=False,
            timeout_ms=5000,
            max_stdout_bytes=65536,
            max_stderr_bytes=16384,
        )
        self.assertTrue(hot["ok"])
        hot_out = base64.b64decode(hot["result"]["stdoutB64"])
        self.assertEqual(json.loads(hot_out.splitlines()[-1].decode("utf-8"))["echo"], "hot-call")

        # 4) 输出超限返回 overflow=True
        over = sidecar.rpc(
            "exec_isolated",
            label="overflow.py",
            sha="sha-overflow-01",
            script="import sys; sys.stdout.write('X' * 4096)",
            args=[],
            stdin_b64="",
            use_login_env=False,
            timeout_ms=5000,
            max_stdout_bytes=512,
            max_stderr_bytes=1024,
        )
        self.assertFalse(over["ok"])
        self.assertTrue(over["error"]["overflow"])

        # 5) 协议通道全程零坏行
        ping = sidecar.rpc("ping")
        self.assertTrue(ping["ok"])
        self.assertEqual(sidecar._bad_lines, [], f"fd 4 协议通道遭污染: {sidecar._bad_lines}")

    def test_02_zygote_100_concurrent_forks_zero_deadlock_and_fault_isolation(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "p1"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(json.dumps(make_user_row("u0", "init", session_id=sid)) + "\n", encoding="utf-8")

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        watch = sidecar.rpc(
            "watch_session",
            session_id="s-concurrent",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(watch["ok"])
        sub_id = watch["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="s-concurrent",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        sidecar.recv_event(sub_id, timeout=5.0)

        # 后台持续写入 JSONL 让 Sidecar 舱壁 1/2 多线程活跃持锁
        stop_writer = threading.Event()

        def chatter():
            n = 1
            while not stop_writer.is_set():
                with log_path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(make_user_row(f"u-bg-{n}", f"bg-{n}", session_id=sid)) + "\n")
                n += 1
                time.sleep(0.03)

        chatter_thread = threading.Thread(target=chatter, daemon=True)
        chatter_thread.start()
        try:
            script = "import json, os, sys; print(json.dumps({'i': sys.argv[1], 'pid': os.getpid()}))"
            # 预先注册脚本，再 100 次并发 fork
            first = sidecar.rpc(
                "exec_isolated",
                label="fork100.py",
                sha="sha-fork100",
                script=script,
                args=["0"],
                stdin_b64="",
                use_login_env=False,
                timeout_ms=10000,
                max_stdout_bytes=4096,
                max_stderr_bytes=4096,
            )
            self.assertTrue(first["ok"])

            def run_one(idx: int):
                r = sidecar.rpc(
                    "exec_isolated",
                    label="fork100.py",
                    sha="sha-fork100",
                    args=[str(idx)],
                    stdin_b64="",
                    use_login_env=False,
                    timeout_ms=10000,
                    max_stdout_bytes=4096,
                    max_stderr_bytes=4096,
                )
                self.assertTrue(r["ok"], f"idx={idx} failed: {r}")
                out = json.loads(base64.b64decode(r["result"]["stdoutB64"]).decode("utf-8"))
                return idx, out

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(run_one, range(1, 101)))
            self.assertEqual(len(results), 100)
            self.assertEqual({idx for idx, _ in results}, set(range(1, 101)))
        finally:
            stop_writer.set()
            chatter_thread.join(timeout=2.0)

        # SIGSEGV 隔离：子进程崩溃不波及 Sidecar 或 Zygote
        segv = sidecar.rpc(
            "exec_isolated",
            label="segv.py",
            sha="sha-segv",
            script="import os, signal; os.kill(os.getpid(), signal.SIGSEGV)",
            args=[],
            stdin_b64="",
            use_login_env=False,
            timeout_ms=5000,
            max_stdout_bytes=4096,
            max_stderr_bytes=4096,
        )
        self.assertFalse(segv["ok"])
        stats = sidecar.rpc("stats")
        self.assertTrue(stats["ok"])
        self.assertEqual(stats["result"]["pid"], sidecar.pid)
        self.assertEqual(stats["result"]["zygotePid"], sidecar.zygote_pid)

        # 超时 killpg 隔离：超时瞬收孙进程及其派生的子进程
        pid_file = root / "descendant.pid"
        hang_script = (
            "import pathlib, subprocess, sys, time\n"
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
            "pathlib.Path(sys.argv[1]).write_text(str(child.pid), encoding='utf-8')\n"
            "time.sleep(60)\n"
        )
        timed = sidecar.rpc(
            "exec_isolated",
            label="hang.py",
            sha="sha-hang",
            script=hang_script,
            args=[str(pid_file)],
            stdin_b64="",
            use_login_env=False,
            timeout_ms=450,
            max_stdout_bytes=4096,
            max_stderr_bytes=4096,
        )
        self.assertFalse(timed["ok"])
        self.assertEqual(timed["error"]["code"], "ETIMEDOUT")
        self.assertTrue(pid_file.exists(), "超时测试脚本必须实际派生了后代进程")
        desc_pid = int(pid_file.read_text(encoding="utf-8").strip())
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and proc_exists(desc_pid):
            time.sleep(0.05)
        self.assertFalse(proc_exists(desc_pid), f"超时后代进程 {desc_pid} 未被 killpg 瞬收")

        # 故障后原有会话推送依然正常
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("u-after-fault", "alive", session_id=sid)) + "\n")
        _, ev = sidecar.recv_event(
            sub_id,
            timeout=3.0,
            predicate=lambda f: "u-after-fault" in json.dumps(f),
        )
        self.assertIn(ev["event_type"], ("shared_delta", "shared_snapshot"))

    def test_03_bulkhead_45mib_large_session_small_session_p95_under_50ms(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "bulkhead"
        proj_dir.mkdir(parents=True)

        large_sid = str(uuid.uuid4())
        large_log = proj_dir / f"{large_sid}.jsonl"
        large_size, _, _ = write_large_jsonl(large_log, large_sid, 45 * 1024 * 1024, cwd=str(root))
        self.assertGreaterEqual(large_size, 45 * 1024 * 1024)

        small_sid = str(uuid.uuid4())
        small_log = proj_dir / f"{small_sid}.jsonl"
        small_log.write_text(
            json.dumps(make_user_row("s-u0", "hello", session_id=small_sid, cwd=str(root))) + "\n",
            encoding="utf-8",
        )

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w_small = sidecar.rpc(
            "watch_session",
            session_id="small-sess",
            native_id=small_sid,
            cli="unused",
            transcript_path=str(small_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_small["ok"])
        small_sub = w_small["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=small_sub,
            session_id="small-sess",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        _, snap = sidecar.recv_event(small_sub, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        self.assertEqual(len(snap["payload"]["messages"]), 1)

        # 并发触发 45 MiB 大会话解析（持续解析直到小会话采样完成）
        large_active = threading.Event()
        stop_large = threading.Event()
        large_done_count = [0]
        large_errors = []

        def hammer_large():
            large_active.set()
            while not stop_large.is_set():
                try:
                    resp = sidecar.rpc(
                        "claude_read_fast",
                        cli="unused",
                        request={"subtype": "read_history", "native_id": large_sid},
                        timeout=30.0,
                    )
                    if not resp["ok"]:
                        large_errors.append(resp)
                        break
                    large_done_count[0] += 1
                except Exception as exc:
                    large_errors.append(str(exc))
                    break

        large_thread = threading.Thread(target=hammer_large, daemon=True)
        large_thread.start()
        large_active.wait(timeout=2.0)
        time.sleep(0.05)

        latencies_ms = []
        prev_uuid = "s-u0"
        try:
            for i in range(1, 21):
                cur_uuid = f"s-u-{i:03d}"
                line = json.dumps(
                    make_user_row(cur_uuid, f"ping-{i}", parent_uuid=prev_uuid, session_id=small_sid, ts=1700000100000 + i * 100, cwd=str(root)),
                    separators=(",", ":"),
                ) + "\n"
                t0 = time.monotonic()
                with small_log.open("a", encoding="utf-8") as fh:
                    fh.write(line)
                    fh.flush()
                t1, ev = sidecar.recv_event(
                    small_sub,
                    timeout=5.0,
                    predicate=lambda f, u=cur_uuid: u in json.dumps(f),
                )
                self.assertEqual(ev["event_type"], "shared_delta", f"小会话追加应走 shared_delta: {ev}")
                latencies_ms.append((t1 - t0) * 1000.0)
                prev_uuid = cur_uuid
                time.sleep(0.055)
        finally:
            stop_large.set()
            large_thread.join(timeout=35.0)

        self.assertEqual(large_errors, [], f"45 MiB 大会话解析失败: {large_errors}")
        self.assertGreaterEqual(large_done_count[0], 1, "45 MiB 大会话必须真实完成至少一次完整解析")
        latencies_ms.sort()
        p95_index = min(len(latencies_ms) - 1, int(len(latencies_ms) * 0.95))
        p95_ms = latencies_ms[p95_index]
        self.assertLess(
            p95_ms,
            50.0,
            f"45 MiB 大会话解析期间小会话推送 P95 必须 < 50ms，实测 {p95_ms:.2f}ms (all={latencies_ms})",
        )

        # D-04 / R-02 回归防线：45 MiB 活跃订阅会话首帧经 Zygote 直发后，后续纯追加 1 行必须直接走
        # pread 增量发 shared_delta，绝不跌落主进程从偏移 0 全量重读，且不驻留主进程 LRU 缓存。
        w_large = sidecar.rpc(
            "watch_session",
            session_id="large-watch-sess",
            native_id=large_sid,
            cli="unused",
            transcript_path=str(large_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_large["ok"])
        large_sub = w_large["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={
                "subtype": "initialize",
                "permission_mode": "plan",
                "native_control": {
                    "settings": {
                        "changes": {
                            "permissionMode": {
                                "id": "pm-keep-1",
                                "requested": "plan",
                                "state": "pending",
                            }
                        }
                    }
                },
                "catalog": {"commands": [], "models": [], "permissionModes": ["default", "plan"]},
            },
        )
        _, large_snap = sidecar.recv_event(
            large_sub,
            timeout=30.0,
            predicate=lambda f: f["event_type"] == "shared_snapshot",
        )
        self.assertGreater(len(large_snap["payload"]["messages"]), 0)
        large_head = large_snap["payload"].get("history_head")

        t_append_0 = time.monotonic()
        with large_log.open("a", encoding="utf-8") as fh:
            fh.write(
                json.dumps(
                    make_user_row("large-append-1", "delta-after-45mib", parent_uuid=large_head, session_id=large_sid, cwd=str(root)),
                    separators=(",", ":"),
                )
                + "\n"
            )
            fh.flush()
        t_append_1, large_delta = sidecar.recv_event(
            large_sub,
            timeout=5.0,
            predicate=lambda f: "large-append-1" in json.dumps(f),
        )
        self.assertEqual(
            large_delta["event_type"],
            "shared_delta",
            f"45 MiB 订阅会话纯追加必须直发 shared_delta 而非跌落主进程全量重读: {large_delta['event_type']}",
        )
        self.assertLess(
            (t_append_1 - t_append_0) * 1000.0,
            1000.0,
            f"45 MiB 订阅会话增量追加必须毫秒级直发（非重扫 45 MiB），实测 {(t_append_1 - t_append_0) * 1000.0:.1f}ms",
        )
        st_after = sidecar.rpc("stats")["result"]
        self.assertLess(
            st_after["cacheEstimatedBytes"],
            16 * 1024 * 1024,
            f"45 MiB 订阅会话严禁驻留主进程 LRU 缓存: {st_after}",
        )
        self.assertLess(
            st_after["vmRssBytes"],
            96 * 1024 * 1024,
            f"45 MiB 订阅追加后 Sidecar VmRSS 必须 < 96 MiB: {st_after}",
        )

        # Neon N-01 / N-02 / F-03 / F-04 & Helium N-02 / F-03 / F-06 回归防线：
        # 1) 45 MiB 会话追加非消息行（progress）绝不发空 delta 抹空 updated_at / preview_basis；
        # 2) 45 MiB 会话执行 sdk_prepare + sdk_abandon（0 新增字节）必须推送 0 消息 shared_delta 立即清空 pending；
        # 3) 45 MiB 会话执行 sdk_edit_lock_acquire/release、sdk_signal、sdk_command/result 绝不跌落主进程重读 45 MiB；
        # 4) 45 MiB 会话多工具轮次（U0 -> A1(tool_use) -> T1(tool_result) -> A2(end_turn)）保留 nativeReplyTo == U0 且 native_control 完整；
        # 5) 45 MiB 会话显式 parentUuid: null 与非 head 分支回溯均降级 Zygote 全量 shared_snapshot。
        with large_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "progress", "uuid": "prog-only-1", "data": {"step": 1}}) + "\n")
            fh.flush()
        prep_uuid = str(uuid.uuid4())
        prep_resp = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={
                "subtype": "sdk_prepare",
                "client_id": "cid-large-1",
                "uuid": prep_uuid,
                "content": [{"type": "text", "text": "large-msg"}],
            },
        )
        self.assertTrue(prep_resp["ok"], f"45 MiB sdk_prepare 失败: {prep_resp}")
        # sdk_abandon 在文件 0 新增字节时必须推 0 消息 shared_delta 清除 pending（Neon F-03）
        abandon_resp = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={"subtype": "sdk_abandon", "uuid": prep_uuid},
        )
        self.assertTrue(abandon_resp["ok"], f"45 MiB sdk_abandon 失败: {abandon_resp}")
        _, abandon_ev = sidecar.recv_event(
            large_sub,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and f.get("payload", {}).get("tail_meta", {}).get("pending") == [],
        )
        self.assertEqual(abandon_ev["payload"]["appended_messages"], [])
        # Neon N-02：前序 progress 非消息行仅推进文件偏移而不发帧，本条 0 消息 shared_delta 的 base_offset
        # 必须与 Rust 上次提交的 large_delta.new_offset 严格连续，杜绝 OffsetMismatch！
        self.assertEqual(
            abandon_ev["payload"]["base_offset"],
            large_delta["payload"]["new_offset"],
            f"Neon N-02：非消息行后的 shared_delta.base_offset 必须连续衔接上一帧 new_offset: {abandon_ev['payload']}",
        )
        self.assertGreater(
            abandon_ev["payload"]["new_offset"],
            abandon_ev["payload"]["base_offset"],
            "Neon N-02：0 消息 shared_delta 的 new_offset 必须涵盖前序 progress 行的字节推进",
        )

        # sdk_edit_lock_acquire + release、sdk_signal 在 45 MiB 会话上零主进程读盘（Helium F-06 / Neon F-03）
        cur_large_head = large_delta["payload"]["tail_meta"]["history_head"]
        lock_acq = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={"subtype": "sdk_edit_lock_acquire", "history_head": cur_large_head},
        )
        self.assertTrue(lock_acq["ok"], f"45 MiB sdk_edit_lock_acquire 失败: {lock_acq}")
        lock_rel = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={"subtype": "sdk_edit_lock_release", "rewound": False},
        )
        self.assertTrue(lock_rel["ok"], f"45 MiB sdk_edit_lock_release 失败: {lock_rel}")
        sig_resp = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={"subtype": "sdk_signal", "compacting": True},
        )
        self.assertTrue(sig_resp["ok"], f"45 MiB sdk_signal 失败: {sig_resp}")
        _, sig_ev = sidecar.recv_event(
            large_sub,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and (f.get("payload", {}).get("tail_meta", {}).get("native_control") or {})
            .get("compaction", {})
            .get("state")
            == "running",
        )
        self.assertEqual(sig_ev["payload"]["tail_meta"]["native_status"]["state"], "compacting")
        self.assertEqual(sig_ev["payload"]["base_offset"], abandon_ev["payload"]["new_offset"])
        sig_stop = sidecar.rpc(
            "session_control",
            sub_id=large_sub,
            session_id="large-watch-sess",
            action={"subtype": "sdk_signal", "compacting": False},
        )
        self.assertTrue(sig_stop["ok"])
        _, sig_stop_ev = sidecar.recv_event(
            large_sub,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_delta",
        )
        self.assertEqual(sig_stop_ev["payload"]["base_offset"], sig_ev["payload"]["new_offset"])

        st_ctrl = sidecar.rpc("stats")["result"]
        self.assertLess(
            st_ctrl["cacheEstimatedBytes"],
            16 * 1024 * 1024,
            f"45 MiB 控制操作后绝不能驻留 LRU 缓存: {st_ctrl}",
        )
        self.assertLess(
            st_ctrl["vmRssBytes"],
            96 * 1024 * 1024,
            f"45 MiB 控制操作后 VmRSS 必须 < 96 MiB: {st_ctrl}",
        )

        # 多工具轮次增量追加（Neon F-04）：U0 -> A1(tool_use) -> T1(tool_result) -> A2(end_turn)，
        # 拆成两批追加断言 A2.nativeReplyTo 严格指向 U0 而非 T1！
        mt_u0 = make_user_row("large-mt-u0", "run tool", parent_uuid=cur_large_head, session_id=large_sid, cwd=str(root))
        mt_a1 = {
            "type": "assistant",
            "uuid": "large-mt-a1",
            "parentUuid": "large-mt-u0",
            "sessionId": large_sid,
            "timestamp": "2026-12-28T00:00:10Z",
            "message": {
                "role": "assistant",
                "id": "msg-mt-a1",
                "model": "claude-sonnet",
                "stop_reason": "tool_use",
                "content": [{"type": "tool_use", "id": "tu-1", "name": "Read", "input": {"path": "a"}}],
            },
        }
        mt_t1 = {
            "type": "user",
            "uuid": "large-mt-t1",
            "parentUuid": "large-mt-a1",
            "sessionId": large_sid,
            "cwd": str(root),
            "timestamp": "2026-12-28T00:00:11Z",
            "message": {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "tu-1", "content": "ok"}],
            },
        }
        with large_log.open("a", encoding="utf-8") as fh:
            for r in (mt_u0, mt_a1, mt_t1):
                fh.write(json.dumps(r, separators=(",", ":")) + "\n")
            fh.flush()
        _, mt_t1_ev = sidecar.recv_event(
            large_sub,
            timeout=15.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and any(m.get("uuid") == "large-mt-t1" for m in f.get("payload", {}).get("appended_messages", [])),
        )
        self.assertEqual(mt_t1_ev["payload"]["base_offset"], sig_stop_ev["payload"]["new_offset"])
        mt_a2 = make_assistant_row("large-mt-a2", "done tool", parent_uuid="large-mt-t1", session_id=large_sid)
        with large_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(mt_a2, separators=(",", ":")) + "\n")
            fh.flush()
        _, mt_delta = sidecar.recv_event(
            large_sub,
            timeout=15.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and any(m.get("uuid") == "large-mt-a2" for m in f.get("payload", {}).get("appended_messages", [])),
        )
        self.assertEqual(mt_delta["payload"]["base_offset"], mt_t1_ev["payload"]["new_offset"])
        a2_msg = next(m for m in mt_delta["payload"]["appended_messages"] if m.get("uuid") == "large-mt-a2")
        self.assertEqual(
            a2_msg.get("nativeReplyTo"),
            "large-mt-u0",
            f"Neon F-04：45 MiB 多工具轮次 nativeReplyTo 必须指向 U0 而非 tool_result T1，实得: {a2_msg.get('nativeReplyTo')}",
        )
        nc = mt_delta["payload"]["tail_meta"].get("native_control")
        self.assertIsInstance(nc, dict, "Helium F-03：shared_delta 必须保留完整的 native_control")
        pm_change = ((nc.get("settings") or {}).get("changes") or {}).get("permissionMode")
        self.assertEqual(
            (pm_change or {}).get("id"),
            "pm-keep-1",
            f"Helium NEW-F3：> 16 MiB 增量路径必须保留 pending permissionMode 变更，实得: {nc}",
        )

        # 显式 parentUuid: null 断链新根（Helium F-03）必须走 Zygote 全量 shared_snapshot
        null_parent_row = make_user_row("large-null-parent", "detached-root", parent_uuid=None, session_id=large_sid, cwd=str(root))
        null_parent_row["parentUuid"] = None
        with large_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(null_parent_row, separators=(",", ":")) + "\n")
            fh.flush()
        _, null_ev = sidecar.recv_event(
            large_sub,
            timeout=30.0,
            predicate=lambda f: "large-null-parent" in json.dumps(f),
        )
        self.assertEqual(
            null_ev["event_type"],
            "shared_snapshot",
            f"Helium F-03：显式 parentUuid: null 断链必须降级 Zygote shared_snapshot: {null_ev['event_type']}",
        )

        # 写入指向更早祖先的分支回溯（无 last-prompt，模拟终端 /rewind），必须触发 Zygote 全量 shared_snapshot
        earlier_uuid = large_snap["payload"]["messages"][0]["uuid"]
        with large_log.open("a", encoding="utf-8") as fh:
            fh.write(
                json.dumps(
                    make_user_row("large-branch-rewind", "rewound-via-terminal", parent_uuid=earlier_uuid, session_id=large_sid, cwd=str(root)),
                    separators=(",", ":"),
                )
                + "\n"
            )
            fh.flush()
        _, branch_ev = sidecar.recv_event(
            large_sub,
            timeout=30.0,
            predicate=lambda f: "large-branch-rewind" in json.dumps(f),
        )
        self.assertEqual(
            branch_ev["event_type"],
            "shared_snapshot",
            f"45 MiB 会话非 head 分支回溯必须走 Zygote shared_snapshot 而非错拼 delta: {branch_ev['event_type']}",
        )

    def test_04_bounded_working_set_30x10mib_lru_flock_survival_and_single_inotify_fd(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "lru30"
        proj_dir.mkdir(parents=True)

        session_ids = []
        session_paths = []
        heads = []
        for idx in range(30):
            sid = str(uuid.uuid4())
            path = proj_dir / f"{sid}.jsonl"
            _, head_uuid, _ = write_large_jsonl(path, sid, 10 * 1024 * 1024, cwd=str(root))
            session_ids.append(sid)
            session_paths.append(path)
            heads.append(head_uuid)

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})

        # 先对会话 #0 建立订阅并持有跨进程编辑 flock（必须进入不可驱逐 SessionControlBlock）
        w0 = sidecar.rpc(
            "watch_session",
            session_id="sess-lock-0",
            native_id=session_ids[0],
            cli="unused",
            transcript_path=str(session_paths[0]),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w0["ok"])
        sub0 = w0["result"]["subId"]
        init0 = sidecar.rpc(
            "session_control",
            sub_id=sub0,
            session_id="sess-lock-0",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        self.assertTrue(init0["ok"])
        sidecar.recv_event(sub0, timeout=15.0, predicate=lambda f: f["event_type"] == "shared_snapshot")

        acq = sidecar.rpc(
            "session_control",
            lease="in_flight_rpc",
            sub_id=sub0,
            session_id="sess-lock-0",
            action={"subtype": "sdk_edit_lock_acquire", "history_head": heads[0]},
        )
        self.assertTrue(acq["ok"], f"sdk_edit_lock_acquire 失败: {acq}")
        lock_file = Path(f"/tmp/elves-claude-{os.getuid()}/edit-{session_ids[0]}.lock")
        self.assertTrue(lock_file.exists())

        def is_lock_held_externally() -> bool:
            fd = os.open(lock_file, os.O_RDWR)
            try:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return True
                fcntl.flock(fd, fcntl.LOCK_UN)
                return False
            finally:
                os.close(fd)

        self.assertTrue(is_lock_held_externally(), "刚获取的编辑 flock 必须被 Sidecar 持有")

        # 连续扫描全部 30 个 10 MiB 会话（合计 300 MiB）
        for sid in session_ids:
            r = sidecar.rpc(
                "claude_read_fast",
                cli="unused",
                request={"subtype": "read_history", "native_id": sid},
                timeout=20.0,
            )
            self.assertTrue(r["ok"], f"read_history {sid} 失败: {r}")

        stats = sidecar.rpc("stats")["result"]
        proc_rss = read_proc_vm_rss_bytes(sidecar.pid)
        proc_inotify = count_proc_inotify_fds(sidecar.pid)
        self.assertLessEqual(stats["cacheEntries"], 8, f"LRU 条目超上限: {stats}")
        self.assertLessEqual(stats["cacheEstimatedBytes"], 32 * 1024 * 1024, f"LRU 字节超 32 MiB: {stats}")
        self.assertLess(proc_rss, 96 * 1024 * 1024, f"Sidecar VmRSS 超过 96 MiB: {proc_rss / (1024 * 1024):.2f} MiB")
        self.assertEqual(stats["inotifyFdCount"], 1, f"Stats inotifyFdCount 必须为 1: {stats}")
        self.assertEqual(proc_inotify, 1, f"/proc/<pid>/fd inotify fd 数必须恒为 1，实测 {proc_inotify}")
        self.assertGreaterEqual(stats["controlBlockCount"], 1)

        # 扫完 30×10 MiB 后，会话 #0 持有的 flock 绝不能被 LRU 驱逐释放
        self.assertTrue(is_lock_held_externally(), "30×10 MiB 驱逐后 SessionControlBlock 持有的 flock 被误驱逐")

        rel = sidecar.rpc(
            "session_control",
            lease="in_flight_rpc",
            sub_id=sub0,
            session_id="sess-lock-0",
            action={"subtype": "sdk_edit_lock_release", "rewound": False},
        )
        self.assertTrue(rel["ok"])
        self.assertFalse(is_lock_held_externally(), "释放编辑锁后外部 flock 必须立即可获取")

        # 单会话 > 16 MiB 流式直发不驻留缓存
        huge_sid = str(uuid.uuid4())
        huge_path = proj_dir / f"{huge_sid}.jsonl"
        write_large_jsonl(huge_path, huge_sid, 18 * 1024 * 1024, cwd=str(root))
        before_stats = sidecar.rpc("stats")["result"]
        r_huge = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={"subtype": "read_history", "native_id": huge_sid},
            timeout=25.0,
        )
        self.assertTrue(r_huge["ok"])
        after_stats = sidecar.rpc("stats")["result"]
        self.assertLessEqual(after_stats["cacheEntries"], 8)
        self.assertLessEqual(after_stats["cacheEstimatedBytes"], 32 * 1024 * 1024)
        self.assertEqual(
            after_stats["cacheEstimatedBytes"],
            before_stats["cacheEstimatedBytes"],
            "单会话 > 16 MiB 必须流式直发不驻留 ParsedTranscriptCache",
        )

    def test_05_incremental_shared_delta_and_snapshot_fallback_truncate_replace_rewind(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "delta"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        initial_rows = [
            make_user_row("d-u1", "first", session_id=sid, ts=1000, cwd=str(root)),
            make_assistant_row("d-a1", "reply-1", "d-u1", session_id=sid, ts=1100),
        ]
        log_path.write_text("".join(json.dumps(r) + "\n" for r in initial_rows), encoding="utf-8")
        orig_ino = log_path.stat().st_ino
        orig_size = log_path.stat().st_size

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w = sidecar.rpc(
            "watch_session",
            session_id="delta-sess",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w["ok"])
        sub_id = w["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="delta-sess",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        _, snap = sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        self.assertEqual(snap["inode"], orig_ino)
        self.assertEqual(snap["offset"], orig_size)
        self.assertEqual([m["uuid"] for m in snap["payload"]["messages"]], ["d-u1", "d-a1"])

        # 1) 纯追加 -> 必须发 shared_delta，仅含新增 2 条消息
        appended = [
            make_user_row("d-u2", "second", "d-a1", session_id=sid, ts=2000, cwd=str(root)),
            make_assistant_row("d-a2", "reply-2", "d-u2", session_id=sid, ts=2100),
        ]
        with log_path.open("a", encoding="utf-8") as fh:
            for r in appended:
                fh.write(json.dumps(r) + "\n")
            fh.flush()
        _, delta = sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_delta")
        payload = delta["payload"]
        self.assertEqual(payload["base_offset"], orig_size)
        self.assertEqual(payload["new_offset"], log_path.stat().st_size)
        self.assertEqual(payload["inode"], orig_ino)
        self.assertEqual([m["uuid"] for m in payload["appended_messages"]], ["d-u2", "d-a2"])

        # 2) 追加 last-prompt 回退标记 -> 必须回退发 shared_snapshot 裁剪到 d-u2 之前
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "last-prompt", "explicit": True, "rewound": True, "cutUuid": "d-u2"}) + "\n")
            fh.flush()
        _, rewound = sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        self.assertEqual([m["uuid"] for m in rewound["payload"]["messages"]], ["d-u1", "d-a1"])

        # 3) 截断重写 -> 必须发 shared_snapshot
        short_row = make_user_row("d-trunc", "after-truncate", session_id=sid, ts=3000, cwd=str(root))
        log_path.write_text(json.dumps(short_row) + "\n", encoding="utf-8")
        _, trunc_snap = sidecar.recv_event(
            sub_id,
            timeout=5.0,
            predicate=lambda f: f["event_type"] == "shared_snapshot"
            and [m["uuid"] for m in f["payload"].get("messages", [])] == ["d-trunc"],
        )
        self.assertEqual(trunc_snap["offset"], log_path.stat().st_size)

        # 4) 原子替换（改 inode 且同长度）-> 必须发 shared_snapshot
        replacement = proj_dir / f"{sid}.replacement"
        same_len_row = make_user_row("d-repla", "after-replaces", session_id=sid, ts=3000, cwd=str(root))
        replacement.write_text(json.dumps(same_len_row) + "\n", encoding="utf-8")
        replacement.replace(log_path)
        new_ino = log_path.stat().st_ino
        _, repl_snap = sidecar.recv_event(
            sub_id,
            timeout=5.0,
            predicate=lambda f: f["event_type"] == "shared_snapshot"
            and [m["uuid"] for m in f["payload"].get("messages", [])] == ["d-repla"],
        )
        self.assertEqual(repl_snap["inode"], new_ino)

    def test_06_v9fs_stat_fallback_and_inotify_overflow_reconcile(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "v9fs"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(json.dumps(make_user_row("v-u1", "v9fs-init", session_id=sid, cwd=str(root))) + "\n", encoding="utf-8")

        # 通过 ELVES_SIDECAR_FORCE_STAT_PREFIX 强制把该目录归为 v9fs 降级路径（同时单测也核对真实 /proc/mounts 识别）
        sidecar = self._start_sidecar(
            {
                "CLAUDE_CONFIG_DIR": str(root),
                "ELVES_SIDECAR_FORCE_STAT_PREFIX": str(proj_dir),
            }
        )
        w = sidecar.rpc(
            "watch_session",
            session_id="v9fs-sess",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w["ok"])
        sub_id = w["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="v9fs-sess",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        stats = sidecar.rpc("stats")["result"]
        self.assertGreaterEqual(stats["v9fsFallbackWatches"], 1, f"v9fs 路径必须降级为自适应 stat: {stats}")
        self.assertEqual(stats["inotifyFdCount"], 1)

        # 活跃期 250ms 轮询应迅速捕获追加并推 shared_delta
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("v-u2", "v9fs-append", "v-u1", session_id=sid, cwd=str(root))) + "\n")
            fh.flush()
        _, ev = sidecar.recv_event(sub_id, timeout=2.0, predicate=lambda f: "v-u2" in json.dumps(f))
        self.assertEqual(ev["event_type"], "shared_delta")

        # 直接在模块内单测 InotifyHub 的 /proc/mounts 检测、自适应退避(250ms -> 2s)与 IN_Q_OVERFLOW 全量 stat 对账
        ns = {"__name__": "sidecar_unit_test"}
        exec(compile(SIDECAR_PY_PATH.read_text(encoding="utf-8"), str(SIDECAR_PY_PATH), "exec"), ns)
        parse_mounts = ns["_is_polling_fs_path"]
        sample_mounts = [
            ("/", "ext4"),
            ("/mnt/c", "9p"),
            ("/mnt/d", "drvfs"),
        ]
        self.assertFalse(parse_mounts("/home/tester/.claude/projects", mounts=sample_mounts))
        self.assertTrue(parse_mounts("/mnt/c/work/repo", mounts=sample_mounts))
        self.assertTrue(parse_mounts("/mnt/d/work/repo", mounts=sample_mounts))

        backoff_fn = ns["_adaptive_stat_interval"]
        self.assertAlmostEqual(backoff_fn(0.5), 0.25)
        self.assertAlmostEqual(backoff_fn(6.0), 2.0)

        # IN_Q_OVERFLOW 原始事件包注入验证全量对账
        dispatched = []
        hub = ns["InotifyHub"](on_dispatch=lambda sid_key: dispatched.append(sid_key))
        try:
            hub.register("sub-overflow-1", str(log_path))
            # 模拟 IN_Q_OVERFLOW (mask=0x4000, wd=-1, cookie=0, len=0)
            hub.handle_raw_event(wd=-1, mask=0x00004000, name=b"")
            self.assertEqual(hub.overflow_reconciles, 1)
            self.assertIn("sub-overflow-1", hub.pending_dirty)
        finally:
            hub.close()

    def test_07_draining_cross_step_txn_sdk_prepare_to_sdk_delivered_no_tear(self):
        root = self._tempdir()
        proj_dir = root / "projects" / "txn"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(json.dumps(make_user_row("t-u0", "txn-init", session_id=sid, cwd=str(root))) + "\n", encoding="utf-8")

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})

        # 验证 ClaudeDiscover 经 Zygote 正常发现会话
        disc = sidecar.rpc("claude_discover", lease="passive_piggyback", cli="unused", request={"subtype": "discover"})
        self.assertTrue(disc["ok"], f"claude_discover 失败: {disc}")
        found_ids = [s["nativeId"] for s in disc["result"].get("sessions", [])]
        self.assertIn(sid, found_ids)

        w = sidecar.rpc(
            "watch_session",
            session_id="txn-sess",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w["ok"])
        sub_id = w["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="txn-sess",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")

        msg_uuid = str(uuid.uuid4())
        prep = sidecar.rpc(
            "session_control",
            lease="in_flight_rpc",
            sub_id=sub_id,
            session_id="txn-sess",
            action={
                "subtype": "sdk_prepare",
                "client_id": "client-msg-1",
                "uuid": msg_uuid,
                "content": [{"type": "text", "text": "hello cross-step"}],
            },
        )
        self.assertTrue(prep["ok"], f"sdk_prepare 失败: {prep}")
        self.assertEqual(prep["result"]["text"], "hello cross-step")
        _, intent_ev = sidecar.recv_event(
            sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_delivery_intent"
        )
        self.assertEqual(intent_ev["payload"]["intent"]["clientUserMessageId"], "client-msg-1")

        stats_mid = sidecar.rpc("stats")["result"]
        self.assertEqual(stats_mid["activeCrossStepTxns"], 1)

        deliv = sidecar.rpc(
            "session_control",
            lease="in_flight_rpc",
            sub_id=sub_id,
            session_id="txn-sess",
            action={"subtype": "sdk_delivered", "uuid": msg_uuid},
        )
        self.assertTrue(deliv["ok"], f"sdk_delivered 失败: {deliv}")
        stats_end = sidecar.rpc("stats")["result"]
        self.assertEqual(stats_end["activeCrossStepTxns"], 0)

    def test_08_atomic_read_write_text_file_preserves_mode_uid_and_rejects_symlink_403(self):
        root = self._tempdir()
        sidecar = self._start_sidecar()
        target = root / "nested" / "CLAUDE.md"

        # 1) 不存在文件读取
        r0 = sidecar.rpc("read_text_file", path=str(target), max_bytes=131072, reject_symlink=True)
        self.assertTrue(r0["ok"], f"read nonexistent failed: {r0}")
        self.assertFalse(r0["result"]["exists"])
        rev0 = r0["result"]["revision"]
        self.assertTrue(rev0)

        # 2) 创建文件并设定 0o640 权限
        w1 = sidecar.rpc(
            "atomic_write_text_file",
            path=str(target),
            content="# v1\n",
            expected_revision=rev0,
            create_parents=True,
            default_mode=0o640,
            reject_symlink=True,
        )
        self.assertTrue(w1["ok"], f"write v1 failed: {w1}")
        self.assertEqual(w1["result"]["mode"], 0o640)
        self.assertEqual(w1["result"]["uid"], os.getuid())
        self.assertEqual(w1["result"]["gid"], os.getgid())
        st1 = os.lstat(target)
        self.assertEqual(stat.S_IMODE(st1.st_mode), 0o640)
        rev1 = w1["result"]["revision"]

        # 3) 错误 expected_revision 返回 409 ECONFLICT
        bad_rev = sidecar.rpc(
            "atomic_write_text_file",
            path=str(target),
            content="# stale\n",
            expected_revision="wrong-rev",
            create_parents=True,
            default_mode=0o644,
            reject_symlink=True,
        )
        self.assertFalse(bad_rev["ok"])
        self.assertEqual(bad_rev["error"]["http_status"], 409)
        self.assertEqual(bad_rev["error"]["code"], "ECONFLICT")

        # 4) 更新普通文件严格继承原 0o640 权限（即使 default_mode=0o644）与 uid:gid
        w2 = sidecar.rpc(
            "atomic_write_text_file",
            path=str(target),
            content="# v2 updated\n",
            expected_revision=rev1,
            create_parents=False,
            default_mode=0o644,
            reject_symlink=True,
        )
        self.assertTrue(w2["ok"], f"write v2 failed: {w2}")
        self.assertEqual(w2["result"]["mode"], 0o640)
        st2 = os.lstat(target)
        self.assertEqual(stat.S_IMODE(st2.st_mode), 0o640)
        self.assertEqual((st2.st_uid, st2.st_gid), (st1.st_uid, st1.st_gid))
        self.assertEqual(target.read_text(encoding="utf-8"), "# v2 updated\n")

        # 5) 只读文件 0o444 拒绝写入返回 403 EREADONLY
        os.chmod(target, 0o444)
        self.addCleanup(lambda: os.chmod(target, 0o640) if target.exists() else None)
        ro_read = sidecar.rpc("read_text_file", path=str(target), max_bytes=131072, reject_symlink=True)
        self.assertTrue(ro_read["ok"])
        self.assertTrue(ro_read["result"]["readonly"])
        ro_write = sidecar.rpc(
            "atomic_write_text_file",
            path=str(target),
            content="# ro\n",
            expected_revision=ro_read["result"]["revision"],
            create_parents=False,
            default_mode=0o644,
            reject_symlink=True,
        )
        self.assertFalse(ro_write["ok"])
        self.assertEqual(ro_write["error"]["http_status"], 403)
        self.assertEqual(ro_write["error"]["code"], "EREADONLY")

        # 6) 软链接目标返回 403 ESYMLINK
        real_file = root / "real.md"
        real_file.write_text("real", encoding="utf-8")
        sym_file = root / "GEMINI.md"
        sym_file.symlink_to(real_file)
        for op_name, kwargs in (
            ("read_text_file", {"path": str(sym_file), "max_bytes": 131072, "reject_symlink": True}),
            (
                "atomic_write_text_file",
                {
                    "path": str(sym_file),
                    "content": "hack",
                    "create_parents": False,
                    "default_mode": 0o644,
                    "reject_symlink": True,
                },
            ),
        ):
            resp = sidecar.rpc(op_name, **kwargs)
            self.assertFalse(resp["ok"], f"{op_name} 必须拒绝软链接目标")
            self.assertEqual(resp["error"]["http_status"], 403)
            self.assertEqual(resp["error"]["code"], "ESYMLINK")

        # 7) 父目录末级为软链接返回 403 ESYMLINK
        real_dir = root / "real_dir"
        real_dir.mkdir()
        sym_dir = root / "sym_dir"
        sym_dir.symlink_to(real_dir)
        under_sym_parent = sym_dir / "CLAUDE.md"
        r_sym_parent = sidecar.rpc("read_text_file", path=str(under_sym_parent), max_bytes=131072, reject_symlink=True)
        self.assertFalse(r_sym_parent["ok"])
        self.assertEqual(r_sym_parent["error"]["http_status"], 403)
        self.assertEqual(r_sym_parent["error"]["code"], "ESYMLINK")
        w_sym_parent = sidecar.rpc(
            "atomic_write_text_file",
            path=str(under_sym_parent),
            content="hack",
            create_parents=False,
            default_mode=0o644,
            reject_symlink=True,
        )
        self.assertFalse(w_sym_parent["ok"])
        self.assertEqual(w_sym_parent["error"]["http_status"], 403)
        self.assertEqual(w_sym_parent["error"]["code"], "ESYMLINK")

        # 8) 目录目标返回 403 ENOTFILE
        r_dir = sidecar.rpc("read_text_file", path=str(real_dir), max_bytes=131072, reject_symlink=True)
        self.assertFalse(r_dir["ok"])
        self.assertEqual(r_dir["error"]["http_status"], 403)
        self.assertEqual(r_dir["error"]["code"], "ENOTFILE")

        # 9) 超大文件返回 413 ETOOLARGE，非法 UTF-8 返回 422 EENCODING
        big_file = root / "big.md"
        big_file.write_bytes(b"x" * 2048)
        r_big = sidecar.rpc("read_text_file", path=str(big_file), max_bytes=512, reject_symlink=True)
        self.assertFalse(r_big["ok"])
        self.assertEqual(r_big["error"]["http_status"], 413)
        self.assertEqual(r_big["error"]["code"], "ETOOLARGE")

        bad_utf8 = root / "bad.md"
        bad_utf8.write_bytes(b"\xff\xfe\xfd")
        r_bad = sidecar.rpc("read_text_file", path=str(bad_utf8), max_bytes=4096, reject_symlink=True)
        self.assertFalse(r_bad["ok"])
        self.assertEqual(r_bad["error"]["http_status"], 422)
        self.assertEqual(r_bad["error"]["code"], "EENCODING")

    def test_09_shutdown_eof_and_pollhup_2s_self_destruct(self):
        # 1) 正常 Shutdown 帧：快速退出码 0 且 Zygote 消失
        s1 = SidecarHarness()
        p1, z1 = s1.pid, s1.zygote_pid
        rc1 = s1.shutdown(timeout=5.0)
        self.assertEqual(rc1, 0)
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and (proc_exists(p1) or proc_exists(z1)):
            time.sleep(0.05)
        self.assertFalse(proc_exists(p1))
        self.assertFalse(proc_exists(z1))

        # 2) Stage 1 EOF（直接关闭 stdin 不发 Shutdown）：快速退出码 0 且 Zygote 消失
        s2 = SidecarHarness()
        p2, z2 = s2.pid, s2.zygote_pid
        s2.proc.stdin.close()
        rc2 = s2.proc.wait(timeout=3.0)
        self.assertEqual(rc2, 0)
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and (proc_exists(p2) or proc_exists(z2)):
            time.sleep(0.05)
        self.assertFalse(proc_exists(p2))
        self.assertFalse(proc_exists(z2))

        # 3) 主循环卡死时 fd 3 POLLHUP 持续满 2.0s 看门狗自毁主进程与 Zygote
        s3 = SidecarHarness(env_overrides={"ELVES_SIDECAR_TEST_STALL_ON_EOF": "1"})
        p3, z3 = s3.pid, s3.zygote_pid
        t_close = time.monotonic()
        s3.proc.stdin.close()
        try:
            s3.proc.wait(timeout=6.0)
        except subprocess.TimeoutExpired:
            s3.kill()
            self.fail("fd 3 POLLHUP 2.0s 看门狗未能自毁卡死的 Sidecar")
        elapsed = time.monotonic() - t_close
        self.assertGreaterEqual(elapsed, 1.8, f"看门狗不得早于 2.0s 窗口误杀 (elapsed={elapsed:.2f}s)")
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and (proc_exists(p3) or proc_exists(z3)):
            time.sleep(0.05)
        self.assertFalse(proc_exists(p3), f"Sidecar 主进程 {p3} 未被看门狗自毁")
        self.assertFalse(proc_exists(z3), f"Zygote 子进程 {z3} 未被看门狗联动自毁")

    def test_10_fifo_frame_order_and_nonempty_shutdown_no_typeerror(self):
        """D-02 & D-07/R-01：FrameWriter 必须严格 FIFO（shared_delta 不反超 shared_snapshot）且非空队列 close 不抛 TypeError。"""
        import importlib.util

        spec = importlib.util.spec_from_file_location("sidecar_fw_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        r_fd, w_fd = os.pipe()
        try:
            writer = mod.FrameWriter(w_fd)
            for idx in range(20):
                writer.send({"frame": "event", "event_type": "shared_snapshot", "seq": idx * 3}, high_priority=False)
                writer.send({"frame": "event", "event_type": "shared_delta", "seq": idx * 3 + 1}, high_priority=True)
                writer.send({"frame": "response", "id": idx, "seq": idx * 3 + 2}, high_priority=True)
            # 非空队列立即 close()：旧 PriorityQueue.put(None) 会抛 TypeError
            writer.close()
        finally:
            os.close(w_fd)

        chunks = []
        try:
            while True:
                data = os.read(r_fd, 65536)
                if not data:
                    break
                chunks.append(data)
        finally:
            os.close(r_fd)

        lines = [json.loads(line) for line in b"".join(chunks).decode("utf-8").splitlines() if line.strip()]
        seqs = [item["seq"] for item in lines]
        self.assertEqual(seqs, list(range(60)), f"FrameWriter 必须严格 FIFO 输出全部 60 帧，实得前 12 项: {seqs[:12]}")

    def test_11_unwatch_flushes_pending_tail_frame_before_response(self):
        """D-08 / R-06：在 40ms inotify 微批窗口内追加尾行后立即 unwatch，尾帧必须在 unwatch 响应前送达。"""
        root = self._tempdir()
        proj_dir = root / "projects" / "unwatch-flush"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(json.dumps(make_user_row("u0", "first", session_id=sid, cwd=str(root))) + "\n", encoding="utf-8")

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w = sidecar.rpc(
            "watch_session",
            session_id="sess-flush",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w["ok"])
        sub_id = w["result"]["subId"]
        sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="sess-flush",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        sidecar.recv_event(sub_id, timeout=5.0, predicate=lambda f: f["event_type"] == "shared_snapshot")

        # 先触发一次写进入 40ms 冷却窗口，再立刻追加尾行并马上发 unwatch_session（不等 40ms 微批）
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("u1", "trigger-window", parent_uuid="u0", session_id=sid, cwd=str(root))) + "\n")
            fh.flush()
        sidecar.recv_event(sub_id, timeout=3.0, predicate=lambda f: "u1" in json.dumps(f))

        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("u-tail-final", "must-flush-before-unwatch", parent_uuid="u1", session_id=sid, cwd=str(root))) + "\n")
            fh.flush()

        unw = sidecar.rpc("unwatch_session", sub_id=sub_id, session_id="sess-flush")
        self.assertTrue(unw["ok"], f"unwatch_session 失败: {unw}")

        # 退订响应返回时，FIFO 队列中必定已存在包含 u-tail-final 的尾帧
        _, tail_ev = sidecar.recv_event(
            sub_id,
            timeout=1.0,
            predicate=lambda f: "u-tail-final" in json.dumps(f),
        )
        self.assertIn(tail_ev["event_type"], ("shared_delta", "shared_snapshot"))

    def test_12_session_control_rejects_mismatched_session_id_and_fast_read_concurrent_lock(self):
        """D-03 & D-11/R-03：① session_id 不匹配必返 ENOENT；② 并发快读同一会话有 per-session 锁且不串台旧 clients。"""
        root = self._tempdir()
        proj_dir = root / "projects" / "concurrent-fast"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(json.dumps(make_user_row("u-fast-0", "hello", session_id=sid, cwd=str(root))) + "\n", encoding="utf-8")

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w = sidecar.rpc(
            "watch_session",
            session_id="sess-owner-A",
            native_id=sid,
            cli="unused",
            transcript_path=str(log_path),
            last_committed_offset=0,
            last_inode=0,
        )
        sub_id = w["result"]["subId"]

        bad_ctrl = sidecar.rpc(
            "session_control",
            sub_id=sub_id,
            session_id="sess-owner-B",
            action={"subtype": "shared_sync", "full_snapshot": True},
        )
        self.assertFalse(bad_ctrl["ok"])
        self.assertEqual(bad_ctrl["error"]["code"], "ENOENT")

        bad_unw = sidecar.rpc("unwatch_session", sub_id=sub_id, session_id="sess-owner-B")
        self.assertFalse(bad_unw["ok"])
        self.assertEqual(bad_unw["error"]["code"], "ENOENT")

        # 8 线程并发调用同一 native_id 的 claude_read_fast 并交替携带不同 clients 键，断言零异常且不残留旧键
        def call_fast(idx: int):
            key_name = f"u-fast-{idx}"
            resp = sidecar.rpc(
                "claude_read_fast",
                cli="unused",
                request={"subtype": "read_history", "native_id": sid, "clients": {key_name: f"cid-{idx}"}},
            )
            self.assertTrue(resp["ok"], f"并发 read_history #{idx} 失败: {resp}")
            return key_name, resp["result"].get("clients", {})

        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(call_fast, i) for i in range(16)]
            for fut in futs:
                k, clients = fut.result()
                self.assertEqual(clients, {k: f"cid-{k.split('-')[-1]}"}, f"并发快读 clients 串台或残留旧键: {clients}")

    def test_13_inotify_fallback_upgrade_preserves_initial_dirty_and_login_env_config_dir(self):
        """D-10 & D-12：延迟创建文件从 fallback 升级到 inotify 时不吞首帧事件，且 CLAUDE_CONFIG_DIR 走 login_env。"""
        import importlib.util

        spec = importlib.util.spec_from_file_location("sidecar_inotify_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        root = self._tempdir()
        delayed_dir = root / "delayed"
        delayed_file = delayed_dir / "session.jsonl"
        dispatched = []
        hub = mod.InotifyHub(on_dispatch=lambda sid: dispatched.append(sid))
        try:
            # 目录尚未创建 -> 进入 fallback stat 模式
            hub.register("sub-delay", str(delayed_file))
            self.assertEqual(hub.fallback_watch_count(), 1)
            # 随后目录与文件落盘
            delayed_dir.mkdir(parents=True)
            delayed_file.write_text('{"uuid":"u0"}\n', encoding="utf-8")
            # 模拟到达下次 stat 检查时间触发 _poll_fallback_stats -> 升级到 inotify
            now = time.monotonic() + 10.0
            hub._poll_fallback_stats(now)
            self.assertEqual(hub.fallback_watch_count(), 0, "目录出现后应升级至 inotify")
            self.assertIn("sub-delay", hub.pending_dirty, "从 fallback 升级至 inotify 绝不能抹掉刚标记的 pending_dirty")
        finally:
            hub.close()

        # D-12 / S-05：验证 _claude_config_root() 优先采用 _login_env["CLAUDE_CONFIG_DIR"] 而非 os.environ
        custom_cfg = root / "custom-login-claude-dir"
        custom_cfg.mkdir(parents=True)
        r_fd, w_fd = os.pipe()
        try:
            srv = mod.SidecarServer(
                r_fd,
                w_fd,
                b"",
                None,
                None,
                {"CLAUDE_CONFIG_DIR": str(custom_cfg)},
                {},
                str(root),
            )
            try:
                self.assertEqual(
                    srv._claude_config_root(),
                    custom_cfg.resolve(),
                    "D-12：_claude_config_root() 必须优先使用 login_env 中的 CLAUDE_CONFIG_DIR",
                )
            finally:
                srv._writer.close()
                srv._inotify.close()
                srv._bulkhead2.shutdown(wait=False)
                srv._bulkhead3.shutdown(wait=False)
        finally:
            os.close(r_fd)
            os.close(w_fd)

    def test_14_sdk_rewind_preserves_cut_before_across_rebuild(self):
        """D-09：SessionControlBlock 必须持久化 cut_before，在缓存驱逐重建 SdkReader 后仍裁剪被回退分支。"""
        root = self._tempdir()
        proj_dir = root / "projects" / "rewind-cut"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        rows = [
            make_user_row("u1", "keep-msg", session_id=sid, cwd=str(root)),
            make_assistant_row("a1", "keep-reply", parent_uuid="u1", session_id=sid),
            make_user_row("u2", "rewound-msg", parent_uuid="a1", session_id=sid, cwd=str(root)),
            make_assistant_row("a2", "rewound-reply", parent_uuid="u2", session_id=sid),
        ]
        log_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")

        import importlib.util

        spec = importlib.util.spec_from_file_location("sidecar_rewind_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        c_spec = importlib.util.spec_from_file_location("claude_shared_rewind_mod", str(CLAUDE_SHARED_PY_PATH))
        c_mod = importlib.util.module_from_spec(c_spec)
        c_spec.loader.exec_module(c_mod)

        # 模拟 Zygote 完成 sdk_rewind 后返回 cut_before="u2"，随后 LRU 清空重建 SdkReader
        # 覆盖 Neon F-02 / Helium F-02：
        # 1) sdk_prepare 必须基于裁剪后消息列表计算 _after == 2（而非未裁剪的 4）且保留 cb.cut_before == "u2"；
        # 2) sdk_edit_prepare 传正确裁剪后 head="a1" 必须通过（不误报 ESTALE）；传错误 head="a2" 抛 ESTALE 时不得擦除 cb.cut_before；
        # 3) sdk_abandon 在 LRU 驱逐后发出的 shared_snapshot 绝不能复活已被裁剪的 u2/a2！
        r_fd, w_fd = os.pipe()
        try:
            srv = mod.SidecarServer(r_fd, w_fd, b"", c_mod, None, {"CLAUDE_CONFIG_DIR": str(root)}, {}, str(root))
            try:
                cb = mod.SessionControlBlock("sub-rw", "sess-rw", sid, "unused", str(log_path), 0, 0)
                cb.initialized = True
                cb.cut_before = "u2"
                srv._control_blocks["sub-rw"] = cb
                srv._transcript_cache.remove("watch:sub-rw")
                prep_uuid = str(uuid.uuid4())
                srv._handle_session_control(
                    99,
                    {
                        "sub_id": "sub-rw",
                        "session_id": "sess-rw",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "cid-keep-cut",
                            "uuid": prep_uuid,
                            "content": [{"type": "text", "text": "after-rewind"}],
                        },
                    },
                )
                self.assertEqual(cb.cut_before, "u2", "Neon F-02：LRU 驱逐后 sdk_prepare 不得抹除 cb.cut_before")

                # 再次驱逐后发 sdk_edit_prepare：错误 head 抛 ESTALE 不得擦除 cb.cut_before；正确裁剪后 head="a1" 必须通过
                srv._transcript_cache.remove("watch:sub-rw")
                srv._handle_session_control(
                    100,
                    {
                        "sub_id": "sub-rw",
                        "session_id": "sess-rw",
                        "action": {
                            "subtype": "sdk_edit_prepare",
                            "native_user_id": "u1",
                            "history_head": "a2",
                            "prompt": "edited",
                        },
                    },
                )
                self.assertEqual(cb.cut_before, "u2", "Helium F-02：control 抛 ESTALE 异常不得擦除 cb.cut_before")
                srv._transcript_cache.remove("watch:sub-rw")
                srv._handle_session_control(
                    101,
                    {
                        "sub_id": "sub-rw",
                        "session_id": "sess-rw",
                        "action": {
                            "subtype": "sdk_edit_prepare",
                            "native_user_id": "u1",
                            "history_head": "a1",
                            "prompt": "edited",
                        },
                    },
                )

                # 再次驱逐后发 sdk_abandon：其 emitted_frames 快照绝不能复活 u2/a2
                srv._transcript_cache.remove("watch:sub-rw")
                srv._handle_session_control(
                    102,
                    {
                        "sub_id": "sub-rw",
                        "session_id": "sess-rw",
                        "action": {"subtype": "sdk_abandon", "uuid": prep_uuid},
                    },
                )
                srv._transcript_cache.remove("watch:sub-rw")
                srv._parse_watch_once(cb, force_snapshot=True)
                srv._writer.close()
            finally:
                srv._inotify.close()
                srv._bulkhead2.shutdown(wait=False)
                srv._bulkhead3.shutdown(wait=False)
        finally:
            os.close(w_fd)
        raw = b""
        try:
            while True:
                part = os.read(r_fd, 65536)
                if not part:
                    break
                raw += part
        finally:
            os.close(r_fd)
        frames = [json.loads(line) for line in raw.decode("utf-8").splitlines() if line.strip()]
        intents = [f for f in frames if f.get("event_type") == "shared_delivery_intent"]
        self.assertGreaterEqual(len(intents), 1)
        self.assertEqual(
            intents[0]["payload"]["intent"]["_after"],
            2,
            f"Neon F-02：LRU 驱逐后 sdk_prepare 的 _after 必须按裁剪后分支计算为 2，实得: {intents[0]}",
        )
        resp_100 = next(f for f in frames if f.get("frame") == "response" and f.get("id") == 100)
        self.assertFalse(resp_100["ok"])
        self.assertEqual(resp_100["error"]["code"], "ESTALE")
        resp_101 = next(f for f in frames if f.get("frame") == "response" and f.get("id") == 101)
        self.assertTrue(resp_101["ok"], f"Neon F-02：LRU 驱逐后按裁剪后 head=a1 预检编辑必须成功，实得: {resp_101}")
        snaps = [f for f in frames if f.get("event_type") == "shared_snapshot"]
        self.assertGreaterEqual(len(snaps), 2, f"sdk_abandon 与 parse_watch 均应产出快照，实得 {len(snaps)}")
        for snap in snaps:
            uuids = [m.get("uuid") for m in snap["payload"]["messages"]]
            self.assertEqual(uuids, ["u1", "a1"], f"任何快照均不得复活被裁剪分支 u2/a2，实得: {uuids}")

        # Neon F-01 & Helium F-03/S-04：验证 > 16 MiB 会话回退裁剪重算 retired_usage，且发出新分支 u2_new 后绝不永久抹除新分支并恢复 shared_delta！
        big_sid = str(uuid.uuid4())
        big_log = proj_dir / f"{big_sid}.jsonl"
        filler = "x" * 64_000
        big_rows = [make_user_row("b-u0", filler, session_id=big_sid, cwd=str(root))]
        prev_uid = "b-u0"
        for i in range(260):
            au = f"b-a-{i}"
            big_rows.append(make_assistant_row(au, filler, parent_uuid=prev_uid, session_id=big_sid))
            prev_uid = au
        big_rows.append(make_user_row("b-u-cut", "to-be-rewound", parent_uuid=prev_uid, session_id=big_sid, cwd=str(root)))
        big_rows.append(make_assistant_row("b-a-cut", "rewound-answer", parent_uuid="b-u-cut", session_id=big_sid))
        big_log.write_text("\n".join(json.dumps(r, separators=(",", ":")) for r in big_rows) + "\n", encoding="utf-8")
        self.assertGreater(big_log.stat().st_size, 16 * 1024 * 1024)

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w_big = sidecar.rpc(
            "watch_session",
            session_id="sess-big-rewind",
            native_id=big_sid,
            cli="unused",
            transcript_path=str(big_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_big["ok"])
        big_sub = w_big["result"]["subId"]
        init_big = sidecar.rpc(
            "session_control",
            sub_id=big_sub,
            session_id="sess-big-rewind",
            action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
        )
        self.assertTrue(init_big["ok"])
        sidecar.recv_event(big_sub, timeout=30.0, predicate=lambda f: f.get("event_type") == "shared_snapshot")

        # 触发回退裁剪到 b-u-cut 之前
        rel_cut = sidecar.rpc(
            "session_control",
            sub_id=big_sub,
            session_id="sess-big-rewind",
            action={"subtype": "sdk_edit_lock_release", "rewound": True, "emit_snapshot": True, "target": "b-u-cut"},
        )
        self.assertTrue(rel_cut["ok"])
        _, cut_snap = sidecar.recv_event(
            big_sub,
            timeout=30.0,
            predicate=lambda f: f.get("event_type") == "shared_snapshot"
            and f.get("payload", {}).get("history_head") == prev_uid,
        )
        cut_uuids = [m.get("uuid") for m in cut_snap["payload"]["messages"]]
        self.assertNotIn("b-u-cut", cut_uuids)
        self.assertNotIn("b-a-cut", cut_uuids)
        retired_uuids = [r.get("uuid") for r in cut_snap["payload"].get("retired_usage") or []]
        self.assertIn("b-a-cut", retired_uuids, f"Helium F-03：> 16 MiB Zygote 裁剪必须重算 retired_usage，实得: {retired_uuids}")

        # 在回退点前（prev_uid）追加新分支消息 b-u-new / b-a-new：绝不可被 b-u-cut 永久抹除，且随后追加 b-u-after 应恢复 shared_delta！
        with big_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("b-u-new", "new-branch", parent_uuid=prev_uid, session_id=big_sid, cwd=str(root)), separators=(",", ":")) + "\n")
            fh.write(json.dumps(make_assistant_row("b-a-new", "new-answer", parent_uuid="b-u-new", session_id=big_sid), separators=(",", ":")) + "\n")
            fh.flush()
        _, new_branch_snap = sidecar.recv_event(
            big_sub,
            timeout=30.0,
            predicate=lambda f: f.get("event_type") == "shared_snapshot"
            and f.get("payload", {}).get("history_head") == "b-a-new",
        )
        nb_uuids = [m.get("uuid") for m in new_branch_snap["payload"]["messages"]]
        self.assertIn("b-u-new", nb_uuids, "Neon F-01：> 16 MiB 回退后再发新消息绝不可被旧 cut_before 永久抹除")
        self.assertIn("b-a-new", nb_uuids)
        self.assertNotIn("b-u-cut", nb_uuids)

        # 新分支脱离旧 cut_before 后，后续追加应自动恢复 O(1) shared_delta（Helium S-04）
        with big_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("b-u-after", "fast-delta-again", parent_uuid="b-a-new", session_id=big_sid, cwd=str(root)), separators=(",", ":")) + "\n")
            fh.flush()
        _, after_ev = sidecar.recv_event(
            big_sub,
            timeout=15.0,
            predicate=lambda f: "b-u-after" in json.dumps(f),
        )
        self.assertEqual(
            after_ev["event_type"],
            "shared_delta",
            f"Helium S-04：> 16 MiB 走出新分支清掉 cut_before 后应恢复 shared_delta，实得: {after_ev['event_type']}",
        )


        # Helium NEW-F1 & NEW-F2 单元测试防线（直测代次锁保护与 > 16 MiB 压缩 5s 兜底收敛及退出前状态还原）：
        r_fd2, w_fd2 = os.pipe()
        try:
            srv2 = mod.SidecarServer(r_fd2, w_fd2, b"", c_mod, None, {"CLAUDE_CONFIG_DIR": str(root)}, {}, str(root))
            try:
                cb2 = mod.SessionControlBlock("sub-comp", "sess-comp", sid, "unused", str(log_path), 128, 99)
                cb2.initialized = True
                cb2.baseline_sent = True
                cb2.large_tail_meta = {"native_status": {"tempo": "waiting", "state": "waiting_input", "sessionAlive": False}}
                cb2.native_control = {
                    "compaction": {"state": "running", "itemId": "cmp-1"},
                    "commands": [{"id": "cmp-1", "name": "compact", "state": "running"}],
                    "compactionEvents": [{"id": "cmp-1", "status": "inProgress", "source": "manual"}],
                    "compactionEventId": "cmp-1",
                }
                srv2._apply_large_compaction_status(cb2, True)
                self.assertEqual(cb2.large_tail_meta["native_status"]["state"], "compacting")
                cb2.compaction_screen_active = False
                cb2.compaction_ended_at = time.monotonic() - 6.0
                expired = srv2._expire_large_compaction_if_due(cb2, emit_delta=True)
                self.assertTrue(expired, "Helium NEW-F2：无 compact_boundary 超过 5s 必须自动收敛压缩状态")
                self.assertEqual(cb2.native_control["compaction"]["state"], "unknown")
                self.assertEqual(
                    cb2.large_tail_meta["native_status"]["state"],
                    "waiting_input",
                    "Helium NEW-F2：退出 compacting 必须还原进入前保存的 native_status 而非盲写 idle",
                )

                # Neon N2-01 / Helium NEW2-F2：_parse_watch_once 在文件无新增字节但压缩满 5s 到期时必须补发 meta delta，
                # 绝不能因 emit_delta=False 吞掉收敛通知导致前端永久卡死 compacting！
                cb2.large_tail_meta = {"native_status": {"tempo": "waiting", "state": "waiting_input", "sessionAlive": False}}
                cb2.native_control = {
                    "compaction": {"state": "running", "itemId": "cmp-2"},
                    "commands": [{"id": "cmp-2", "name": "compact", "state": "running"}],
                    "compactionEvents": [{"id": "cmp-2", "status": "inProgress", "source": "manual"}],
                    "compactionEventId": "cmp-2",
                }
                cb2.streaming_large = True
                cb2.st_ino = big_log.stat().st_ino
                cb2.last_offset = big_log.stat().st_size
                cb2.emitted_offset = cb2.last_offset
                cb2.last_mtime_ns = big_log.stat().st_mtime_ns
                cb2.transcript_path = str(big_log)
                srv2._apply_large_compaction_status(cb2, True)
                cb2.compaction_screen_active = False
                cb2.compaction_ended_at = time.monotonic() - 6.0
                emitted_events = []
                orig_emit = srv2._emit_event
                srv2._emit_event = lambda _cb, et, payload, **kw: (emitted_events.append((et, payload)), True)[1]
                try:
                    srv2._parse_watch_once(cb2, force_snapshot=False)
                finally:
                    srv2._emit_event = orig_emit
                self.assertEqual(
                    len(emitted_events),
                    1,
                    f"Neon N2-01 / Helium NEW2-F2：无新增字节时 5s 压缩到期必须补发 0 消息 shared_delta，实得: {emitted_events}",
                )
                self.assertEqual(emitted_events[0][0], "shared_delta")
                self.assertEqual(emitted_events[0][1]["tail_meta"]["native_status"]["state"], "waiting_input")

                # Helium NEW2-F1：<= 16 MiB 会话跨线成长至 > 16 MiB 时（streaming_large == False），
                # _parse_watch_once 必须强制走 _stream_large_full_snapshot 交接而非用过期 emitted_offset 发 delta！
                cb2.streaming_large = False
                called_full = []
                orig_stream = srv2._stream_large_full_snapshot
                srv2._stream_large_full_snapshot = lambda _cb, _lp, _st: called_full.append(True)
                try:
                    srv2._parse_watch_once(cb2, force_snapshot=False)
                finally:
                    srv2._stream_large_full_snapshot = orig_stream
                self.assertEqual(called_full, [True], "Helium NEW2-F1：跨 16 MiB 阈值首次解析必须走全量快照交接")

                # Helium NEW-F1：验证锁代次递增机制确保 release_held_lock 后旧代次不再匹配新锁
                gen0 = cb2.held_edit_lock_gen
                cb2.release_held_lock()
                self.assertGreater(cb2.held_edit_lock_gen, gen0)
                srv2._writer.close()
            finally:
                srv2._inotify.close()
                srv2._bulkhead2.shutdown(wait=False)
                srv2._bulkhead3.shutdown(wait=False)
        finally:
            os.close(w_fd2)
            os.close(r_fd2)

    def test_15_must1_oversized_frame_isolated_without_breaking_shared_fd4(self):
        """MUST-1：单会话 > MAX_FRAME_BYTES(32 MiB) 响应与快照事件必须出站隔离，绝不写入超限裸帧冲断共享 fd 4 与健康兄弟订阅。"""
        import importlib.util

        spec = importlib.util.spec_from_file_location("sidecar_must1_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # 1) 进程内 FrameWriter + SidecarServer 硬门禁验证：超限响应转 ETOOLARGE(413)，超限事件降级为单会话 shared_frame_too_large，
        #    写入管道的任何单行字节长度绝不超过 MAX_FRAME_BYTES！
        r_fd, w_fd = os.pipe()
        try:
            limit = 64 * 1024
            writer = mod.FrameWriter(w_fd, max_frame_bytes=limit)
            writer.send({"frame": "response", "id": 7, "ok": True, "result": {"blob": "A" * (limit + 8192)}, "error": None})
            writer.send(
                {
                    "frame": "event",
                    "sub_id": "sub-giant",
                    "session_id": "sess-giant",
                    "event_type": "shared_snapshot",
                    "offset": 123,
                    "inode": 456,
                    "payload": {"type": "shared_snapshot", "native_id": "nid-giant", "messages": [{"text": "B" * (limit + 8192)}]},
                }
            )
            writer.send(
                {
                    "frame": "event",
                    "sub_id": "sub-healthy",
                    "session_id": "sess-healthy",
                    "event_type": "shared_delta",
                    "offset": 99,
                    "inode": 789,
                    "payload": {"type": "shared_delta", "appended_messages": [{"uuid": "ok-1"}]},
                }
            )
            writer.close()
        finally:
            os.close(w_fd)
        raw = b""
        try:
            while True:
                chunk = os.read(r_fd, 65536)
                if not chunk:
                    break
                raw += chunk
        finally:
            os.close(r_fd)
        lines = [line for line in raw.splitlines(keepends=True) if line.strip()]
        self.assertEqual(len(lines), 3, f"必须输出 3 帧（超限错误响应 + 隔离降级事件 + 兄弟正常事件），实得 {len(lines)}")
        for idx, line in enumerate(lines):
            self.assertLessEqual(len(line), limit, f"第 {idx} 帧超出 max_frame_bytes={limit}，实得 {len(line)} 字节")
        f0 = json.loads(lines[0])
        self.assertEqual(f0["frame"], "response")
        self.assertFalse(f0["ok"])
        self.assertEqual((f0.get("error") or {}).get("code"), "ETOOLARGE")
        self.assertEqual((f0.get("error") or {}).get("http_status"), 413)
        f1 = json.loads(lines[1])
        self.assertEqual(f1["frame"], "event")
        self.assertEqual(f1["sub_id"], "sub-giant")
        self.assertEqual(f1["event_type"], "shared_frame_too_large")
        self.assertEqual(f1["payload"].get("code"), "ETOOLARGE")
        f2 = json.loads(lines[2])
        self.assertEqual(f2["sub_id"], "sub-healthy")
        self.assertEqual(f2["event_type"], "shared_delta")

        # 2) 真实 Sidecar 进程端到端验证：超 32 MiB 单会话快照与健康兄弟订阅共享同一 Sidecar PID，
        #    超限会话收到 shared_frame_too_large，共享 fd 4 不中断、兄弟会话与并发 ping RPC 100% 存活！
        root = self._tempdir()
        proj_dir = root / "projects" / "must1-giant"
        proj_dir.mkdir(parents=True)
        giant_sid = str(uuid.uuid4())
        giant_log = proj_dir / f"{giant_sid}.jsonl"
        # 构造 > 33 MiB 的单会话有效 JSONL（触发 Zygote 解析出 > 32 MiB 的 shared_snapshot）
        chunk_text = "G" * 120_000
        with giant_log.open("w", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row("g-u0", "start", session_id=giant_sid, cwd=str(root)), separators=(",", ":")) + "\n")
            prev = "g-u0"
            for i in range(290):
                uid = f"g-a-{i}"
                fh.write(json.dumps(make_assistant_row(uid, chunk_text, parent_uuid=prev, session_id=giant_sid), separators=(",", ":")) + "\n")
                prev = uid
        self.assertGreater(giant_log.stat().st_size, 33 * 1024 * 1024)

        sibling_sid = str(uuid.uuid4())
        sibling_log = proj_dir / f"{sibling_sid}.jsonl"
        sibling_log.write_text(
            json.dumps(make_user_row("sib-u0", "hello sibling", session_id=sibling_sid, cwd=str(root))) + "\n",
            encoding="utf-8",
        )

        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        pid_before = sidecar.rpc("stats")["result"]["pid"]

        w_sib = sidecar.rpc(
            "watch_session",
            session_id="sess-sib",
            native_id=sibling_sid,
            cli="unused",
            transcript_path=str(sibling_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_sib["ok"])
        sib_sub = w_sib["result"]["subId"]
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=sib_sub,
                session_id="sess-sib",
                action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
            )["ok"]
        )
        sidecar.recv_event(sib_sub, timeout=10.0, predicate=lambda f: f["event_type"] == "shared_snapshot")

        # 挂载超 32 MiB 会话触发快照
        w_giant = sidecar.rpc(
            "watch_session",
            session_id="sess-giant-live",
            native_id=giant_sid,
            cli="unused",
            transcript_path=str(giant_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_giant["ok"])
        giant_sub = w_giant["result"]["subId"]
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=giant_sub,
                session_id="sess-giant-live",
                action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
            )["ok"]
        )
        _, degraded_ev = sidecar.recv_event(
            giant_sub,
            timeout=35.0,
            predicate=lambda f: f.get("event_type") == "shared_frame_too_large",
        )
        self.assertEqual(degraded_ev["payload"]["code"], "ETOOLARGE")
        self.assertGreater(degraded_ev["payload"]["frame_bytes"], mod.MAX_FRAME_BYTES)

        # 验证共享连接未断、同 PID 存活、超限 ExecIsolated 响应返 ETOOLARGE(413) 且兄弟订阅继续正常收增量
        oversized_script = "import sys; sys.stdout.write('X' * (25 * 1024 * 1024))\n"
        oversized_resp = sidecar.rpc(
            "exec_isolated",
            label="must1_oversized_resp.py",
            sha=hashlib.sha256(oversized_script.encode("utf-8")).hexdigest(),
            script=oversized_script,
            args=[],
            stdin_b64="",
            use_login_env=False,
            timeout_ms=20000,
            max_stdout_bytes=30 * 1024 * 1024,
            max_stderr_bytes=4096,
        )
        self.assertFalse(oversized_resp["ok"], f"超 32 MiB 响应帧必须被 FrameWriter 拦截转错误响应: {oversized_resp}")
        self.assertEqual((oversized_resp.get("error") or {}).get("code"), "ETOOLARGE")
        self.assertEqual((oversized_resp.get("error") or {}).get("http_status"), 413)

        pong = sidecar.rpc("ping")
        self.assertTrue(pong["ok"])
        pid_after = sidecar.rpc("stats")["result"]["pid"]
        self.assertEqual(pid_after, pid_before, "单会话超 32 MiB 绝不能冲断共享 Sidecar 进程")
        with sibling_log.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(make_assistant_row("sib-a1", "still alive", parent_uuid="sib-u0", session_id=sibling_sid)) + "\n")
            fh.flush()
        _, sib_delta = sidecar.recv_event(
            sib_sub,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and any(m.get("uuid") == "sib-a1" for m in f.get("payload", {}).get("appended_messages", [])),
        )
        self.assertEqual(sib_delta["sub_id"], sib_sub)

        # 3) MUST-1 防重扫风暴（Neon MUST-FIX-1 / Helium M1）：降级后继续向超大会话追加行 + 发 sdk_signal，
        #    绝不可发出无基线 shared_delta 或反复触发 shared_frame_too_large；截断回小文件后自动解除降级恢复 shared_snapshot！
        with giant_log.open("a", encoding="utf-8") as fh:
            for extra_i in range(3):
                au = f"g-extra-{extra_i}"
                fh.write(json.dumps(make_assistant_row(au, "small append", parent_uuid=prev, session_id=giant_sid)) + "\n")
                prev = au
            fh.flush()
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=giant_sub,
                session_id="sess-giant-live",
                action={"subtype": "sdk_signal", "compacting": False},
            )["ok"]
        )
        time.sleep(0.4)
        unexpected_giant = [
            f
            for _, f in sidecar.drain_events(giant_sub)
            if f.get("event_type") in ("shared_delta", "shared_frame_too_large", "shared_snapshot")
        ]
        self.assertEqual(
            unexpected_giant,
            [],
            f"MUST-1：超限降级期纯追加与控制信号绝不可发出无基线 shared_delta 或反复重扫，实得: {[f.get('event_type') for f in unexpected_giant]}",
        )
        # 截断恢复为小文件：自动解除 snapshot_oversized_degraded 并推送合法 shared_snapshot
        giant_log.write_text(
            json.dumps(make_user_row("g-recovered", "small again", session_id=giant_sid, cwd=str(root))) + "\n",
            encoding="utf-8",
        )
        _, recovered_snap = sidecar.recv_event(
            giant_sub,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_snapshot"
            and any(m.get("uuid") == "g-recovered" for m in f.get("payload", {}).get("messages", [])),
        )
        self.assertEqual(recovered_snap["sub_id"], giant_sub)

    def test_16_must3_lru_rebuild_never_resurrects_abandoned_pending_or_stale_clients(self):
        """MUST-3：initialize -> sdk_prepare -> sdk_abandon -> LRU 驱逐重建，pending 与清空的 clients 必须严格零复活。"""
        import importlib.util

        root = self._tempdir()
        proj_dir = root / "projects" / "must3-lru"
        proj_dir.mkdir(parents=True)
        sid = str(uuid.uuid4())
        log_path = proj_dir / f"{sid}.jsonl"
        log_path.write_text(
            json.dumps(make_user_row("u1", "hi", session_id=sid, cwd=str(root))) + "\n",
            encoding="utf-8",
        )

        spec = importlib.util.spec_from_file_location("sidecar_must3_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        c_spec = importlib.util.spec_from_file_location("claude_shared_must3_mod", str(CLAUDE_SHARED_PY_PATH))
        c_mod = importlib.util.module_from_spec(c_spec)
        c_spec.loader.exec_module(c_mod)

        r_fd, w_fd = os.pipe()
        try:
            srv = mod.SidecarServer(r_fd, w_fd, b"", c_mod, None, {"CLAUDE_CONFIG_DIR": str(root)}, {}, str(root))
            try:
                cb = mod.SessionControlBlock("sub-m3", "sess-m3", sid, "unused", str(log_path), 0, 0)
                srv._control_blocks["sub-m3"] = cb
                init_action = {
                    "subtype": "initialize",
                    "clients": {"stale-client-id": "stale-msg-1"},
                    "pending": [],
                    "catalog": {"commands": [], "models": [], "permissionModes": []},
                }
                srv._handle_session_control(1, {"sub_id": "sub-m3", "session_id": "sess-m3", "action": init_action})
                ghost_uuid = str(uuid.uuid4())
                srv._handle_session_control(
                    2,
                    {
                        "sub_id": "sub-m3",
                        "session_id": "sess-m3",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "ghost-msg-1",
                            "uuid": ghost_uuid,
                            "content": [{"type": "text", "text": "ghost"}],
                        },
                    },
                )
                self.assertEqual(len(cb.pending), 1)
                srv._handle_session_control(
                    3,
                    {
                        "sub_id": "sub-m3",
                        "session_id": "sess-m3",
                        "action": {"subtype": "sdk_abandon", "uuid": ghost_uuid},
                    },
                )
                self.assertEqual(cb.pending, [], "sdk_abandon 后 cb.pending 必须清空")
                # 模拟 clients 清空后发生 LRU 驱逐重建
                cb.clients = {}
                srv._transcript_cache.remove("watch:sub-m3")
                _, rebuilt_reader, rebuilt = srv._borrow_watch_reader(cb)
                self.assertTrue(rebuilt)
                self.assertEqual(
                    rebuilt_reader.pending,
                    [],
                    f"MUST-3：LRU 重建绝不可复活已放弃的 pending 意图，实得: {rebuilt_reader.pending}",
                )
                self.assertEqual(
                    rebuilt_reader.clients,
                    {},
                    f"MUST-3：LRU 重建绝不可复活陈旧 clients，实得: {rebuilt_reader.clients}",
                )
                srv._writer.close()
            finally:
                srv._inotify.close()
                srv._bulkhead2.shutdown(wait=False)
                srv._bulkhead3.shutdown(wait=False)
        finally:
            os.close(w_fd)
            os.close(r_fd)

        # Part B（Neon MUST-FIX-2）：> 16 MiB 会话经 sdk_prepare -> 落盘 -> sdk_delivered(_stream_large_full_snapshot) 核销后，
        # 控制块必须回写核销后的 clients 与空 pending，后续追加消息/sdk_signal 的 shared_delta 绝不复活已落盘意图！
        sid_big = str(uuid.uuid4())
        big_log = proj_dir / f"{sid_big}.jsonl"
        filler = "M" * 64_000
        prev_big = "mb-u0"
        with big_log.open("w", encoding="utf-8") as fh:
            fh.write(json.dumps(make_user_row(prev_big, "init", session_id=sid_big, cwd=str(root)), separators=(",", ":")) + "\n")
            for idx in range(266):
                au = f"mb-a-{idx}"
                fh.write(json.dumps(make_assistant_row(au, filler, parent_uuid=prev_big, session_id=sid_big), separators=(",", ":")) + "\n")
                prev_big = au
        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w_big = sidecar.rpc(
            "watch_session",
            session_id="sess-m3-big",
            native_id=sid_big,
            cli="unused",
            transcript_path=str(big_log),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_big["ok"])
        sub_big = w_big["result"]["subId"]
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=sub_big,
                session_id="sess-m3-big",
                action={"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
            )["ok"]
        )
        sidecar.recv_event(sub_big, timeout=30.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        # 触发 cut_before 或经 sdk_prepare -> 落盘 -> 显式强制全量快照核销
        new_user_uuid = str(uuid.uuid4())
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=sub_big,
                session_id="sess-m3-big",
                action={
                    "subtype": "sdk_prepare",
                    "client_id": "client-big-1",
                    "uuid": new_user_uuid,
                    "content": [{"type": "text", "text": "large follow up"}],
                },
            )["ok"]
        )
        with big_log.open("a", encoding="utf-8") as fh:
            # 写入 compact_boundary 行阻断 _parse_large_watch_append 抢先核销，强制走 Zygote _stream_large_full_snapshot
            # 完成 new_user_uuid 的 pending -> clients 核销（杜绝 Leading inotify 造成的 R2-TEST-1 盲区）。
            cb_uuid = "mb-cb-1"
            fh.write(
                json.dumps(
                    {
                        "type": "system",
                        "subtype": "compact_boundary",
                        "uuid": cb_uuid,
                        "parentUuid": None,
                        "logicalParentUuid": prev_big,
                        "sessionId": sid_big,
                        "timestamp": "2027-01-01T00:00:05Z",
                        "compactMetadata": {"trigger": "manual", "preTokens": 1000},
                    },
                    separators=(",", ":"),
                )
                + "\n"
            )
            fh.write(
                json.dumps(
                    make_user_row(new_user_uuid, "large follow up", parent_uuid=cb_uuid, session_id=sid_big, cwd=str(root)),
                    separators=(",", ":"),
                )
                + "\n"
            )
            fh.flush()
        # 等待经 _stream_large_full_snapshot 发出的核销后 shared_snapshot（不走 _parse_large_watch_append）
        _, snap_after = sidecar.recv_event(
            sub_big,
            timeout=30.0,
            predicate=lambda f: f.get("event_type") == "shared_snapshot"
            and (f.get("payload") or {}).get("history_head") == new_user_uuid,
        )
        self.assertEqual(snap_after["payload"].get("pending"), [])
        self.assertEqual((snap_after["payload"].get("clients") or {}).get(new_user_uuid), "client-big-1")
        with big_log.open("a", encoding="utf-8") as fh:
            fh.write(
                json.dumps(
                    make_assistant_row("mb-a-after", "done", parent_uuid=new_user_uuid, session_id=sid_big),
                    separators=(",", ":"),
                )
                + "\n"
            )
            fh.flush()
        _, delta_after = sidecar.recv_event(
            sub_big,
            timeout=15.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and any(m.get("uuid") == "mb-a-after" for m in f.get("payload", {}).get("appended_messages", [])),
        )
        tm = delta_after["payload"].get("tail_meta") or {}
        self.assertEqual(tm.get("pending"), [], f"MUST-3：> 16 MiB 全量快照核销后后续 shared_delta 绝不可复活 pending，实得: {tm.get('pending')}")
        self.assertEqual(
            (tm.get("clients") or {}).get(new_user_uuid),
            "client-big-1",
            f"MUST-3：> 16 MiB 全量快照核销后后续 shared_delta 必须保留新 clients 映射，实得: {tm.get('clients')}",
        )

        # Part C（顺手加固 ② 验证）：_capture_login_env 在登录 shell 打印 ~/.profile 横幅时通过 sentinel 隔离，绝不污染 HOME 键
        fake_shell = root / "banner_shell.sh"
        fake_shell.write_text(
            "#!/bin/sh\n"
            "printf 'Welcome to Ubuntu Banner!\\nHOME=/polluted/banner\\n'\n"
            "if [ \"$1\" = \"-lc\" ]; then\n"
            "  sh -c \"$2\"\n"
            "fi\n",
            encoding="utf-8",
        )
        os.chmod(fake_shell, 0o755)
        old_shell = os.environ.get("SHELL")
        try:
            os.environ["SHELL"] = str(fake_shell)
            captured = mod._capture_login_env()
            self.assertNotEqual(captured.get("HOME"), "/polluted/banner", f"sentinel 必须剥离横幅，防止污染 HOME: {captured.get('HOME')}")
            self.assertEqual(captured.get("HOME"), os.environ.get("HOME"))
        finally:
            if old_shell is None:
                os.environ.pop("SHELL", None)
            else:
                os.environ["SHELL"] = old_shell

        # Part D（Neon MUST-FIX-R2-2）：fast:{nid} 缓存命中既必须隔离跨请求脏 native_control，
        # 又必须完整保留 JSONL 历史中的 compact_boundary 压缩事件与原生 model/permissionMode 设置！
        sid_fast = str(uuid.uuid4())
        fast_log = proj_dir / f"{sid_fast}.jsonl"
        fast_rows = [
            {
                **make_user_row("f-u1", "first", session_id=sid_fast, cwd=str(root)),
                "permissionMode": "acceptEdits",
            },
            {
                "type": "assistant",
                "uuid": "f-a1",
                "parentUuid": "f-u1",
                "sessionId": sid_fast,
                "timestamp": "2027-01-01T00:00:01Z",
                "message": {"role": "assistant", "model": "claude-sonnet-4-5", "content": [{"type": "text", "text": "ok"}]},
            },
            {
                "type": "system",
                "subtype": "compact_boundary",
                "uuid": "f-cb1",
                "parentUuid": None,
                "logicalParentUuid": "f-a1",
                "sessionId": sid_fast,
                "timestamp": "2027-01-01T00:00:02Z",
                "compactMetadata": {"trigger": "manual", "preTokens": 2048},
            },
        ]
        fast_log.write_text("\n".join(json.dumps(r, separators=(",", ":")) for r in fast_rows) + "\n", encoding="utf-8")
        # 1) 首次快读直接带未核销脏 native_control（issuedAt 晚于 f-cb1）填缓存并断言返回脏态（消除 MUST-FIX-R4-RT-1 盲区）
        r_dirty = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={
                "subtype": "read_history",
                "native_id": sid_fast,
                "native_control": {
                    "compaction": {"state": "running", "itemId": "dirty-op"},
                    "commands": [{"id": "dirty-cmd", "name": "compact", "state": "running", "issuedAt": 1900000000000, "baseline": None}],
                },
            },
        )
        self.assertTrue(r_dirty["ok"], f"脏 nc 首次快读失败: {r_dirty}")
        nc_dirty = (r_dirty["result"] or {}).get("native_control") or {}
        self.assertEqual((nc_dirty.get("compaction") or {}).get("state"), "unknown", f"脏 nc 首次快读应投影未核销 unknown 态: {nc_dirty}")
        self.assertTrue(
            any(c.get("id") == "dirty-cmd" for c in (nc_dirty.get("commands") or [])),
            f"脏 nc 首次快读应包含 dirty-cmd: {nc_dirty}",
        )
        # 2) 二次快读无 native_control（模拟打开发现会话）：既绝不能串入脏状态，又必须完整保留 JSONL 历史压缩与设置！
        r3 = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={"subtype": "read_history", "native_id": sid_fast},
        )
        self.assertTrue(r3["ok"], f"无 nc 快读失败: {r3}")
        nc3 = (r3["result"] or {}).get("native_control") or {}
        self.assertEqual((nc3.get("compaction") or {}).get("state"), "idle", f"MUST-FIX-R2-2：不得串入上一次脏 running 压缩态: {nc3}")
        self.assertEqual(nc3.get("commands") or [], [], f"MUST-FIX-R2-2：不得串入上一次脏 commands: {nc3}")
        self.assertGreaterEqual(
            len(nc3.get("compactionEvents") or []),
            1,
            f"MUST-FIX-R2-2：缓存命中绝不可抹空 JSONL 历史 compact_boundary 压缩事件: {nc3}",
        )
        self.assertEqual(
            ((nc3.get("settings") or {}).get("model")),
            "claude-sonnet-4-5",
            f"MUST-FIX-R2-2：缓存命中绝不可抹空 JSONL 原生 model 设置: {nc3}",
        )
        self.assertEqual(((nc3.get("settings") or {}).get("permissionMode")), "acceptEdits")

        # 3) Neon MUST-FIX-R3-1 强断言 A：带旧 nc.settings 刷新绝不可倒退覆写 JSONL 中最新的 model 设置
        r4 = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={
                "subtype": "read_history",
                "native_id": sid_fast,
                "native_control": {
                    "settings": {"model": "claude-haiku-3-5"},
                },
            },
        )
        self.assertTrue(r4["ok"], f"旧 settings 刷新失败: {r4}")
        nc4 = (r4["result"] or {}).get("native_control") or {}
        self.assertEqual(
            (nc4.get("settings") or {}).get("model"),
            "claude-sonnet-4-5",
            f"MUST-FIX-R3-1：旧 nc.settings 绝不可倒退覆写 JSONL 最新 model 设置，实得: {nc4}",
        )

        # 4) Neon MUST-FIX-R3-1 强断言 B：带待核销手动 /compact(running) 刷新时，已落盘 compact_boundary 必须核销为 idle/completed 且精准匹配 id/nativeId
        r5 = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={
                "subtype": "read_history",
                "native_id": sid_fast,
                "native_control": {
                    "compaction": {"state": "running", "itemId": "cmd-compact-1"},
                    "commands": [{"id": "cmd-compact-1", "name": "compact", "state": "running", "issuedAt": 1000, "baseline": None}],
                    "compactionEvents": [
                        {"id": "cmd-compact-1", "status": "inProgress", "source": "manual", "startedAtMs": 1000}
                    ],
                    "compactionEventId": "cmd-compact-1",
                },
            },
        )
        self.assertTrue(r5["ok"], f"待核销 compact 刷新失败: {r5}")
        nc5 = (r5["result"] or {}).get("native_control") or {}
        self.assertEqual(
            (nc5.get("compaction") or {}).get("state"),
            "idle",
            f"MUST-FIX-R3-1：已落盘 compact_boundary 必须核销 running 压缩为 idle（绝不可卡死 unknown），实得: {nc5}",
        )
        ev5 = nc5.get("compactionEvents") or []
        self.assertEqual(len(ev5), 1, f"MUST-FIX-R3-1：核销后只应保留 1 张压缩卡片，绝不可裂变重复: {ev5}")
        self.assertEqual(ev5[0].get("id"), "cmd-compact-1", f"MUST-FIX-R4-RT-1：核销后卡片必须保留 cmd-compact-1 id: {ev5}")
        self.assertEqual(ev5[0].get("nativeId"), "f-cb1", f"MUST-FIX-R4-RT-1：核销后卡片必须绑定 nativeId=f-cb1: {ev5}")
        self.assertEqual(ev5[0].get("status"), "completed", f"压缩卡片必须核销为 completed: {ev5}")
        cmd5 = next((c for c in (nc5.get("commands") or []) if c.get("id") == "cmd-compact-1"), None)
        self.assertIsNotNone(cmd5, f"MUST-FIX-R4-RT-1：cmd-compact-1 命令记录不可丢失: {nc5}")
        self.assertEqual(cmd5.get("state"), "completed", f"MUST-FIX-R4-RT-1：cmd-compact-1 必须核销为 completed: {cmd5}")

        # 5) Neon MUST-FIX-R3-1 强断言 C：携带已有 id!=nativeId 的历史手动压缩卡片刷新绝不裂变且保留原 id/nativeId
        r6 = sidecar.rpc(
            "claude_read_fast",
            cli="unused",
            request={
                "subtype": "read_history",
                "native_id": sid_fast,
                "native_control": {
                    "compactionEvents": [
                        {"id": "cmd-hist-1", "nativeId": "f-cb1", "status": "completed", "source": "manual"}
                    ],
                },
            },
        )
        self.assertTrue(r6["ok"], f"历史手动压缩卡片刷新失败: {r6}")
        ev6 = ((r6["result"] or {}).get("native_control") or {}).get("compactionEvents") or []
        self.assertEqual(len(ev6), 1, f"MUST-FIX-R3-1：同 nativeId 历史手动压缩卡片绝不可裂变为 2 张: {ev6}")
        self.assertEqual(ev6[0].get("id"), "cmd-hist-1", f"MUST-FIX-R4-RT-1：历史卡片 id 必须保留 cmd-hist-1: {ev6}")
        self.assertEqual(ev6[0].get("nativeId"), "f-cb1", f"MUST-FIX-R4-RT-1：历史卡片 nativeId 必须保留 f-cb1: {ev6}")

    def test_17_must4_cross_16mib_edit_lock_and_direct_signal_command_handoff(self):
        """MUST-4：① 跨 16 MiB 持编辑锁释放不泄漏 active_cross_step_txns 且重复释放不误扣并发 sdk_prepare；
        ② <= 16 MiB 跨线涨超 16 MiB 后未先 _parse_watch_once 直接 sdk_signal/sdk_command 必须完成基线交接且绝不把 {} 存作 pre_compacting_status。"""
        import importlib.util

        root = self._tempdir()
        proj_dir = root / "projects" / "must4-cross"
        proj_dir.mkdir(parents=True)

        spec = importlib.util.spec_from_file_location("sidecar_must4_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        c_spec = importlib.util.spec_from_file_location("claude_shared_must4_mod", str(CLAUDE_SHARED_PY_PATH))
        c_mod = importlib.util.module_from_spec(c_spec)
        c_spec.loader.exec_module(c_mod)

        # Part A：<= 16 MiB 获取编辑锁 -> 文件涨超 16 MiB -> 释放编辑锁（txns 归 0）；
        #         以及并发 sdk_prepare 下重复幂等 sdk_edit_lock_release 绝不误扣 sdk_prepare 计数！
        sid_a = str(uuid.uuid4())
        log_a = proj_dir / f"{sid_a}.jsonl"
        log_a.write_text(
            json.dumps(make_user_row("m4-u1", "hello", session_id=sid_a, cwd=str(root)))
            + "\n"
            + json.dumps(make_assistant_row("m4-a1", "reply", parent_uuid="m4-u1", session_id=sid_a))
            + "\n",
            encoding="utf-8",
        )
        r_fd, w_fd = os.pipe()
        try:
            srv = mod.SidecarServer(r_fd, w_fd, b"", c_mod, None, {"CLAUDE_CONFIG_DIR": str(root)}, {}, str(root))
            try:
                cb_a = mod.SessionControlBlock("sub-m4a", "sess-m4a", sid_a, "unused", str(log_a), 0, 0)
                srv._control_blocks["sub-m4a"] = cb_a
                srv._handle_session_control(
                    1,
                    {
                        "sub_id": "sub-m4a",
                        "session_id": "sess-m4a",
                        "action": {"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
                    },
                )
                srv._parse_watch_once(cb_a, force_snapshot=True)
                gen_before_lock = cb_a.held_edit_lock_gen
                srv._handle_session_control(
                    2,
                    {
                        "sub_id": "sub-m4a",
                        "session_id": "sess-m4a",
                        "action": {"subtype": "sdk_edit_lock_acquire", "history_head": "m4-a1"},
                    },
                )
                self.assertEqual(cb_a.active_cross_step_txns, 1)
                self.assertTrue(cb_a.edit_lock_txn_counted, "MUST-4：<= 16 MiB 获取编辑锁必须同步置位 edit_lock_txn_counted=True")
                self.assertGreater(
                    cb_a.held_edit_lock_gen,
                    gen_before_lock,
                    "MUST-4 / Helium M2：<= 16 MiB 获取编辑锁经 _sync_cb_from_reader 必须递增 held_edit_lock_gen 防 fd 复用 ABA",
                )
                gen_while_locked = cb_a.held_edit_lock_gen
                # 持锁期文件增长跨过 16 MiB
                filler = "z" * 64_000
                prev_uid = "m4-a1"
                with log_a.open("a", encoding="utf-8") as fh:
                    for i in range(266):
                        au = f"m4-big-{i}"
                        fh.write(json.dumps(make_assistant_row(au, filler, parent_uuid=prev_uid, session_id=sid_a), separators=(",", ":")) + "\n")
                        prev_uid = au
                self.assertGreater(log_a.stat().st_size, mod.STREAM_THRESHOLD_BYTES)
                # 跨线后走 > 16 MiB 分支释放编辑锁
                srv._handle_session_control(
                    3,
                    {
                        "sub_id": "sub-m4a",
                        "session_id": "sess-m4a",
                        "action": {"subtype": "sdk_edit_lock_release", "rewound": False},
                    },
                )
                self.assertEqual(cb_a.active_cross_step_txns, 0, "MUST-4：持锁跨过 16 MiB 后释放绝不可泄漏 active_cross_step_txns")
                self.assertFalse(cb_a.edit_lock_txn_counted)
                self.assertGreater(cb_a.held_edit_lock_gen, gen_while_locked)
                # 再验 <= 16 MiB 路径连续 acquire -> release -> acquire 每次都单调递增 held_edit_lock_gen
                log_a.write_text(
                    json.dumps(make_user_row("m4-u1", "hello", session_id=sid_a, cwd=str(root)))
                    + "\n"
                    + json.dumps(make_assistant_row("m4-a1", "reply", parent_uuid="m4-u1", session_id=sid_a))
                    + "\n",
                    encoding="utf-8",
                )
                gen_s0 = cb_a.held_edit_lock_gen
                srv._handle_session_control(
                    30,
                    {"sub_id": "sub-m4a", "session_id": "sess-m4a", "action": {"subtype": "sdk_edit_lock_acquire", "history_head": "m4-a1"}},
                )
                gen_s1 = cb_a.held_edit_lock_gen
                self.assertGreater(gen_s1, gen_s0)
                srv._handle_session_control(
                    31,
                    {"sub_id": "sub-m4a", "session_id": "sess-m4a", "action": {"subtype": "sdk_edit_lock_release", "rewound": False}},
                )
                gen_s2 = cb_a.held_edit_lock_gen
                self.assertGreater(gen_s2, gen_s1, "MUST-4 / Helium M2：<= 16 MiB 释放锁必须递增 held_edit_lock_gen 彻底阻断 fd 复用 ABA")

                # 回落 <= 16 MiB 且有并发 sdk_prepare 时，幂等重复 sdk_edit_lock_release 不得误扣 sdk_prepare 计数
                log_a.write_text(
                    json.dumps(make_user_row("m4-u1", "hello", session_id=sid_a, cwd=str(root))) + "\n",
                    encoding="utf-8",
                )
                srv._handle_session_control(
                    4,
                    {
                        "sub_id": "sub-m4a",
                        "session_id": "sess-m4a",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "cid-conc",
                            "uuid": str(uuid.uuid4()),
                            "content": [{"type": "text", "text": "concurrent"}],
                        },
                    },
                )
                self.assertEqual(cb_a.active_cross_step_txns, 1)
                srv._handle_session_control(
                    5,
                    {
                        "sub_id": "sub-m4a",
                        "session_id": "sess-m4a",
                        "action": {"subtype": "sdk_edit_lock_release", "rewound": False},
                    },
                )
                self.assertEqual(
                    cb_a.active_cross_step_txns,
                    1,
                    "MUST-4：幂等重复 sdk_edit_lock_release 绝不可误扣并发 sdk_prepare 事务计数",
                )
                srv._writer.close()
            finally:
                srv._inotify.close()
                srv._bulkhead2.shutdown(wait=False)
                srv._bulkhead3.shutdown(wait=False)
        finally:
            os.close(w_fd)
            os.close(r_fd)

        # Part B：<= 16 MiB 初始化后文件跨线涨超 16 MiB，未先跑 _parse_watch_once（streaming_large == False）
        #         直接发 sdk_signal(compacting=True) -> sdk_signal(compacting=False) -> 5s 超时收敛，
        #         必须完成大文件基线交接、拿到真实 compaction_anchor，且退出后 native_status 不为空 {}！
        sid_b = str(uuid.uuid4())
        log_b = proj_dir / f"{sid_b}.jsonl"
        log_b.write_text(
            json.dumps(make_user_row("m4b-u1", "start", session_id=sid_b, cwd=str(root))) + "\n",
            encoding="utf-8",
        )
        sidecar = self._start_sidecar({"CLAUDE_CONFIG_DIR": str(root)})
        w_b = sidecar.rpc(
            "watch_session",
            session_id="sess-m4b",
            native_id=sid_b,
            cli="unused",
            transcript_path=str(log_b),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_b["ok"])
        sub_b = w_b["result"]["subId"]
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=sub_b,
                session_id="sess-m4b",
                action={
                    "subtype": "initialize",
                    "catalog": {"commands": [{"name": "compact"}], "models": [], "permissionModes": []},
                },
            )["ok"]
        )
        sidecar.recv_event(sub_b, timeout=10.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        # 迅速写超 16 MiB 并立刻在 40ms inotify 微批前发送 sdk_signal(compacting=True)
        prev_b = "m4b-u1"
        with log_b.open("a", encoding="utf-8") as fh:
            for i in range(266):
                au = f"m4b-a-{i}"
                fh.write(json.dumps(make_assistant_row(au, filler, parent_uuid=prev_b, session_id=sid_b), separators=(",", ":")) + "\n")
                prev_b = au
            fh.flush()
        sig_on = sidecar.rpc(
            "session_control",
            sub_id=sub_b,
            session_id="sess-m4b",
            action={"subtype": "sdk_signal", "compacting": True},
        )
        self.assertTrue(sig_on["ok"], f"跨 16 MiB 直接 sdk_signal(True) 失败: {sig_on}")
        _, comp_started = sidecar.recv_event(
            sub_b,
            timeout=30.0,
            predicate=lambda f: f.get("event_type") == "shared_compaction_started",
        )
        self.assertEqual(
            comp_started["payload"]["event"].get("afterUuid"),
            prev_b,
            f"MUST-4：跨 16 MiB 未先 _parse_watch_once 直接 sdk_signal 必须先交接拿到真实 compaction_anchor，实得: {comp_started}",
        )
        sig_off = sidecar.rpc(
            "session_control",
            sub_id=sub_b,
            session_id="sess-m4b",
            action={"subtype": "sdk_signal", "compacting": False},
        )
        self.assertTrue(sig_off["ok"])
        # 等待 5s 兜底收敛推送，断言 native_status 保留真实字段结构（绝不是 {}）
        _, settled = sidecar.recv_event(
            sub_b,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_delta"
            and (f.get("payload", {}).get("tail_meta", {}).get("native_control") or {})
            .get("compaction", {})
            .get("state")
            != "running",
        )
        ns = settled["payload"]["tail_meta"].get("native_status")
        self.assertIsInstance(ns, dict)
        self.assertGreater(len(ns), 0, f"MUST-4：退出 compacting 后 native_status 绝不可为空对象 {{}}，实得: {ns}")
        self.assertEqual(ns.get("tempo"), "idle", f"MUST-4：退出 compacting 后 native_status 应恢复真实空闲结构，实得: {ns}")
        self.assertIn("sessionAlive", ns)

        # Part C：未先 _parse_watch_once 跨 16 MiB 直接触发 sdk_command(compact) 也必须立刻完成大文件基线交接
        sid_c = str(uuid.uuid4())
        log_c = proj_dir / f"{sid_c}.jsonl"
        log_c.write_text(
            json.dumps(make_user_row("m4c-u1", "start", session_id=sid_c, cwd=str(root))) + "\n",
            encoding="utf-8",
        )
        w_c = sidecar.rpc(
            "watch_session",
            session_id="sess-m4c",
            native_id=sid_c,
            cli="unused",
            transcript_path=str(log_c),
            last_committed_offset=0,
            last_inode=0,
        )
        self.assertTrue(w_c["ok"])
        sub_c = w_c["result"]["subId"]
        self.assertTrue(
            sidecar.rpc(
                "session_control",
                sub_id=sub_c,
                session_id="sess-m4c",
                action={
                    "subtype": "initialize",
                    "catalog": {"commands": [{"name": "compact"}], "models": [], "permissionModes": []},
                },
            )["ok"]
        )
        sidecar.recv_event(sub_c, timeout=10.0, predicate=lambda f: f["event_type"] == "shared_snapshot")
        prev_c = "m4c-u1"
        with log_c.open("a", encoding="utf-8") as fh:
            for i in range(266):
                au = f"m4c-a-{i}"
                fh.write(json.dumps(make_assistant_row(au, filler, parent_uuid=prev_c, session_id=sid_c), separators=(",", ":")) + "\n")
                prev_c = au
            fh.flush()
        cmd_res = sidecar.rpc(
            "session_control",
            sub_id=sub_c,
            session_id="sess-m4c",
            action={"subtype": "sdk_command", "id": "cmd-m4c-1", "name": "compact", "argument": ""},
        )
        self.assertTrue(cmd_res["ok"], f"MUST-4：跨 16 MiB 直接 sdk_command(compact) 失败: {cmd_res}")
        # sdk_command 交接时会先发一份包含最新消息的 shared_snapshot，再发 shared_native_command_intent
        _, cmd_snap = sidecar.recv_event(
            sub_c,
            timeout=30.0,
            predicate=lambda f: f.get("event_type") == "shared_snapshot"
            and (f.get("payload") or {}).get("history_head") == prev_c,
        )
        self.assertEqual(cmd_snap["payload"].get("history_head"), prev_c)
        _, cmd_intent = sidecar.recv_event(
            sub_c,
            timeout=10.0,
            predicate=lambda f: f.get("event_type") == "shared_native_command_intent",
        )
        self.assertEqual((cmd_intent["payload"].get("native_control") or {}).get("compaction", {}).get("state"), "pending")

    def test_18_r2_must1_oversized_shared_delta_sets_degraded_barrier_and_recovers(self):
        """R2-MUST-1：<= 16 MiB 与 > 16 MiB（含 _emit_large_meta_delta、_parse_large_watch_append、_handle_session_control）
        在 shared_delta 超出 max_frame_bytes 被降级为 shared_frame_too_large 时，必须立刻置位
        snapshot_oversized_degraded=True、baseline_sent=False、emitted_offset=0，阻断断层 shared_delta，
        并在文件截断/缩小后自动下发合法 shared_snapshot 恢复同步。"""
        import importlib.util

        root = self._tempdir()
        proj_dir = root / "projects" / "r2-must1-delta"
        proj_dir.mkdir(parents=True)

        spec = importlib.util.spec_from_file_location("sidecar_r2_must1_mod", str(SIDECAR_PY_PATH))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        c_spec = importlib.util.spec_from_file_location("claude_shared_r2_must1_mod", str(CLAUDE_SHARED_PY_PATH))
        c_mod = importlib.util.module_from_spec(c_spec)
        c_spec.loader.exec_module(c_mod)

        def _drain_pipe_frames(read_fd: int):
            os.set_blocking(read_fd, False)
            chunks = []
            while True:
                try:
                    data = os.read(read_fd, 65536)
                    if not data:
                        break
                    chunks.append(data)
                except BlockingIOError:
                    break
            raw = b"".join(chunks)
            return [json.loads(line) for line in raw.splitlines() if line.strip()]

        # Part A：<= 16 MiB 路径 _parse_watch_once 发出超限 shared_delta -> 锁存降级屏障 -> 纯追加零断层 delta -> 截断自动恢复
        sid_small = str(uuid.uuid4())
        log_small = proj_dir / f"{sid_small}.jsonl"
        log_small.write_text(
            json.dumps(make_user_row("r2s-u0", "hello", session_id=sid_small, cwd=str(root))) + "\n",
            encoding="utf-8",
        )
        r_fd, w_fd = os.pipe()
        try:
            srv = mod.SidecarServer(r_fd, w_fd, b"", c_mod, None, {"CLAUDE_CONFIG_DIR": str(root)}, {}, str(root))
            try:
                srv._writer.close()
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                cb = mod.SessionControlBlock("sub-r2s", "sess-r2s", sid_small, "unused", str(log_small), 0, 0)
                srv._control_blocks["sub-r2s"] = cb
                srv._handle_session_control(
                    1,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "initialize", "catalog": {"commands": [], "models": [], "permissionModes": []}},
                    },
                )
                srv._parse_watch_once(cb, force_snapshot=True)
                self.assertTrue(cb.baseline_sent)
                self.assertFalse(cb.snapshot_oversized_degraded)
                self.assertGreater(cb.emitted_offset, 0)

                # 追加一条 16 KiB > 12 KiB 的单条消息，触发 <= 16 MiB 路径 shared_delta 超限降级
                with log_small.open("a", encoding="utf-8") as fh:
                    fh.write(
                        json.dumps(
                            make_assistant_row("r2s-a-big", "X" * 16_384, parent_uuid="r2s-u0", session_id=sid_small),
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
                srv._parse_watch_once(cb, force_snapshot=False)
                self.assertTrue(
                    cb.snapshot_oversized_degraded,
                    "R2-MUST-1：<= 16 MiB shared_delta 超限时必须立刻置位 cb.snapshot_oversized_degraded=True",
                )
                self.assertFalse(cb.baseline_sent, "R2-MUST-1：shared_delta 超限时必须复位 cb.baseline_sent=False")
                self.assertEqual(cb.emitted_offset, 0, "R2-MUST-1：shared_delta 超限时绝不可推进 cb.emitted_offset")

                # 清空前序帧后再追加正常小消息：绝不可再发出任何断层 shared_delta
                srv._writer.close()
                frames_before_small = _drain_pipe_frames(r_fd)
                self.assertTrue(
                    any(f.get("event_type") == "shared_frame_too_large" for f in frames_before_small),
                    f"超限 shared_delta 必须转为 shared_frame_too_large: {frames_before_small}",
                )
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                with log_small.open("a", encoding="utf-8") as fh:
                    fh.write(
                        json.dumps(
                            make_assistant_row("r2s-a-small", "tiny", parent_uuid="r2s-a-big", session_id=sid_small),
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
                srv._parse_watch_once(cb, force_snapshot=False)
                expected_degraded_offset = log_small.stat().st_size
                self.assertEqual(cb.last_offset, expected_degraded_offset)
                # Helium F1 / F1-R1 / R3-F1-2：<= 16 MiB 处于超限降级态且纯追加推进水位后：
                # 1) 不读盘控制动作（sdk_configured_mode、sdk_edit_lock_release(rewound=False)、EINVAL 早退 sdk_prepare）
                #    以及 sdk_signal/sdk_abandon 命中缓存时均绝不倒退 cb.last_offset；
                # 2) LRU 驱逐后再次调用不读盘动作与 sdk_signal/sdk_delivered 绝不把 cb.last_offset 抹零为 0，
                #    且空 reader 不污染 LRU，同时真实 pending 的 sdk_abandon/sdk_delivered 正常生效！
                srv._handle_session_control(
                    20,
                    {"sub_id": "sub-r2s", "session_id": "sess-r2s", "action": {"subtype": "sdk_configured_mode"}},
                )
                self.assertEqual(
                    cb.last_offset,
                    expected_degraded_offset,
                    "R3-F1-2：降级期缓存命中态 sdk_configured_mode 绝不可倒退 cb.last_offset",
                )
                srv._handle_session_control(
                    21,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "sdk_edit_lock_release", "rewound": False},
                    },
                )
                self.assertEqual(
                    cb.last_offset,
                    expected_degraded_offset,
                    "R3-F1-2：降级期缓存命中态 sdk_edit_lock_release(rewound=False) 绝不可倒退 cb.last_offset",
                )
                srv._handle_session_control(
                    22,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "c-bad",
                            "uuid": str(uuid.uuid4()),
                            "content": "invalid-not-list",
                        },
                    },
                )
                self.assertEqual(
                    cb.last_offset,
                    expected_degraded_offset,
                    "R3-F1-2：降级期缓存命中态 EINVAL 早退 sdk_prepare 绝不可倒退 cb.last_offset",
                )
                uid_ab = str(uuid.uuid4())
                uid_del = str(uuid.uuid4())
                srv._handle_session_control(
                    23,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "c-ab",
                            "uuid": uid_ab,
                            "content": [{"type": "text", "text": "to abandon"}],
                        },
                    },
                )
                srv._handle_session_control(
                    24,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "c-del",
                            "uuid": uid_del,
                            "content": [{"type": "text", "text": "to deliver"}],
                        },
                    },
                )
                self.assertEqual(len(cb.pending), 2)
                srv._handle_session_control(
                    2,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "sdk_signal", "compacting": False},
                    },
                )
                self.assertEqual(
                    cb.last_offset,
                    expected_degraded_offset,
                    "F1-R1：降级期缓存命中态 sdk_signal 绝不可倒退 cb.last_offset",
                )
                srv._handle_session_control(
                    3,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "sdk_abandon", "uuid": uid_ab},
                    },
                )
                self.assertEqual(
                    [p.get("_nativeUuid") for p in cb.pending],
                    [uid_del],
                    "F1-R1：降级期 sdk_abandon 必须真实移除目标 pending 意图",
                )
                self.assertEqual(cb.last_offset, expected_degraded_offset)
                # 模拟 LRU 驱逐后再发不读盘动作 + sdk_signal + 真实 sdk_delivered，确认 cb.last_offset 绝不归 0 且空 reader 不入缓存
                srv._transcript_cache.remove("watch:sub-r2s")
                srv._handle_session_control(
                    25,
                    {"sub_id": "sub-r2s", "session_id": "sess-r2s", "action": {"subtype": "sdk_configured_mode"}},
                )
                self.assertEqual(cb.last_offset, expected_degraded_offset, "R3-F1-2：LRU 驱逐后 sdk_configured_mode 绝不抹零水位")
                self.assertIsNone(
                    srv._transcript_cache.get("watch:sub-r2s"),
                    "R3-F1-2：LRU 驱逐后未读盘动作的新建空 reader 不得写入 LRU 缓存",
                )
                srv._handle_session_control(
                    4,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "sdk_signal", "compacting": False},
                    },
                )
                self.assertEqual(
                    cb.last_offset,
                    expected_degraded_offset,
                    "F1-R1：LRU 驱逐后降级期 sdk_signal 绝不可把 cb.last_offset 抹零为 0",
                )
                self.assertIsNone(
                    srv._transcript_cache.get("watch:sub-r2s"),
                    "F1-R1：suppress_oversized_poll 下新建的未读盘空 reader 不得写入 LRU 缓存",
                )
                srv._handle_session_control(
                    5,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {"subtype": "sdk_delivered", "uuid": uid_del},
                    },
                )
                self.assertEqual(cb.last_offset, expected_degraded_offset)
                self.assertTrue(
                    cb.pending[0].get("deliveryConfirmed") is True,
                    f"R3-F1-2：LRU 驱逐后降级期 sdk_delivered 必须把对应 pending 标为 deliveryConfirmed=True: {cb.pending}",
                )
                self.assertIsNone(srv._transcript_cache.get("watch:sub-r2s"))
                srv._writer.close()
                frames_during_degraded = _drain_pipe_frames(r_fd)
                resp_map = {f.get("id"): f for f in frames_during_degraded if f.get("frame") == "response"}
                for rid in (20, 21, 23, 24, 2, 3, 25, 4, 5):
                    self.assertTrue((resp_map.get(rid) or {}).get("ok"), f"F1-R1/R3-F1-2：降级控制响应 id={rid} 必须 ok=True: {resp_map}")
                self.assertFalse((resp_map.get(22) or {}).get("ok"), "EINVAL sdk_prepare 必须返回 ok=False")
                self.assertEqual(
                    [
                        f.get("event_type")
                        for f in frames_during_degraded
                        if f.get("frame") == "event" and f.get("event_type") != "shared_delivery_intent"
                    ],
                    [],
                    f"R2-MUST-1 / Helium F1：shared_delta 降级后绝不可再发断层 delta 或重复 shared_frame_too_large，实得: {frames_during_degraded}",
                )

                # R3-F1-1 & F1-R2（场景 1）：同 inode 原地截断后，在 40ms _parse_watch_once 前先插队 sdk_prepare，
                # 绝不可吞噬结构变化恢复信号，随后 _parse_watch_once 必须自动发出合法 shared_snapshot！
                ino_before_trunc = log_small.stat().st_ino
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                with log_small.open("w", encoding="utf-8") as fh:
                    fh.write(json.dumps(make_user_row("r2s-recovered", "back to normal", session_id=sid_small, cwd=str(root))) + "\n")
                self.assertEqual(log_small.stat().st_ino, ino_before_trunc, "原地 open('w') 应保持同 inode 覆盖真实截断场景")
                uid_after_trunc = str(uuid.uuid4())
                srv._handle_session_control(
                    26,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {
                            "subtype": "sdk_prepare",
                            "client_id": "c-post-trunc",
                            "uuid": uid_after_trunc,
                            "content": [{"type": "text", "text": "send right after truncate"}],
                        },
                    },
                )
                self.assertFalse(
                    cb.snapshot_oversized_degraded,
                    "R3-F1-1 / F1-R2：截断后插队 sdk_prepare 必须清除 snapshot_oversized_degraded，绝不可吞噬恢复信号",
                )
                self.assertFalse(cb.baseline_sent)
                srv._parse_watch_once(cb, force_snapshot=False)
                self.assertFalse(cb.snapshot_oversized_degraded, "截断恢复后必须保持 snapshot_oversized_degraded=False")
                self.assertTrue(cb.baseline_sent)
                self.assertGreater(cb.emitted_offset, 0)
                srv._writer.close()
                frames_recovered = _drain_pipe_frames(r_fd)
                self.assertTrue(
                    any(
                        f.get("event_type") == "shared_snapshot"
                        and any(m.get("uuid") == "r2s-recovered" for m in (f.get("payload") or {}).get("messages", []))
                        for f in frames_recovered
                    ),
                    f"截断缩小后插队 sdk_prepare 仍必须自动发出合法 shared_snapshot 恢复同步: {frames_recovered}",
                )

                # R3-F1-1（场景 2）：<= 16 MiB 降级态下 append-only 编辑回退 sdk_edit_lock_release(rewound=True, emit_snapshot=False)
                # 经 cut_before 裁掉超限分支（文件尺寸不缩小）后，必须清除降级屏障并自动恢复合法 shared_snapshot！
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                with log_small.open("a", encoding="utf-8") as fh:
                    fh.write(
                        json.dumps(
                            make_assistant_row("r2s-a-big2", "W" * 16_384, parent_uuid="r2s-recovered", session_id=sid_small),
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
                srv._parse_watch_once(cb, force_snapshot=False)
                self.assertTrue(cb.snapshot_oversized_degraded, "二次超限必须再次进入降级态")
                srv._writer.close()
                _drain_pipe_frames(r_fd)
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                srv._handle_session_control(
                    27,
                    {
                        "sub_id": "sub-r2s",
                        "session_id": "sess-r2s",
                        "action": {
                            "subtype": "sdk_edit_lock_release",
                            "rewound": True,
                            "emit_snapshot": False,
                            "target": "r2s-a-big2",
                        },
                    },
                )
                self.assertFalse(
                    cb.snapshot_oversized_degraded,
                    "R3-F1-1：<= 16 MiB 原地编辑回退 sdk_edit_lock_release(rewound=True, emit_snapshot=False) 必须清除降级屏障",
                )
                self.assertFalse(cb.baseline_sent)
                self.assertEqual(cb.cut_before, "r2s-a-big2")
                srv._parse_watch_once(cb, force_snapshot=False)
                self.assertFalse(cb.snapshot_oversized_degraded)
                self.assertTrue(cb.baseline_sent)
                srv._writer.close()
                frames_rewound = _drain_pipe_frames(r_fd)
                self.assertTrue(
                    any(
                        f.get("event_type") == "shared_snapshot"
                        and [m.get("uuid") for m in (f.get("payload") or {}).get("messages", [])] == ["r2s-recovered"]
                        for f in frames_rewound
                    ),
                    f"R3-F1-1：append-only cut_before 回退裁掉超限消息后必须自动发出合法 shared_snapshot 恢复同步: {frames_rewound}",
                )

                # Part B：> 16 MiB 路径 _parse_large_watch_append 与 _emit_large_meta_delta 发出超限 shared_delta
                srv._writer = mod.FrameWriter(w_fd, max_frame_bytes=12 * 1024)
                sid_lg = str(uuid.uuid4())
                log_lg = proj_dir / f"{sid_lg}.jsonl"
                log_lg.write_text(
                    json.dumps(make_user_row("r2l-u0", "seed", session_id=sid_lg, cwd=str(root))) + "\n",
                    encoding="utf-8",
                )
                st0 = log_lg.stat()
                cb_lg = mod.SessionControlBlock("sub-r2l", "sess-r2l", sid_lg, "unused", str(log_lg), st0.st_size, st0.st_ino)
                cb_lg.st_dev = st0.st_dev
                cb_lg.st_ino = st0.st_ino
                cb_lg.last_offset = st0.st_size
                cb_lg.emitted_offset = st0.st_size
                cb_lg.last_mtime_ns = st0.st_mtime_ns
                cb_lg.initialized = True
                cb_lg.baseline_sent = True
                cb_lg.streaming_large = True
                cb_lg.large_history_head = "r2l-u0"
                cb_lg.large_seen_tail_uuids["r2l-u0"] = True
                # B1: _parse_large_watch_append 追加 16 KiB > 12 KiB 超限行
                with log_lg.open("a", encoding="utf-8") as fh:
                    fh.write(
                        json.dumps(
                            make_assistant_row("r2l-a-big", "Y" * 16_384, parent_uuid="r2l-u0", session_id=sid_lg),
                            separators=(",", ":"),
                        )
                        + "\n"
                    )
                srv._parse_large_watch_append(cb_lg, log_lg, log_lg.stat())
                self.assertTrue(
                    cb_lg.snapshot_oversized_degraded,
                    "R2-MUST-1：_parse_large_watch_append shared_delta 超限时必须立刻置位 snapshot_oversized_degraded=True",
                )
                self.assertFalse(cb_lg.baseline_sent)
                self.assertEqual(
                    cb_lg.emitted_offset,
                    0,
                    "R2-MUST-1：_parse_large_watch_append 超限时绝不可保留提前推进的 emitted_offset",
                )

                # B2: _emit_large_meta_delta 发出 > 12 KiB 超限 0 消息元增量
                cb_lg.snapshot_oversized_degraded = False
                cb_lg.baseline_sent = True
                cb_lg.emitted_offset = 100
                cb_lg.last_offset = 200
                cb_lg.large_tail_meta = {"native_id": sid_lg, "giant_blob": "Z" * 16_384}
                srv._emit_large_meta_delta(cb_lg)
                self.assertTrue(
                    cb_lg.snapshot_oversized_degraded,
                    "R2-MUST-1：_emit_large_meta_delta shared_delta 超限时必须立刻置位 snapshot_oversized_degraded=True",
                )
                self.assertFalse(cb_lg.baseline_sent)
                self.assertEqual(
                    cb_lg.emitted_offset,
                    0,
                    "R2-MUST-1：_emit_large_meta_delta 超限时绝不可提前推进 emitted_offset",
                )

                # B3（R3-F1-1）：> 16 MiB 降级态下 sdk_edit_lock_release(rewound=True, emit_snapshot=False) 也必须对称清除降级屏障
                srv._control_blocks["sub-r2l"] = cb_lg
                prev_threshold = mod.STREAM_THRESHOLD_BYTES
                try:
                    mod.STREAM_THRESHOLD_BYTES = 16
                    srv._handle_session_control(
                        28,
                        {
                            "sub_id": "sub-r2l",
                            "session_id": "sess-r2l",
                            "action": {
                                "subtype": "sdk_edit_lock_release",
                                "rewound": True,
                                "emit_snapshot": False,
                                "target": "r2l-u0",
                            },
                        },
                    )
                finally:
                    mod.STREAM_THRESHOLD_BYTES = prev_threshold
                self.assertFalse(
                    cb_lg.snapshot_oversized_degraded,
                    "R3-F1-1：> 16 MiB sdk_edit_lock_release(rewound=True, emit_snapshot=False) 必须对称清除 snapshot_oversized_degraded",
                )
                self.assertFalse(cb_lg.baseline_sent)
                self.assertEqual(cb_lg.emitted_offset, 0)
                self.assertEqual(cb_lg.cut_before, "r2l-u0")

                # Part C：_handle_session_control 路径 emitted_frames 产出超限 shared_delta（直接验证统一收口函数）
                cb_ctrl = mod.SessionControlBlock("sub-r2c", "sess-r2c", sid_small, "unused", str(log_small), 0, 0)
                cb_ctrl.baseline_sent = True
                cb_ctrl.emitted_offset = 512
                self.assertFalse(srv._record_transcript_emit_result(cb_ctrl, "shared_delta", False, 1024))
                self.assertTrue(cb_ctrl.snapshot_oversized_degraded)
                self.assertFalse(cb_ctrl.baseline_sent)
                self.assertEqual(cb_ctrl.emitted_offset, 0)
                srv._writer.close()
            finally:
                srv._inotify.close()
                srv._bulkhead2.shutdown(wait=False)
                srv._bulkhead3.shutdown(wait=False)
        finally:
            os.close(w_fd)
            os.close(r_fd)

        # Part D（可选顺手加固）：> 16 MiB 离线 claude_read_fast（preserve_compaction_state=False）须将未核销 running 降级为 unknown
        sid_off = str(uuid.uuid4())
        log_off = proj_dir / f"{sid_off}.jsonl"
        log_off.write_text(
            json.dumps(make_user_row("r2o-u0", "hi", session_id=sid_off, cwd=str(root))) + "\n",
            encoding="utf-8",
        )
        out_off = mod._run_stream_read_history_in_grandchild(
            {
                "cli": "unused",
                "native_id": sid_off,
                "transcript_path": str(log_off),
                "preserve_compaction_state": False,
                "request": {
                    "native_control": {
                        "compaction": {"state": "running", "itemId": "op-stale"},
                        "commands": [{"id": "op-stale", "name": "compact", "state": "running", "issuedAt": 1900000000000, "baseline": None}],
                    }
                },
            },
            c_mod,
            {"CLAUDE_CONFIG_DIR": str(root)},
        )
        self.assertTrue(out_off.get("ok"), f"大文件离线快读失败: {out_off}")
        comp_state = ((out_off.get("tail_meta") or {}).get("native_control") or {}).get("compaction", {}).get("state")
        self.assertEqual(
            comp_state,
            "unknown",
            f"顺手加固：> 16 MiB 离线 claude_read_fast 未核销 running 必须对齐 <= 16 MiB 降级为 unknown，实得: {comp_state}",
        )


SUITE_MAP = {
    "scale_to_zero": [
        "WslSidecarTests.test_07_draining_cross_step_txn_sdk_prepare_to_sdk_delivered_no_tear",
        "WslSidecarTests.test_09_shutdown_eof_and_pollhup_2s_self_destruct",
        "WslSidecarTests.test_10_fifo_frame_order_and_nonempty_shutdown_no_typeerror",
        "WslSidecarTests.test_11_unwatch_flushes_pending_tail_frame_before_response",
    ],
    "bulkhead_zygote": [
        "WslSidecarTests.test_01_fd34_isolation_and_stdout_pollution_defense",
        "WslSidecarTests.test_02_zygote_100_concurrent_forks_zero_deadlock_and_fault_isolation",
        "WslSidecarTests.test_03_bulkhead_45mib_large_session_small_session_p95_under_50ms",
        "WslSidecarTests.test_12_session_control_rejects_mismatched_session_id_and_fast_read_concurrent_lock",
        "WslSidecarTests.test_15_must1_oversized_frame_isolated_without_breaking_shared_fd4",
        "WslSidecarTests.test_18_r2_must1_oversized_shared_delta_sets_degraded_barrier_and_recovers",
    ],
    "memory_inotify": [
        "WslSidecarTests.test_04_bounded_working_set_30x10mib_lru_flock_survival_and_single_inotify_fd",
        "WslSidecarTests.test_05_incremental_shared_delta_and_snapshot_fallback_truncate_replace_rewind",
        "WslSidecarTests.test_06_v9fs_stat_fallback_and_inotify_overflow_reconcile",
        "WslSidecarTests.test_13_inotify_fallback_upgrade_preserves_initial_dirty_and_login_env_config_dir",
        "WslSidecarTests.test_14_sdk_rewind_preserves_cut_before_across_rebuild",
        "WslSidecarTests.test_16_must3_lru_rebuild_never_resurrects_abandoned_pending_or_stale_clients",
        "WslSidecarTests.test_17_must4_cross_16mib_edit_lock_and_direct_signal_command_handoff",
    ],
}


def _run_injected_fault(fault_id: str) -> int:
    """真实源码变异故障注入自检（根治 P-01 / D-14 / R-07）：
    复制生产 sidecar.py 至临时副本并注入真实缺陷，驱动真实 WslSidecarTests 测试方法，
    严格要求真实断言失败（failures > 0 且 errors == 0，杜绝 AttributeError/SyntaxError 假红）。"""
    import shutil

    orig_path = REPO_ROOT / "crates/elves-harness/src/wsl_sidecar/sidecar.py"
    if not orig_path.is_file():
        print("UNMEASURED: 找不到生产 sidecar.py", file=sys.stderr)
        return 2
    source = orig_path.read_text(encoding="utf-8")

    if fault_id == "cache_overflow":
        anchor = "while len(self._entries) > self._max_entries or self._total_bytes > self._max_bytes:"
        if anchor not in source:
            print("UNMEASURED: sidecar.py 缺少 ParsedTranscriptCache 驱逐循环锚点", file=sys.stderr)
            return 2
        mutated = source.replace(anchor, "while False and (len(self._entries) > self._max_entries or self._total_bytes > self._max_bytes):", 1)
        target_test = "WslSidecarTests.test_04_bounded_working_set_30x10mib_lru_flock_survival_and_single_inotify_fd"
    elif fault_id == "control_block_evicted":
        # OPT-046（Neon N-01）：严禁用无前缀子串 "reader._held_edit_lock = None" 匹配，
        # 防止误中早先出现的 "ev_reader._held_edit_lock = None" 制造 "ev_pass" NameError 假红！
        evict_anchor = "                if hasattr(ev_reader, \"_held_edit_lock\"):\n                    ev_reader._held_edit_lock = None"
        detach_anchor = (
            "        new_lock_fd = reader._held_edit_lock\n"
            "        if cb.held_edit_lock_fd != new_lock_fd:\n"
            "            cb.held_edit_lock_fd = new_lock_fd\n"
            "            cb.held_edit_lock_gen += 1\n"
            "        reader._held_edit_lock = None"
        )
        if evict_anchor not in source or detach_anchor not in source:
            print("UNMEASURED: sidecar.py 缺少编辑锁剥离或 LRU 驱逐精确锚点", file=sys.stderr)
            return 2
        # 先替换 LRU 驱逐行，再替换 _sync_cb_from_reader 剥离行，确保两次替换严格各命中 1 次且零 NameError。
        mutated_step1 = source.replace(
            evict_anchor,
            "                if hasattr(ev_reader, \"_held_edit_lock\"):\n                    ev_reader.release_held_edit_lock()  # fault_injected: close flock on LRU eviction",
            1,
        )
        mutated = mutated_step1.replace(
            detach_anchor,
            "        new_lock_fd = reader._held_edit_lock\n"
            "        if cb.held_edit_lock_fd != new_lock_fd:\n"
            "            cb.held_edit_lock_fd = new_lock_fd\n"
            "            cb.held_edit_lock_gen += 1\n"
            "        pass  # fault_injected: keep lock on cached reader",
            1,
        )
        if mutated_step1 == source or mutated == mutated_step1 or "ev_pass" in mutated:
            print("UNMEASURED: control_block_evicted 源码变异未按预期命中精确锚点", file=sys.stderr)
            return 2
        target_test = "WslSidecarTests.test_04_bounded_working_set_30x10mib_lru_flock_survival_and_single_inotify_fd"
    elif fault_id == "fd_stdout_pollution":
        anchor = "os.dup2(devnull_fd, 1)"
        if anchor not in source:
            print("UNMEASURED: sidecar.py 缺少 fd 1 重绑 /dev/null 锚点", file=sys.stderr)
            return 2
        mutated = source.replace(anchor, "pass  # fault_injected: fd 1 not rebound", 1)
        target_test = "WslSidecarTests.test_01_fd34_isolation_and_stdout_pollution_defense"
    else:
        print(f"UNMEASURED: 未知故障注入项 {fault_id!r}", file=sys.stderr)
        return 2

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"elves-opt046-fault-{fault_id}-", dir="/tmp"))
    try:
        mutated_path = tmp_dir / "sidecar_mutated.py"
        mutated_path.write_text(mutated, encoding="utf-8")
        global SIDECAR_PY_PATH
        prev_path = SIDECAR_PY_PATH
        SIDECAR_PY_PATH = mutated_path
        try:
            suite = unittest.defaultTestLoader.loadTestsFromName(target_test, module=sys.modules[__name__])
            if suite.countTestCases() == 0:
                print(f"UNMEASURED: 未找到目标测试 {target_test}", file=sys.stderr)
                return 2
            runner = unittest.TextTestRunner(verbosity=2)
            result = runner.run(suite)
        finally:
            SIDECAR_PY_PATH = prev_path
        if result.testsRun == 0:
            print(f"UNMEASURED: 目标测试 {target_test} 执行 0 项", file=sys.stderr)
            return 2
        if len(result.failures) > 0 and len(result.errors) == 0:
            fail_text = "\n".join(tb for _, tb in result.failures)
            if any(bad in fail_text for bad in ("AttributeError", "NameError", "SyntaxError", "is not defined")):
                print(f"FAKE_RED_CRASH_IN_FAILURE({fault_id}): {fail_text[-240:]}", file=sys.stderr)
                return 2
            if fault_id == "control_block_evicted" and "flock" not in fail_text:
                print(f"UNEXPECTED_ASSERTION({fault_id}): 未命中 flock 存活断言: {fail_text[-240:]}", file=sys.stderr)
                return 2
            print(
                f"FAULT_VERIFIED_REAL_TEST_FAILED({fault_id}): target={target_test}, failures={len(result.failures)}, errors=0",
                file=sys.stderr,
            )
            return 1
        if len(result.errors) > 0 and fault_id == "fd_stdout_pollution":
            # fd 1 污染会导致 JSON 协议帧损坏引发读取/解析错误，也属于真实变红（前提不是语法/属性错）
            err_text = "\n".join(tb for _, tb in result.errors)
            if not any(bad in err_text for bad in ("AttributeError", "NameError", "SyntaxError")):
                print(
                    f"FAULT_VERIFIED_REAL_TEST_FAILED({fault_id}): target={target_test}, failures={len(result.failures)}, errors={len(result.errors)}",
                    file=sys.stderr,
                )
                return 1
        if result.wasSuccessful():
            print(f"FAIL_TO_CATCH({fault_id}): 注入真实故障后 {target_test} 竟然通过（假绿）！", file=sys.stderr)
            return 0
        print(f"UNEXPECTED_FAULT_ERROR({fault_id}): errors={len(result.errors)}, failures={len(result.failures)}", file=sys.stderr)
        return 2
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def main() -> int:
    loader = unittest.defaultTestLoader
    argv = sys.argv[1:]
    suite_name = None
    fault_id = None
    names = []
    i = 0
    while i < len(argv):
        if argv[i] == "--suite" and i + 1 < len(argv):
            suite_name = argv[i + 1]
            i += 2
        elif argv[i] == "--inject-fault" and i + 1 < len(argv):
            fault_id = argv[i + 1]
            i += 2
        elif not argv[i].startswith("-"):
            names.append(argv[i])
            i += 1
        else:
            i += 1

    if fault_id is not None:
        return _run_injected_fault(fault_id)

    if not SIDECAR_PY_PATH.is_file():
        print(f"UNMEASURED: 未找到生产 sidecar.py（{SIDECAR_PY_PATH}），拒绝假绿", file=sys.stderr)
        return 2

    if suite_name is not None:
        if suite_name not in SUITE_MAP:
            print(f"UNMEASURED: 未知测试分组 {suite_name!r}", file=sys.stderr)
            return 2
        names = SUITE_MAP[suite_name]

    if names:
        suite = loader.loadTestsFromNames(names, module=sys.modules[__name__])
    else:
        suite = loader.loadTestsFromTestCase(WslSidecarTests)
    if suite.countTestCases() == 0:
        print("UNMEASURED: 0 tests discovered", file=sys.stderr)
        return 2
    runner = unittest.TextTestRunner(verbosity=2)
    result = runner.run(suite)
    if result.testsRun == 0:
        print("UNMEASURED: 0 tests executed", file=sys.stderr)
        return 2
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
