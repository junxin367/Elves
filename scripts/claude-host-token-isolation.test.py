#!/usr/bin/env python3
"""OPT-046 阶段 1（1-a1 / A1-3）：验证 claude_sdk/host.py::start_host 剥离 ELVES_WSL_TOKEN。

覆盖场景：
1. start_host 派生独立 setsid 守护进程 host.py --serve 时，必须显式传递剥离了 ELVES_WSL_TOKEN 的 env，
   同时保留其他业务环境变量且不破坏父连接进程自身的 os.environ["ELVES_WSL_TOKEN"]；
2. 真实经 host.start_host 启动的 --serve 守护子进程环境中不含 ELVES_WSL_TOKEN（Linux 下同步校验
   /proc/<pid>/environ），当承载 start_host 的短期 worker 触发 Stage 2/3 Token 清理时，worker 被精准终止，
   而 --serve 守护进程 100% 存活；
3. Host.start_cli() 同样不会将意外残留的 ELVES_WSL_TOKEN 透传给原生 claude CLI（纵深防御）。
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

TOKEN_ENV = "ELVES_WSL_TOKEN"
REPO_ROOT = Path(__file__).resolve().parent.parent
HOST_PY_PATH = (
    REPO_ROOT / "crates" / "elves-harness" / "src" / "claude_sdk" / "host.py"
)


def _load_host_module():
    if os.name != "posix" and "fcntl" not in sys.modules:
        sys.modules["fcntl"] = types.SimpleNamespace(
            flock=lambda *_args, **_kwargs: None,
            LOCK_EX=2,
            LOCK_NB=4,
        )
    spec = importlib.util.spec_from_file_location("elves_claude_sdk_host", HOST_PY_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载 {HOST_PY_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _kill_pid(pid: int) -> None:
    if pid <= 0:
        return
    if os.name == "nt":
        import ctypes

        PROCESS_TERMINATE = 0x0001
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_TERMINATE, False, pid)
        if handle:
            try:
                kernel32.TerminateProcess(handle, 1)
            finally:
                kernel32.CloseHandle(handle)
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass


def _wait_for_json_file(path: Path, timeout_s: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if path.is_file():
            try:
                text = path.read_text(encoding="utf-8")
                if text.strip():
                    return json.loads(text)
            except (OSError, ValueError):
                pass
        time.sleep(0.025)
    raise AssertionError(f"等待探针输出文件超时：{path}")


class ClaudeHostTokenIsolationTests(unittest.TestCase):
    def setUp(self):
        self.host = _load_host_module()
        self.session_id = "11111111-2222-3333-4444-555555555555"

    def test_start_host_explicitly_strips_elves_wsl_token_and_preserves_other_env(self):
        token = "elves-wsl-isolation-unit-001"
        captured = {}

        class FakePopen:
            def __init__(self, argv, **kwargs):
                captured["argv"] = argv
                captured["kwargs"] = kwargs
                self.stdin = io.BytesIO()

        with mock.patch.dict(
            os.environ,
            {TOKEN_ENV: token, "ELVES_TEST_KEEP_VAR": "preserve-ok"},
            clear=False,
        ):
            with mock.patch.object(self.host.subprocess, "Popen", FakePopen):
                self.host.start_host(
                    self.session_id, {"argv": ["claude"], "cwd": "/tmp"}
                )
            self.assertEqual(
                os.environ.get(TOKEN_ENV),
                token,
                "start_host 不得修改父连接进程自身的 os.environ[ELVES_WSL_TOKEN]",
            )

        kwargs = captured.get("kwargs") or {}
        child_env = kwargs.get("env")
        self.assertIsNotNone(
            child_env,
            "start_host 必须向 subprocess.Popen 显式传递剥离后的 env，禁止默认继承父进程环境",
        )
        self.assertNotIn(
            TOKEN_ENV,
            child_env,
            "start_host 派生 host.py --serve 时必须剥离 ELVES_WSL_TOKEN",
        )
        self.assertEqual(
            child_env.get("ELVES_TEST_KEEP_VAR"),
            "preserve-ok",
            "剥离 ELVES_WSL_TOKEN 时必须保留其他业务环境变量",
        )
        self.assertTrue(kwargs.get("start_new_session"))
        self.assertTrue(kwargs.get("close_fds"))

    def test_start_host_real_subprocess_survives_stage23_token_cleanup(self):
        token = "elves-wsl-stage23-isolation-test"
        with tempfile.TemporaryDirectory(prefix="elves-host-token-test-") as tmp:
            tmp_path = Path(tmp)
            serve_probe = tmp_path / "fake_host_serve.py"
            serve_report = tmp_path / "serve_report.json"
            serve_stop = tmp_path / "serve_stop.flag"
            worker_report = tmp_path / "worker_report.json"

            serve_probe.write_text(
                "\n".join(
                    [
                        "import json, os, sys, time",
                        "from pathlib import Path",
                        "spec = json.loads(sys.stdin.readline())",
                        "report_path = Path(spec['report_path'])",
                        "stop_path = Path(spec['stop_path'])",
                        "proc_has_token = None",
                        "proc_env = f'/proc/{os.getpid()}/environ'",
                        "if os.path.exists(proc_env):",
                        "    raw = open(proc_env, 'rb').read()",
                        "    proc_has_token = b'ELVES_WSL_TOKEN=' in raw",
                        "payload = {",
                        "    'pid': os.getpid(),",
                        "    'has_token': 'ELVES_WSL_TOKEN' in os.environ,",
                        "    'token_value': os.environ.get('ELVES_WSL_TOKEN'),",
                        "    'keep_var': os.environ.get('ELVES_KEEP_FOR_SERVE'),",
                        "    'proc_has_token': proc_has_token,",
                        "    'argv': sys.argv[1:],",
                        "}",
                        "tmp_file = report_path.with_suffix('.tmp')",
                        "tmp_file.write_text(json.dumps(payload), encoding='utf-8')",
                        "os.replace(tmp_file, report_path)",
                        "deadline = time.monotonic() + 20.0",
                        "while time.monotonic() < deadline and not stop_path.exists():",
                        "    time.sleep(0.05)",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )

            worker_script = "\n".join(
                [
                    "import json, os, sys, time",
                    "from pathlib import Path",
                    f"report = Path({str(worker_report)!r})",
                    "payload = {'pid': os.getpid(), 'token': os.environ.get('ELVES_WSL_TOKEN')}",
                    "tmp = report.with_suffix('.tmp')",
                    "tmp.write_text(json.dumps(payload), encoding='utf-8')",
                    "os.replace(tmp, report)",
                    "time.sleep(20.0)",
                ]
            )

            worker_proc = None
            serve_pid = 0
            try:
                worker_env = dict(os.environ)
                worker_env[TOKEN_ENV] = token
                worker_proc = subprocess.Popen(
                    [sys.executable, "-c", worker_script],
                    env=worker_env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                worker_info = _wait_for_json_file(worker_report)
                self.assertEqual(worker_info["token"], token)

                with mock.patch.dict(
                    os.environ,
                    {TOKEN_ENV: token, "ELVES_KEEP_FOR_SERVE": "yes"},
                    clear=False,
                ):
                    with mock.patch.object(self.host, "__file__", str(serve_probe)):
                        self.host.start_host(
                            self.session_id,
                            {
                                "report_path": str(serve_report),
                                "stop_path": str(serve_stop),
                            },
                        )

                serve_info = _wait_for_json_file(serve_report)
                serve_pid = int(serve_info["pid"])
                self.assertFalse(
                    serve_info["has_token"],
                    f"host.py --serve 子进程不应继承 {TOKEN_ENV}，实得：{serve_info}",
                )
                self.assertIsNone(serve_info["token_value"])
                self.assertEqual(serve_info["keep_var"], "yes")
                self.assertEqual(
                    serve_info["argv"],
                    ["--serve", "--session", self.session_id],
                )
                if serve_info["proc_has_token"] is not None:
                    self.assertFalse(
                        serve_info["proc_has_token"],
                        f"/proc/{serve_pid}/environ 不得包含 {TOKEN_ENV}",
                    )

                # 模拟 Stage 2/3 按 ELVES_WSL_TOKEN=<token> 扫描并精准终止匹配进程：
                # 仅命中携带该 token 的短期 worker，绝不误杀已剥离 token 的 --serve 守护宿主。
                candidates = [
                    (worker_info["pid"], worker_info.get("token")),
                    (serve_pid, serve_info.get("token_value")),
                ]
                for pid, proc_token in candidates:
                    if proc_token == token:
                        _kill_pid(pid)

                worker_proc.wait(timeout=5)
                self.assertIsNotNone(
                    worker_proc.poll(),
                    "携带该 ELVES_WSL_TOKEN 的对照组短期 worker 应被 Stage 2/3 清理终止",
                )
                time.sleep(0.15)
                self.assertTrue(
                    _pid_is_alive(serve_pid),
                    "触发 Stage 2/3 Token 清理后，host.py --serve 守护进程必须 100% 存活",
                )
            finally:
                serve_stop.write_text("stop", encoding="utf-8")
                if serve_pid:
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and _pid_is_alive(serve_pid):
                        time.sleep(0.05)
                    if _pid_is_alive(serve_pid):
                        _kill_pid(serve_pid)
                if worker_proc is not None and worker_proc.poll() is None:
                    worker_proc.kill()
                    worker_proc.wait(timeout=5)

    def test_host_start_cli_also_strips_elves_wsl_token(self):
        captured = {}

        class FakeCliPopen:
            def __init__(self, argv, **kwargs):
                captured["argv"] = argv
                captured["kwargs"] = kwargs
                self.stdin = io.BytesIO()
                self.stdout = io.BytesIO(b"")
                self.stderr = io.BytesIO(b"")
                self.pid = 42424

        host_obj = self.host.Host(
            self.session_id,
            {"argv": ["/usr/local/bin/claude"], "cwd": "/tmp"},
        )
        with mock.patch.dict(
            os.environ,
            {
                TOKEN_ENV: "elves-wsl-leaked-into-host",
                "CLAUDE_EFFORT": "high",
                "CLAUDECODE": "1",
            },
            clear=False,
        ):
            with mock.patch.object(self.host.subprocess, "Popen", FakeCliPopen):
                with mock.patch.object(self.host.threading, "Thread"):
                    host_obj.start_cli()

        cli_env = captured["kwargs"]["env"]
        self.assertNotIn(TOKEN_ENV, cli_env, "Host.start_cli 不应透传 ELVES_WSL_TOKEN")
        self.assertNotIn("CLAUDECODE", cli_env, "应继续剥离父 Claude 会话环境变量")
        self.assertEqual(cli_env.get("CLAUDE_EFFORT"), "high", "必须保留 CLAUDE_EFFORT")


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(
        ClaudeHostTokenIsolationTests
    )
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.testsRun == 0:
        sys.exit(2)
    sys.exit(0 if result.wasSuccessful() else 1)
