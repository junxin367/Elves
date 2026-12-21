#!/usr/bin/env python3
"""Claude Agent SDK 传输的 WSL 内常驻宿主：让执行中的 Claude 任务不受 Harness 退出和安装影响。

用户要求：退出 Elves 或运行安装程序时，正在执行的会话继续执行，不被打断；没有执行中的会话则一并关闭。
Claude CLI 的 stream-json 模式把标准输入输出绑在启动它的进程上，Harness 一退出管道就断；所以由本脚本
在 WSL 内独立成会话（setsid）持有 CLI，并通过 unix 套接字把同一条 stream-json 通道转交给当前连接的 Harness。

两种运行方式（同一个文件）：
- 连接端（默认）：由 Harness 经 wsl.exe 启动，标准输入输出就是 Harness 的通道。第一行必须是
  {"type":"host_attach","spec":{...}}；宿主不存在就先拉起，然后在标准输入输出与套接字之间透传。
- 宿主（--serve）：持有 CLI 子进程；只接受一个连接，断线后按“有无工作”决定继续或收尾。

宿主不解释对话内容，只跟踪判断“是否有工作”所需的结构化帧，并在 Harness 重新连接时补发仍然有效的状态
（初始化、会话状态、后台任务、尚未回答的审批/问答），CLI 在断线期间卡住的请求不会丢失。
"""
import argparse
import fcntl
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

MAX_LINE = 64 * 1024 * 1024
# 无人连接且没有任何工作时，宿主等待多久再收尾；覆盖 Harness 重启或安装后立刻重新连接的间隙。
IDLE_GRACE = 3.0
# 近期仍有 CLI 输出就视为有工作；老版本 CLI 不发会话状态帧时靠它避免误停。
ACTIVITY_WINDOW = 5.0
# 只剩未回答的审批/问答且无人连接时，最长保留多久；用户长时间不回来就收尾，不无限占用进程。
BLOCKED_LIMIT = 12 * 3600
STOP_TIMEOUT = 30.0
# SIGTERM 之后再给 CLI 这么久自己退出，仍不退才强制结束；Harness 等宿主收尾最多 40 秒（peer.rs 的 GRACEFUL_EXIT），
# STOP_TIMEOUT + KILL_GRACE 必须小于它，否则 Harness 还没等到 CLI 退出就放弃了。
KILL_GRACE = 5.0
# 宿主向 Harness 写数据最多等待多久：Harness 不再读取时据此丢弃连接，不让 CLI 的输出一直被卡住。
# 只限制发送方向；读取方向不能有超时（见 limit_sending）。
CLIENT_SEND_TIMEOUT = 60.0
SESSION_PATTERN = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# 启动原生 Claude CLI 时须剥离的父会话环境变量戳记（共 13 项，保留 CLAUDE_EFFORT；
# CLAUDE_CODE_ENTRYPOINT 仅剥离父进程继承值，让原生 CLI 保持默认 sdk-cli）。
# 同步核对位置：crates/elves-harness/src/claude.rs 与 crates/elves-harness/src/claude_shared.py。
CLAUDE_PARENT_SESSION_ENV_VARS = frozenset({
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_ENTRYPOINT",
})


def _clean_claude_env(base_env=None):
    source = os.environ if base_env is None else base_env
    return {
        key: value
        for key, value in source.items()
        if str(key).upper() not in CLAUDE_PARENT_SESSION_ENV_VARS
    }


def runtime_dir():
    folder = Path(f"/tmp/elves-claude-sdk-{os.getuid()}")
    folder.mkdir(mode=0o700, exist_ok=True)
    info = folder.lstat()
    if folder.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("宿主目录权限不安全")
    return folder


def socket_path(session):
    # 套接字路径有长度上限，用会话 UUID 的前 16 位十六进制即可区分同一用户下的会话。
    return str(runtime_dir() / (session.replace("-", "")[:16] + ".sock"))


def emit(connection, value):
    connection.sendall(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")


def limit_sending(connection):
    """只限制发送方向的等待时间，读取保持阻塞。

    曾经用 connection.settimeout(60) 同时限制了两个方向：Harness 在等用户批准审批、或任务长时间没有输出而
    一直没有写入时，读取 60 秒就超时，被当成断线，宿主丢掉连接；网页随即显示会话空闲、审批请求消失，CLI 却仍在
    等待回答（真实联调里计划确认等待超过一分钟时复现）。发送方向用 SO_SNDTIMEO 限制，对端卡住不读时仍会丢弃连接。"""
    connection.settimeout(None)
    seconds = float(CLIENT_SEND_TIMEOUT)
    connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO,
                          struct.pack("ll", int(seconds), int(seconds % 1 * 1_000_000)))


def _has_configured_claude_env(key, cwd):
    """检查目标 WSL 环境及用户/项目 settings(.local).json 是否已显式配置指定 env 键。"""
    existing = os.environ.get(key)
    if isinstance(existing, str) and existing.strip():
        return True
    config_dir = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude"))
    candidates = [
        config_dir / "settings.json",
        config_dir / "settings.local.json",
    ]
    cwd_path = Path(cwd)
    for directory in (cwd_path, *cwd_path.parents):
        candidates.append(directory / ".claude" / "settings.json")
        candidates.append(directory / ".claude" / "settings.local.json")
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        env_map = data.get("env") if isinstance(data, dict) else None
        if not isinstance(env_map, dict) or key not in env_map:
            continue
        raw = env_map.get(key)
        if raw is not None and str(raw).strip():
            return True
    return False


class Host:
    def __init__(self, session, spec):
        self.session, self.spec = session, spec
        self.write_lock = threading.Lock()
        self.stdin_lock = threading.Lock()
        self.client = None
        self.cli = None
        self.failure = None
        self.stopping = False
        self.stop_at = None
        self.last = {}
        self.started = {}
        self.task_started_at = {}
        # duration_api_ms 在 Claude Code 2.1.337/2.1.341 实测为跨进程会话累计值（--resume 首轮会继承历史累计）。
        # 临时修复方案（2026-12-21）：若启动规格传入上次 result 持久化的 initial_api_duration_ms，则用作首轮差分起点，
        # 并标记 resumed_baseline=True；首轮消费时保留 0 <= delta <= wall 与无排队/无子代理校验，失败则发出拒绝诊断并重置基线。
        # 若后续 CLI 变更累计口径或出现异常速度，可结合 claude.sdk.api_baseline_rejected / from_resumed_baseline 日志移除本初始基线透传。
        argv = spec.get("argv") or []
        initial_api = spec.get("initial_api_duration_ms")
        valid_initial = type(initial_api) is int and 0 <= initial_api <= 9_007_199_254_740_991
        if "--session-id" in argv and "--resume" not in argv:
            self.api_baseline = (-1, 0)
            self.resumed_baseline = False
        elif valid_initial:
            self.api_baseline = (-1, initial_api)
            self.resumed_baseline = True
        else:
            self.api_baseline = None
            self.resumed_baseline = False
        # 生成耗时独立于 CLI 累计 API 时间；在持有原生输出的宿主记录，Harness 断线不会丢失首尾 Token。
        self.generation_current = None
        self.generation_open_messages = 0
        self.generation_timings = {}
        self.requests = {}
        self.state = "idle"
        self.compacting = False
        self.flight = set()
        self.activity = 0.0
        self.detached_at = time.monotonic()
        self.stderr_tail = []
        self.done = threading.Event()

    # ------------------------------------------------------------------ CLI

    def start_cli(self):
        argv, cwd = self.spec.get("argv"), self.spec.get("cwd")
        if not (isinstance(argv, list) and argv and all(isinstance(item, str) for item in argv)
                and isinstance(cwd, str) and cwd.startswith("/")):
            raise RuntimeError("宿主启动参数无效")
        env = _clean_claude_env()
        # 用户要求未显式配置自动压缩阈值时默认按 95% 生效；仅在环境与原生 settings(.local).json 均未配置该键时注入，避免覆盖用户或项目显式值。
        default_env = self.spec.get("default_env") or {}
        if isinstance(default_env, dict):
            for key, value in default_env.items():
                name = str(key)
                if not _has_configured_claude_env(name, cwd):
                    env[name] = str(value)
        extra = self.spec.get("env") or {}
        if isinstance(extra, dict):
            env.update({str(key): str(value) for key, value in extra.items()})
        self.cli = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        threading.Thread(target=self.pump_stdout, daemon=True).start()
        threading.Thread(target=self.pump_stderr, daemon=True).start()

    def write_cli(self, data):
        with self.stdin_lock:
            if self.cli is None or self.cli.stdin is None or self.cli.stdin.closed:
                return False
            try:
                self.cli.stdin.write(data)
                self.cli.stdin.flush()
                return True
            except (OSError, ValueError):
                return False

    def close_cli_input(self):
        with self.stdin_lock:
            if self.cli is not None and self.cli.stdin is not None and not self.cli.stdin.closed:
                try:
                    self.cli.stdin.close()
                except OSError:
                    pass

    def stop(self):
        """优雅收尾：关闭 CLI 标准输入，CLI 完成手头的一轮后自行退出。"""
        if not self.stopping:
            self.stopping = True
            self.stop_at = time.monotonic()
        self.close_cli_input()

    def kill(self):
        """强制收尾：CLI 不响应停止请求时用。不再等它自己收尾，supervise 立刻 SIGTERM，KILL_GRACE 后补 SIGKILL。"""
        deadline = time.monotonic() - STOP_TIMEOUT
        self.stop_at = deadline if self.stop_at is None else min(self.stop_at, deadline)
        self.stopping = True
        self.close_cli_input()

    def pump_stdout(self):
        stream = self.cli.stdout
        while True:
            raw = stream.readline(MAX_LINE + 1)
            if not raw:
                break
            if len(raw) > MAX_LINE:
                self.cli.kill()
                break
            self.activity = time.monotonic()
            try:
                frame = json.loads(raw)
            except ValueError:
                frame = None
            if isinstance(frame, dict):
                self.observe(frame)
            if isinstance(frame, dict) and frame.get("type") == "system" \
                    and frame.get("subtype") in ("task_started", "background_tasks_changed"):
                self.forward_value(frame)
            else:
                self.forward(raw if raw.endswith(b"\n") else raw + b"\n")

    def pump_stderr(self):
        for raw in self.cli.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            self.stderr_tail = (self.stderr_tail + [line])[-40:]
            self.forward_value({"type": "host_stderr", "line": line[:2000]})

    def observe(self, frame):
        kind, sub = frame.get("type"), frame.get("subtype")
        self.observe_generation(frame)
        if kind == "result":
            baseline_receipt, timing_receipt, rejected_receipt = self.api_timing(frame)
            if baseline_receipt:
                self.last["api_baseline"] = baseline_receipt
                self.forward_value(baseline_receipt)
            if timing_receipt:
                # 断开 Harness 不影响原生计时；重连仅补发有身份的数字，不重放 result 中的用户内容。
                self.last["api_timing"] = timing_receipt
                self.forward_value(timing_receipt)
            if rejected_receipt:
                self.forward_value(rejected_receipt)
        elif kind == "system":
            if sub == "init":
                self.last["init"] = frame
            elif sub == "session_state_changed":
                self.state = frame.get("state") or "idle"
                if self.state == "idle":
                    # 会话已空闲，不可能还有命令在进行；清掉可能因缺少终态帧而残留的记录。
                    self.flight.clear()
                self.last["state"] = frame
            elif sub == "status":
                self.compacting = frame.get("status") == "compacting"
                self.last["status"] = frame
            elif sub == "background_tasks_changed" and isinstance(frame.get("tasks"), list):
                # 前台开始事件可以早于首次后台快照；连上新 Harness 时仍补发原始计时基准。
                frame["tasks"] = [
                    {**task, "_elvesTaskStartedAtMs": self.task_started_at[task["task_id"]]}
                    if isinstance(task, dict) and task.get("task_id") in self.task_started_at else task
                    for task in frame["tasks"]]
                self.last["tasks"] = frame
                live = {task.get("task_id") for task in frame.get("tasks") or []
                        if isinstance(task, dict) and task.get("ambient") is not True}
                self.started = {key: value for key, value in self.started.items() if key in live}
            elif sub == "task_started" and isinstance(frame.get("task_id"), str):
                # 用户要求显示执行时间：宿主首次收到原生开始事件时留存基准，重连重放沿用它，
                # 不把 Harness 重连或网页首次打开的时间冒充开始时间；原生字段保持原样。
                task_id = frame["task_id"]
                self.task_started_at.setdefault(task_id, int(time.time() * 1000))
                frame["_elvesTaskStartedAtMs"] = self.task_started_at[task_id]
                self.started[frame["task_id"]] = frame
                # 仅保留有限的前台计时元数据，不把它用于 has_work 或修改原有宿主回收规则。
                while len(self.task_started_at) > 512:
                    oldest = next((key for key in self.task_started_at if key not in self.started), None)
                    if oldest is None:
                        break
                    self.task_started_at.pop(oldest, None)
            elif sub == "task_notification" and frame.get("status") in (
                    "completed", "failed", "stopped", "killed", "cancelled", "canceled"):
                task_id = frame.get("task_id")
                self.started.pop(task_id, None)
                self.task_started_at.pop(task_id, None)
                # 结束事件后即使列表快照尚未到达，重连也不能重放已知结束的任务。
                tasks = self.last.get("tasks")
                if tasks is not None:
                    self.last["tasks"] = {**tasks, "tasks": [
                        task for task in tasks.get("tasks") or []
                        if not isinstance(task, dict) or task.get("task_id") != task_id]}
        elif kind == "command_lifecycle" and isinstance(frame.get("command_uuid"), str):
            if frame.get("state") in ("queued", "started"):
                self.flight.add(frame["command_uuid"])
            else:
                # queued、started 之外的状态都是终态：被打断的命令以 cancelled 结束（CLI 2.1.329 实测），
                # 只认 completed 会让它永远留在“进行中”，宿主就再也不会在空闲时收尾。
                self.flight.discard(frame["command_uuid"])
        elif kind == "control_request" and isinstance(frame.get("request_id"), str) \
                and (frame.get("request") or {}).get("subtype") == "can_use_tool":
            self.requests[frame["request_id"]] = frame
        elif kind == "control_cancel_request":
            self.requests.pop(frame.get("request_id"), None)

    def observe_generation(self, frame):
        if frame.get("parent_tool_use_id") is not None:
            return
        if frame.get("session_id") not in (None, self.session):
            return
        if frame.get("type") == "result":
            self.generation_current = None
            self.generation_open_messages = 0
            return
        if frame.get("type") != "stream_event":
            return
        event = frame.get("event") or {}
        if not isinstance(event, dict):
            return
        kind = event.get("type")
        if kind == "message_start":
            self.generation_open_messages += 1
            message = event.get("message")
            identity = message.get("id") if isinstance(message, dict) else None
            self.generation_current = {"message_id": identity, "first": None, "last": None} \
                if self.generation_open_messages == 1 and isinstance(identity, str) \
                    and 0 < len(identity) <= 256 and identity not in self.generation_timings else None
            return
        current = self.generation_current
        if kind == "message_stop":
            self.generation_open_messages = max(0, self.generation_open_messages - 1)
            self.generation_current = None
        if not current:
            return
        if kind == "content_block_delta":
            delta = event.get("delta") or {}
            if isinstance(delta, dict) and any(isinstance(delta.get(key), str) and delta[key]
                                               for key in ("text", "thinking", "partial_json")):
                now = time.monotonic_ns()
                if current["first"] is None:
                    current["first"] = now
                current["last"] = now
        elif kind == "message_stop":
            if current["first"] is None or current["last"] < current["first"]:
                return
            # 用最后一个有效输出的时间，不能把 message_stop 到达延迟或随后执行工具的时间算入。
            self.generation_timings[current["message_id"]] = (current["last"] - current["first"]) // 1_000_000
            while len(self.generation_timings) > 2048:
                self.generation_timings.pop(next(iter(self.generation_timings)))
            receipt = {"type": "host_generation_timings", "session_id": self.session,
                       "messages": [{"message_id": key, "duration_ms": value}
                                    for key, value in self.generation_timings.items()]}
            self.last["generation_timings"] = receipt
            self.forward_value(receipt)

    def api_timing(self, frame):
        if frame.get("session_id") != self.session or frame.get("parent_tool_use_id") is not None:
            return None, None, None
        index, cumulative = frame.get("result_index"), frame.get("duration_api_ms")
        def valid(value):
            return type(value) is int and 0 <= value <= 9_007_199_254_740_991
        if not valid(index) or not valid(cumulative):
            self.api_baseline = None
            self.resumed_baseline = False
            return None, None, None
        # 无论本轮是否允许计速，只要 duration_api_ms 合法都先更新并转发持久化基线，防止排队/报错轮导致后续重启断链。
        baseline = {"type": "host_api_baseline", "session_id": self.session, "duration_api_ms": cumulative}
        previous = self.api_baseline
        if previous and index <= previous[0]:
            return baseline, None, None
        was_resumed = self.resumed_baseline
        self.api_baseline = (index, cumulative)
        self.resumed_baseline = False
        def reject(reason):
            if not was_resumed:
                return baseline, None, None
            return baseline, None, {
                "type": "host_api_baseline_rejected",
                "session_id": self.session,
                "reason": reason,
                "result_index": index,
                "duration_api_ms": cumulative,
                "prev_duration_api_ms": previous[1] if previous else None,
                "duration_ms": frame.get("duration_ms") if valid(frame.get("duration_ms")) else None,
            }
        if frame.get("is_error") is True or frame.get("subtype", "success") != "success":
            return reject("non_success")
        # 进程累计值可能包含排队轮次或子代理工作；即使知道主消息 ID 也不能把这些用时全部归给主轮次。
        agents = frame.get("subagent_stats")
        if frame.get("queued_turn_count", 0) != 0:
            return reject("queued_overlap")
        if (agents is not None and (not isinstance(agents, dict)
                or agents.get("spawned", 0) != 0 or agents.get("completed", 0) != 0)):
            return reject("subagent")
        if not previous or index != previous[0] + 1:
            return reject("index_gap")
        owner, messages = frame.get("user_message_uuid"), frame.get("begun_message_ids")
        if (not isinstance(owner, str) or not SESSION_PATTERN.fullmatch(owner)
                or frame.get("user_message_uuids") != [owner] or not isinstance(messages, list)
                or not 0 < len(messages) <= 2048
                or not all(isinstance(m, str) and 0 < len(m) <= 256 for m in messages)
                or len(set(messages)) != len(messages)):
            return reject("identity_mismatch")
        delta, wall = cumulative - previous[1], frame.get("duration_ms")
        if not valid(wall):
            return reject("invalid_wall")
        if delta < 0:
            return reject("cumulative_regressed")
        if delta > wall:
            return reject("delta_exceeds_wall")
        receipt = {"type": "host_api_timing", "session_id": self.session, "user_id": owner,
                   "message_ids": messages, "duration_ms": delta}
        if was_resumed:
            receipt["from_resumed_baseline"] = True
        return baseline, receipt, None

    def has_work(self):
        tasks = {task.get("task_id") for task in (self.last.get("tasks") or {}).get("tasks") or []
                 if isinstance(task, dict) and task.get("ambient") is not True}
        return bool(self.requests or self.flight or self.compacting or self.state != "idle"
                    or tasks or self.started
                    or time.monotonic() - self.activity < ACTIVITY_WINDOW)

    # ------------------------------------------------------------------ 客户端

    def forward(self, data):
        with self.write_lock:
            connection = self.client
            if connection is None:
                return
            try:
                connection.sendall(data)
            except OSError:
                self.drop_client(connection)

    def forward_value(self, value):
        self.forward(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")

    def drop_client(self, connection):
        if self.client is connection:
            self.client = None
            self.detached_at = time.monotonic()
        try:
            connection.close()
        except OSError:
            pass

    def attach(self, connection):
        with self.write_lock:
            if self.client is not None:
                busy = True
            else:
                busy = False
                self.client = connection
        if busy:
            try:
                emit(connection, {"type": "host_error", "code": "busy",
                                  "message": "该 Claude 会话已被另一个 Elves 连接占用"})
            finally:
                connection.close()
            return
        limit_sending(connection)
        try:
            if self.failure is not None or self.cli is None or self.cli.poll() is not None:
                code = None if self.cli is None else self.cli.poll()
                emit(connection, {"type": "host_exit", "code": code, "error": self.failure or "",
                                  "stderr": "\n".join(self.stderr_tail)[-4000:]})
                self.drop_client(connection)
                return
            with self.write_lock:
                emit(connection, {"type": "host_hello", "pid": self.cli.pid, "state": self.state,
                                  "tasks": len(self.started), "requests": len(self.requests)})
                # 补发仍然有效的状态；CLI 在断线期间发出的未决审批也一并重放。
                for name in ("init", "state", "status", "tasks", "api_baseline", "api_timing", "generation_timings"):
                    if name in self.last:
                        emit(connection, self.last[name])
                for frame in list(self.started.values()):
                    emit(connection, frame)
                for frame in list(self.requests.values()):
                    emit(connection, frame)
        except OSError:
            self.drop_client(connection)
            return
        threading.Thread(target=self.pump_client, args=(connection,), daemon=True).start()

    def pump_client(self, connection):
        try:
            stream = connection.makefile("rb")
            while True:
                raw = stream.readline(MAX_LINE + 1)
                if not raw or len(raw) > MAX_LINE:
                    break
                try:
                    frame = json.loads(raw)
                except ValueError:
                    frame = None
                if isinstance(frame, dict):
                    kind = frame.get("type")
                    if kind == "host_stop":
                        self.stop()
                        continue
                    if kind == "host_kill":
                        self.kill()
                        continue
                    if isinstance(kind, str) and kind.startswith("host_"):
                        continue
                    if kind == "control_response":
                        self.requests.pop((frame.get("response") or {}).get("request_id"), None)
                if not raw.endswith(b"\n"):
                    raw += b"\n"
                if not self.write_cli(raw):
                    break
        except (OSError, ValueError):
            pass
        finally:
            with self.write_lock:
                self.drop_client(connection)

    def accept_loop(self, listener):
        while not self.done.is_set():
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            threading.Thread(target=self.attach, args=(connection,), daemon=True).start()

    # ------------------------------------------------------------------ 主循环

    def supervise(self):
        while True:
            time.sleep(0.05 if self.stopping else 0.25)
            code = None if self.cli is None else self.cli.poll()
            if self.failure is not None and self.client is None \
                    and time.monotonic() - self.detached_at > 15:
                return
            if self.failure is not None and self.client is not None:
                time.sleep(1)
                return
            if self.cli is not None and code is not None:
                if self.client is not None:
                    self.forward_value({"type": "host_exit", "code": code, "error": "",
                                        "stderr": "\n".join(self.stderr_tail)[-4000:]})
                    time.sleep(0.08)
                return
            if self.stopping:
                waited = time.monotonic() - self.stop_at
                if waited > STOP_TIMEOUT + KILL_GRACE and self.cli is not None:
                    self.cli.kill()
                elif waited > STOP_TIMEOUT and self.cli is not None:
                    self.cli.terminate()
                continue
            if self.client is not None:
                continue
            away = time.monotonic() - self.detached_at
            if not self.has_work():
                if away >= IDLE_GRACE:
                    self.stop()
            elif self.state == "requires_action" and away >= BLOCKED_LIMIT:
                self.stop()

    def run(self):
        path = socket_path(self.session)
        lock = open(path + ".lock", "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return
        try:
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
            listener = socket.socket(socket.AF_UNIX)
            listener.bind(path)
            os.chmod(path, 0o600)
            listener.listen(4)
            threading.Thread(target=self.accept_loop, args=(listener,), daemon=True).start()
            try:
                self.start_cli()
            except (OSError, RuntimeError, ValueError) as failure:
                self.failure = str(failure)
            self.detached_at = time.monotonic()
            self.supervise()
        finally:
            self.done.set()
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
            if self.cli is not None and self.cli.poll() is None:
                self.cli.terminate()


def serve(session):
    spec = json.loads(sys.stdin.readline())
    # 宿主独立于启动它的连接端：忽略挂断信号，收到终止信号时优雅收尾。
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    host = Host(session, spec)
    signal.signal(signal.SIGTERM, lambda *_: host.stop())
    host.run()


def start_host(session, spec):
    child = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--serve", "--session", session],
                             stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True)
    child.stdin.write(json.dumps(spec).encode() + b"\n")
    child.stdin.close()


def read_first_line():
    """直接从文件描述符读第一行，并把同一次读取里多出来的字节留给转发线程。

    不能用带缓冲的 sys.stdin.buffer.readline：Harness 在 host_attach 之后立刻写入的第一帧（initialize）会与它
    一起进入缓冲，而转发线程用 os.read(0) 直读，缓冲里的帧就丢了。真实 WSL 联调时 initialize 因此无人应答。"""
    data = bytearray()
    while b"\n" not in data:
        chunk = os.read(0, 65536)
        if not chunk:
            break
        data += chunk
        if b"\n" not in data and len(data) > MAX_LINE:
            raise RuntimeError("宿主连接请求过长")
    line, _, rest = bytes(data).partition(b"\n")
    return line, rest


def connect(session):
    line, rest = read_first_line()
    attach = json.loads(line)
    if attach.get("type") != "host_attach" or not isinstance(attach.get("spec"), dict):
        raise RuntimeError("缺少宿主连接请求")
    path, started = socket_path(session), False
    attach_only = attach["spec"].get("attach_only") is True
    deadline = time.monotonic() + 20
    # 用户要求（2026-12-03）优化冷启动耗时：建连轮询从固定 150ms 改为 20ms 起步渐进退避（上限 100ms），减少 attachMs 空转等待。
    poll_wait = 0.02
    while True:
        connection = socket.socket(socket.AF_UNIX)
        try:
            connection.connect(path)
            break
        except (FileNotFoundError, ConnectionRefusedError):
            connection.close()
            if attach_only:
                # 只接入已有宿主：没有就如实报告“不存在”，不启动新的 CLI。
                sys.stdout.buffer.write(json.dumps({"type": "host_exit", "code": None, "error": "none",
                                                    "stderr": ""}).encode() + b"\n")
                sys.stdout.buffer.flush()
                return
            if time.monotonic() > deadline:
                raise RuntimeError("Claude 宿主未能启动")
            if not started:
                start_host(session, attach["spec"])
                started = True
            time.sleep(poll_wait)
            poll_wait = min(0.10, poll_wait * 1.5)

    def upstream():
        try:
            if rest:
                # 与 host_attach 同一次读到的后续帧，先于之后读到的内容转交。
                connection.sendall(rest)
            while True:
                chunk = os.read(0, 65536)
                if not chunk:
                    break
                connection.sendall(chunk)
        except OSError:
            pass
        finally:
            try:
                connection.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    threading.Thread(target=upstream, daemon=True).start()
    try:
        while True:
            data = connection.recv(65536)
            if not data:
                break
            view = memoryview(data)
            while view:
                view = view[os.write(1, view):]
    except OSError:
        pass


def main():
    arguments = argparse.ArgumentParser()
    arguments.add_argument("--session", required=True)
    arguments.add_argument("--serve", action="store_true")
    options = arguments.parse_args()
    if not SESSION_PATTERN.fullmatch(options.session):
        raise SystemExit("会话标识无效")
    if options.serve:
        serve(options.session)
    else:
        connect(options.session)


if __name__ == "__main__":
    main()
