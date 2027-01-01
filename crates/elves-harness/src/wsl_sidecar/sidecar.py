#!/usr/bin/env python3
"""OPT-046 阶段 2 `WslSidecar` 多路复用宿主（单 `(distro, user)` 辅助控制与数据平面）。

核心设计契约（用户拍板决策与架构红线）：
1. 引导后、创建任何线程前：
   - `dup2(0->3, 1->4)` 隔离高 FD 帧通道，将 `fd 0/1` 重绑 `/dev/null`（零 stdout 污染）；
   - 一次性按 `$SHELL -> /bin/bash -> /bin/sh` 捕获 `LOGIN_ENV`；
   - 经 `stdin` 加载 `claude_shared.py` 模块（零平行复制解析逻辑）；
   - 立即预 fork 单线程 `Zygote` 辅助子进程（关闭 `fd 3/4`，经 `AF_UNIX` `socketpair` + `SCM_RIGHTS`
     派发独立 `setsid` 临时孙进程执行，规避多线程 Python `os.fork()` 持锁死锁）；
2. 父管道看门狗线程监听 `fd 3` `POLLHUP | POLLERR | POLLNVAL` 持续满 `2.0s` 自毁自身与 `Zygote` 进程组；
3. 三舱壁物理隔离：
   - 舱壁 1（1 事件线程）：进程唯一 `1` 个 `inotify` fd + 40ms 微批 + `v9fs`/`drvfs`/`ENOSPC`/`EMFILE`
     自适应 `stat`（活跃 250ms / 静止 >5s 退至 2s）+ `IN_Q_OVERFLOW` 全量 `stat` 对账；
   - 舱壁 2（2 解析线程）：按会话串行、跨会话并发复用 `claude_shared.py` 增量解析（`pread` `[last_offset, st_size)`
     发 `shared_delta`，截断/替换/`last-prompt` 回退/无基线发 `shared_snapshot`）；
   - 舱壁 3（2 调度线程 -> 单线程 `Zygote` `os.fork()`）：隔离执行 `ExecIsolated`、`ClaudeDiscover`、
     `release_holders`、`sdk_rewind`、`AtomicWriteTextFile` 及 `> 16 MiB` 超大会话流式解析；
4. 双层分离有界工作集：
   - 不可驱逐 `SessionControlBlock`（`< 4 KiB`/条，持有 `_held_edit_lock` fd、未决跨步事务、`st_ino`、`last_offset`）；
   - 可驱逐 `ParsedTranscriptCache` LRU（硬上限 `8` 会话且 `32 MiB`，单会话 `> 16 MiB` 流式直发不驻留）。
"""

import array
import base64
from collections import OrderedDict
import concurrent.futures
import contextlib
import copy
import ctypes
import errno
import fcntl
import gc
import hashlib
import io
import json
import os
from pathlib import Path
import queue
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import traceback
import uuid


PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 32 * 1024 * 1024
MAX_SCRIPT_CACHE = 64
MAX_CACHE_ENTRIES = 8
MAX_CACHE_ESTIMATED_BYTES = 32 * 1024 * 1024
STREAM_THRESHOLD_BYTES = 16 * 1024 * 1024
BATCH_WINDOW_SECONDS = 0.040
ACTIVE_STAT_INTERVAL_SECONDS = 0.250
IDLE_STAT_INTERVAL_SECONDS = 2.000
IDLE_STAT_BACKOFF_AFTER_SECONDS = 5.0
WATCHDOG_POLLHUP_SECONDS = 2.0

# Linux inotify 常量（libc.so.6）
IN_NONBLOCK = 0x00000800
IN_CLOEXEC = 0x00080000
IN_MODIFY = 0x00000002
IN_ATTRIB = 0x00000004
IN_MOVED_TO = 0x00000080
IN_CREATE = 0x00000100
IN_DELETE = 0x00000200
IN_Q_OVERFLOW = 0x00004000
IN_WATCH_MASK = IN_MODIFY | IN_MOVED_TO | IN_CREATE | IN_DELETE | IN_ATTRIB

_LIBC = None


def _get_libc():
    global _LIBC
    if _LIBC is None:
        try:
            _LIBC = ctypes.CDLL("libc.so.6", use_errno=True)
        except OSError:
            _LIBC = False
    return _LIBC or None


def _malloc_trim():
    libc = _get_libc()
    if libc is None:
        return
    fn = getattr(libc, "malloc_trim", None)
    if fn is not None:
        with contextlib.suppress(Exception):
            fn(0)


def _read_proc_mounts():
    mounts = []
    try:
        raw = Path("/proc/mounts").read_text(encoding="utf-8", errors="replace")
        for line in raw.splitlines():
            parts = line.split()
            if len(parts) >= 3:
                mp = parts[1].replace("\\040", " ")
                fstype = parts[2].lower()
                mounts.append((mp, fstype))
    except OSError:
        pass
    return mounts


def _is_polling_fs_path(path_str, mounts=None):
    """检测目标路径是否位于 v9fs / drvfs / 9p 等不支持可靠 Linux inotify 的挂载点，或命中测试降级前缀。"""
    force_prefix = os.environ.get("ELVES_SIDECAR_FORCE_STAT_PREFIX", "").strip()
    if force_prefix:
        try:
            norm_target = os.path.normpath(path_str)
            norm_prefix = os.path.normpath(force_prefix)
            if norm_target == norm_prefix or norm_target.startswith(norm_prefix.rstrip("/") + "/"):
                return True
        except Exception:
            pass
    norm = os.path.normpath(path_str)
    mount_list = _read_proc_mounts() if mounts is None else mounts
    best_mp = ""
    best_fs = ""
    for mp, fstype in mount_list:
        mp_norm = os.path.normpath(mp)
        if mp_norm == "/":
            matched = norm.startswith("/")
        else:
            matched = norm == mp_norm or norm.startswith(mp_norm + "/")
        if matched and len(mp_norm) >= len(best_mp):
            best_mp = mp_norm
            best_fs = fstype
    return best_fs in ("9p", "v9fs", "drvfs", "fuse.drvfs", "cifs", "smb3")


def _adaptive_stat_interval(idle_seconds: float) -> float:
    """v9fs/drvfs/ENOSPC 降级自适应 stat 轮询间隔：活跃 250ms，静止 >5s 自动退避至 2s。"""
    if idle_seconds > IDLE_STAT_BACKOFF_AFTER_SECONDS:
        return IDLE_STAT_INTERVAL_SECONDS
    return ACTIVE_STAT_INTERVAL_SECONDS


def _instruction_revision(exists: bool, text_bytes: bytes) -> str:
    """与 preferences.rs::read_instruction 逐字节一致的双层 SHA-256 修订号计算。"""
    decoded = text_bytes.decode("utf-8", errors="replace")
    inner = hashlib.sha256(decoded.encode("utf-8")).hexdigest()
    prefix = "true" if exists else "false"
    return hashlib.sha256(f"{prefix}:{inner}".encode("utf-8")).hexdigest()


def _count_self_inotify_fds() -> int:
    count = 0
    try:
        for entry in os.listdir("/proc/self/fd"):
            try:
                target = os.readlink(f"/proc/self/fd/{entry}")
            except OSError:
                continue
            if "inotify" in target:
                count += 1
    except OSError:
        pass
    return count


def _read_self_vm_rss_bytes() -> int:
    try:
        for line in Path("/proc/self/status").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2 and parts[1].isdigit():
                    return int(parts[1]) * 1024
    except OSError:
        pass
    return 0


class WireError(Exception):
    def __init__(self, code: str, message: str, http_status=None, not_sent=False, need_code=False, overflow=False):
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status
        self.not_sent = not_sent
        self.need_code = need_code
        self.overflow = overflow

    def to_dict(self):
        return {
            "code": self.code,
            "message": self.message,
            "not_sent": bool(self.not_sent),
            "http_status": self.http_status,
            "need_code": bool(self.need_code),
            "overflow": bool(self.overflow),
        }


# ============================================================================
# 1. 原生文本文件读取与原子保真保存（CLAUDE.md / GEMINI.md，软链 403 拒绝）
# ============================================================================


def _validate_text_file_path(raw_path: str) -> str:
    if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
        raise WireError("EINVAL", "文件路径无效", http_status=400)
    expanded = os.path.expanduser(raw_path)
    if not expanded.startswith("/"):
        raise WireError("EINVAL", "文件路径必须为绝对路径", http_status=400)
    parts = [p for p in expanded.split("/") if p]
    if ".." in parts:
        raise WireError("EFORBIDDEN", "文件路径不允许包含上级目录跳转", http_status=403)
    return os.path.normpath(expanded)


def _check_parent_terminal_not_symlink(path_str: str, reject_symlink: bool):
    parent = os.path.dirname(path_str)
    if not parent or parent == "/":
        return parent
    try:
        pst = os.lstat(parent)
    except FileNotFoundError:
        return parent
    except OSError as exc:
        raise WireError("EACCES", f"无法访问父目录：{exc}", http_status=403) from exc
    if reject_symlink and stat.S_ISLNK(pst.st_mode):
        raise WireError("ESYMLINK", "指令文件父目录不能是符号链接", http_status=403)
    if not stat.S_ISDIR(pst.st_mode):
        raise WireError("ENOTFILE", "指令文件父路径不是目录", http_status=403)
    return parent


def _ensure_parents_safe(parent: str, reject_symlink: bool):
    """逐级创建缺失父目录，任一已存在中间/末级目录为软链接或非目录时按 403 拒绝。"""
    if not parent or parent == "/":
        return
    if os.path.lexists(parent):
        st = os.lstat(parent)
        if reject_symlink and stat.S_ISLNK(st.st_mode):
            raise WireError("ESYMLINK", "指令文件父目录不能是符号链接", http_status=403)
        if not stat.S_ISDIR(st.st_mode):
            raise WireError("ENOTFILE", "指令文件父路径不是目录", http_status=403)
        return
    parts = [p for p in parent.split("/") if p]
    cur = ""
    for part in parts:
        cur = cur + "/" + part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            try:
                os.mkdir(cur, 0o755)
            except FileExistsError:
                st = os.lstat(cur)
            except OSError as exc:
                raise WireError("EACCES", f"无法创建指令目录：{exc}", http_status=403) from exc
            else:
                continue
        except OSError as exc:
            raise WireError("EACCES", f"无法检查指令目录：{exc}", http_status=403) from exc
        if reject_symlink and stat.S_ISLNK(st.st_mode):
            raise WireError("ESYMLINK", "指令文件父目录不能是符号链接", http_status=403)
        if not stat.S_ISDIR(st.st_mode):
            raise WireError("ENOTFILE", "指令文件父路径不是目录", http_status=403)


def _read_text_file_impl(raw_path: str, max_bytes: int, reject_symlink: bool):
    path_str = _validate_text_file_path(raw_path)
    _check_parent_terminal_not_symlink(path_str, reject_symlink)
    try:
        st = os.lstat(path_str)
    except FileNotFoundError:
        return {
            "exists": False,
            "content": "",
            "revision": _instruction_revision(False, b""),
            "mode": None,
            "uid": None,
            "gid": None,
            "readonly": False,
        }
    except OSError as exc:
        raise WireError("EACCES", f"无法读取文件元数据：{exc}", http_status=403) from exc

    if reject_symlink and stat.S_ISLNK(st.st_mode):
        raise WireError("ESYMLINK", "指令文件不能是链接、目录或特殊文件", http_status=403)
    if not stat.S_ISREG(st.st_mode):
        raise WireError("ENOTFILE", "指令文件不能是链接、目录或特殊文件", http_status=403)
    if st.st_size > max_bytes:
        raise WireError("ETOOLARGE", f"文件大小超过上限（{max_bytes} 字节）", http_status=413)

    flags = os.O_RDONLY | (getattr(os, "O_NOFOLLOW", 0) if reject_symlink else 0)
    try:
        fd = os.open(path_str, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise WireError("ESYMLINK", "指令文件不能是链接、目录或特殊文件", http_status=403) from exc
        raise WireError("EACCES", f"无法打开指令文件：{exc}", http_status=403) from exc
    try:
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise WireError("ETOOLARGE", f"文件大小超过上限（{max_bytes} 字节）", http_status=413)
            chunks.append(chunk)
        raw = b"".join(chunks)
    finally:
        os.close(fd)

    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise WireError("EENCODING", "指令文件需要使用 UTF-8 编码", http_status=422) from exc

    mode_bits = stat.S_IMODE(st.st_mode)
    # 与 Unix Permissions::readonly 一致：无写位 (mode & 0o222 == 0) 或当前进程无写权限均视为只读。
    readonly = (mode_bits & 0o222) == 0 or (os.geteuid() != 0 and not os.access(path_str, os.W_OK))
    return {
        "exists": True,
        "content": text,
        "revision": _instruction_revision(True, raw),
        "mode": mode_bits,
        "uid": st.st_uid,
        "gid": st.st_gid,
        "readonly": readonly,
    }


def _atomic_write_text_file_impl(
    raw_path: str,
    content: str,
    expected_revision,
    create_parents: bool,
    default_mode: int,
    reject_symlink: bool,
    max_bytes: int = 128 * 1024,
):
    path_str = _validate_text_file_path(raw_path)
    if not isinstance(content, str):
        raise WireError("EINVAL", "写入内容必须为字符串", http_status=400)
    content_bytes = content.encode("utf-8")
    effective_limit = min(max_bytes if max_bytes > 0 else MAX_FRAME_BYTES, MAX_FRAME_BYTES)
    if len(content_bytes) > effective_limit:
        raise WireError("ETOOLARGE", f"写入内容超过大小上限（{effective_limit} 字节）", http_status=413)

    parent = _check_parent_terminal_not_symlink(path_str, reject_symlink)
    if not os.path.lexists(parent):
        if create_parents:
            _ensure_parents_safe(parent, reject_symlink)
        else:
            raise WireError("EACCES", "目标父目录不存在", http_status=403)
    else:
        _check_parent_terminal_not_symlink(path_str, reject_symlink)

    def _inspect_current():
        try:
            st = os.lstat(path_str)
        except FileNotFoundError:
            return None, _instruction_revision(False, b"")
        except OSError as exc:
            raise WireError("EACCES", f"无法检查目标文件：{exc}", http_status=403) from exc
        if reject_symlink and stat.S_ISLNK(st.st_mode):
            raise WireError("ESYMLINK", "指令文件不能是链接、目录或特殊文件", http_status=403)
        if not stat.S_ISREG(st.st_mode):
            raise WireError("ENOTFILE", "指令文件不能是链接、目录或特殊文件", http_status=403)
        mode_bits = stat.S_IMODE(st.st_mode)
        if (mode_bits & 0o222) == 0 or (os.geteuid() != 0 and not os.access(path_str, os.W_OK)):
            raise WireError("EREADONLY", "指令文件为只读，未修改文件权限", http_status=403)
        if st.st_size > effective_limit:
            raise WireError(
                "ETOOLARGE",
                f"现有指令文件超过大小上限（{effective_limit} 字节）",
                http_status=413,
            )
        flags = os.O_RDONLY | (getattr(os, "O_NOFOLLOW", 0) if reject_symlink else 0)
        try:
            rfd = os.open(path_str, flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise WireError("ESYMLINK", "指令文件不能是链接、目录或特殊文件", http_status=403) from exc
            raise WireError("EACCES", f"无法读取目标文件：{exc}", http_status=403) from exc
        try:
            buf = []
            total = 0
            while True:
                c = os.read(rfd, 65536)
                if not c:
                    break
                total += len(c)
                if total > effective_limit:
                    raise WireError(
                        "ETOOLARGE",
                        f"现有指令文件超过大小上限（{effective_limit} 字节）",
                        http_status=413,
                    )
                buf.append(c)
            raw = b"".join(buf)
        finally:
            os.close(rfd)
        return st, _instruction_revision(True, raw)

    existing_st, current_rev = _inspect_current()
    if expected_revision is not None and current_rev != expected_revision:
        raise WireError("ECONFLICT", "指令文件已变化，请重新读取", http_status=409)

    fallback_mode = (int(default_mode) & 0o7777) if default_mode else 0o644
    target_mode = stat.S_IMODE(existing_st.st_mode) if existing_st is not None else fallback_mode

    tmp_name = f".elves-atomic-{uuid.uuid4().hex}.tmp"
    tmp_path = os.path.join(parent, tmp_name)
    tmp_created = False
    try:
        tfd = os.open(
            tmp_path,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
            0o600,
        )
        tmp_created = True
        try:
            view = memoryview(content_bytes)
            written = 0
            while written < len(view):
                written += os.write(tfd, view[written:])
            if existing_st is not None:
                # 尽量保留原文件辅助组 gid（如 640 属组可读文件），无权限变更属组时保持当前有效 gid。
                with contextlib.suppress(OSError):
                    os.fchown(tfd, -1, existing_st.st_gid)
            os.fchmod(tfd, target_mode)
            os.fsync(tfd)
        finally:
            os.close(tfd)

        # 替换前二次校验目标状态与修订号，收敛并发写入竞态窗口。
        _, recheck_rev = _inspect_current()
        if expected_revision is not None and recheck_rev != expected_revision:
            raise WireError("ECONFLICT", "指令文件已变化，请重新读取", http_status=409)

        os.replace(tmp_path, path_str)
        tmp_created = False

        # 父目录 fsync 确保目录项原子落盘。
        dir_fd = os.open(parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(dir_fd)
        except OSError:
            pass
        finally:
            os.close(dir_fd)

        final_st = os.lstat(path_str)
        return {
            "revision": _instruction_revision(True, content_bytes),
            "mode": stat.S_IMODE(final_st.st_mode),
            "uid": final_st.st_uid,
            "gid": final_st.st_gid,
        }
    finally:
        if tmp_created:
            with contextlib.suppress(OSError):
                os.unlink(tmp_path)


def handle_read_text_file(req: dict):
    """模块级只读入口：供 Sidecar 服务与外部指令文件保真门禁直接调用同一生产实现。"""
    return _read_text_file_impl(
        str(req.get("path") or ""),
        int(req.get("max_bytes") or (128 * 1024)),
        bool(req.get("reject_symlink", True)),
    )


def handle_atomic_write_text_file(req: dict):
    """模块级原生原子写入入口：供 Sidecar 服务与外部指令文件保真门禁直接调用同一生产实现。"""
    return _atomic_write_text_file_impl(
        str(req.get("path") or ""),
        str(req.get("content") or ""),
        req.get("expected_revision"),
        bool(req.get("create_parents", True)),
        int(req.get("default_mode") or 0o644),
        bool(req.get("reject_symlink", True)),
        int(req.get("max_bytes") or (128 * 1024)),
    )


# ============================================================================
# 2. 单线程预 fork Zygote 沙箱执行器（杜绝多线程 Python os.fork() 死锁）
# ============================================================================


def _create_anonymous_memfd(payload_bytes: bytes) -> int:
    if hasattr(os, "memfd_create"):
        try:
            fd = os.memfd_create("elves-zreq", os.MFD_CLOEXEC)
            view = memoryview(payload_bytes)
            written = 0
            while written < len(view):
                written += os.write(fd, view[written:])
            os.lseek(fd, 0, os.SEEK_SET)
            return fd
        except OSError:
            pass
    tmp = tempfile.TemporaryFile()
    tmp.write(payload_bytes)
    tmp.flush()
    os.lseek(tmp.fileno(), 0, os.SEEK_SET)
    dup_fd = os.dup(tmp.fileno())
    os.set_inheritable(dup_fd, False)
    tmp.close()
    return dup_fd


def _read_all_fd(fd: int, max_bytes=None) -> bytes:
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        chunks.append(chunk)
        total += len(chunk)
        if max_bytes is not None and total > max_bytes:
            break
    return b"".join(chunks)


def _write_all_fd(fd: int, data: bytes):
    view = memoryview(data)
    written = 0
    while written < len(view):
        written += os.write(fd, view[written:])


class _StdoutOverflow(BaseException):
    pass


class _BoundedStdoutStream(io.TextIOBase):
    def __init__(self, raw_fd: int, limit: int):
        self._fd = raw_fd
        self._limit = limit
        self._written = 0

    def writable(self):
        return True

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        raw = s.encode("utf-8", errors="replace")
        if self._written + len(raw) > self._limit:
            raise _StdoutOverflow()
        _write_all_fd(self._fd, raw)
        self._written += len(raw)
        return len(s)

    def flush(self):
        pass

    @property
    def buffer(self):
        return _BoundedBinaryWriter(self._fd, self._limit, self)


class _BoundedBinaryWriter:
    def __init__(self, raw_fd: int, limit: int, parent: _BoundedStdoutStream):
        self._fd = raw_fd
        self._limit = limit
        self._parent = parent

    def write(self, b):
        data = bytes(b)
        if self._parent._written + len(data) > self._limit:
            raise _StdoutOverflow()
        _write_all_fd(self._fd, data)
        self._parent._written += len(data)
        return len(data)

    def flush(self):
        pass


def _run_exec_isolated_in_grandchild(task, login_env, base_env, init_cwd):
    script = task["script"]
    label = task.get("label") or "script.py"
    args = [str(a) for a in (task.get("args") or [])]
    cwd = task.get("cwd")
    use_login_env = bool(task.get("use_login_env"))
    raw_in = base64.b64decode((task.get("stdin_b64") or "").encode("ascii"))
    max_out = max(1, int(task.get("max_stdout_bytes") or (4 * 1024 * 1024)))
    max_err = max(1, int(task.get("max_stderr_bytes") or (64 * 1024)))

    in_tmp = tempfile.TemporaryFile()
    out_tmp = tempfile.TemporaryFile()
    err_tmp = tempfile.TemporaryFile()
    try:
        in_tmp.write(raw_in)
        in_tmp.flush()
        os.lseek(in_tmp.fileno(), 0, os.SEEK_SET)

        os.dup2(in_tmp.fileno(), 0)
        os.dup2(out_tmp.fileno(), 1)
        os.dup2(err_tmp.fileno(), 2)
        in_tmp.close()
        out_tmp.close()
        err_tmp.close()

        sys.stdin = open(0, "r", encoding="utf-8", errors="replace", closefd=False)
        sys.stdout = _BoundedStdoutStream(1, max_out)
        sys.stderr = open(2, "w", encoding="utf-8", errors="replace", closefd=False)

        target_env = login_env if use_login_env else base_env
        os.environ.clear()
        os.environ.update(target_env)

        target_cwd = os.path.expanduser(cwd) if cwd else init_cwd
        os.chdir(target_cwd)
        sys.argv = [label] + args

        exit_code = 0
        overflow = False
        try:
            compiled = compile(script, label, "exec")
            ns = {"__name__": "__main__", "__file__": label}
            exec(compiled, ns, ns)
        except _StdoutOverflow:
            overflow = True
        except SystemExit as exc:
            code = exc.code
            if code is None:
                exit_code = 0
            elif isinstance(code, bool):
                exit_code = 1 if code else 0
            elif isinstance(code, int):
                exit_code = code
            else:
                exit_code = 1
                with contextlib.suppress(Exception):
                    sys.stderr.write(str(code) + "\n")
        except BaseException:
            exit_code = 1
            with contextlib.suppress(Exception):
                sys.stderr.write(traceback.format_exc())
        finally:
            with contextlib.suppress(Exception):
                sys.stdout.flush()
            with contextlib.suppress(Exception):
                sys.stderr.flush()

        os.lseek(1, 0, os.SEEK_SET)
        out_bytes = _read_all_fd(1, max_bytes=max_out)
        if len(out_bytes) > max_out:
            overflow = True

        os.lseek(2, 0, os.SEEK_SET)
        err_bytes = _read_all_fd(2, max_bytes=max_err)[:max_err]

        if overflow:
            return {"ok": False, "error": WireError("EOVERFLOW", "脚本 stdout 超出大小上限", overflow=True).to_dict()}
        return {
            "ok": True,
            "result": {
                "exitCode": int(exit_code),
                "stdoutB64": base64.b64encode(out_bytes).decode("ascii"),
                "stderrB64": base64.b64encode(err_bytes).decode("ascii"),
            },
        }
    except OSError as exc:
        return {"ok": False, "error": WireError("EIO", f"隔离脚本环境初始化失败：{exc}").to_dict()}


def _run_claude_discover_in_grandchild(task, claude_mod, login_env):
    os.environ.clear()
    os.environ.update(login_env)
    cli = task.get("cli") or "unused"
    request = task.get("request") or {"subtype": "discover"}
    discovery = claude_mod.NativeDiscovery(cli=cli)
    try:
        res = discovery.control(request)
        return {"ok": True, "result": res}
    except claude_mod.NativeError as exc:
        return {"ok": False, "error": WireError(exc.code, str(exc), not_sent=True).to_dict()}
    except Exception as exc:
        return {"ok": False, "error": WireError("EREMOTE", str(exc)).to_dict()}


def _recompute_retired_usage_after_cut(reader):
    """重新计算被 cut_before 裁剪分支的 retired_usage，供主进程与 Zygote 孙进程共用。"""
    active = {row["uuid"] for row in reader.messages if row.get("uuid")}
    reader.retired_usage = [
        {
            "type": "assistant",
            "uuid": row["uuid"],
            "timestampMs": row.get("timestampMs"),
            "isApiErrorMessage": row.get("isApiErrorMessage"),
            "message": {
                key: row["message"][key]
                for key in ("id", "model", "usage")
                if key in row["message"]
            },
        }
        for row in reader.all_messages
        if row.get("uuid") not in active
        and row.get("type") == "assistant"
        and row.get("message", {}).get("usage")
    ]


def _apply_saved_cut_before_if_active(reader, cut_before):
    """OPT-046（Neon F-01 / F-02）：仅当 cut_before 仍落在当前活跃分支（reader.messages）中时才重新施加裁剪并重算
    retired_usage；若用户已在回退点前追加新消息走出新分支，则原 cut_before 仅存在于 append-only parents 表而不属于
    当前分支，必须返回 None 清除旧标记，严禁永久抹除新分支消息。"""
    if not isinstance(cut_before, str) or not cut_before:
        return getattr(getattr(reader, "history", None), "cut_before", None)
    if reader.history.cut_before is not None:
        _recompute_retired_usage_after_cut(reader)
        return reader.history.cut_before
    if cut_before in reader.history.parents and any(row.get("uuid") == cut_before for row in reader.messages):
        reader.history.cut_before = cut_before
        reader.messages = reader.history.select(reader.all_messages)
        _recompute_retired_usage_after_cut(reader)
        return cut_before
    return None


def _hydrate_reader_from_control(
    reader,
    native_control,
    init_request=None,
    preserve_compaction_state=False,
    permission_mode=None,
    effort=None,
):
    """完整恢复 SdkReader 的目录能力、权限/思考深度与 native_control 状态；
    必须在调用 restore_settings 前先恢复 permission_mode，避免过滤丢弃 pending permissionMode 变更（Helium NEW-F3 / Neon S-02）。"""
    if isinstance(init_request, dict):
        if init_request.get("model") and not reader.model:
            reader.model = init_request.get("model", "")
        if init_request.get("effort") is not None and not reader.effort:
            reader.effort = init_request.get("effort", "")
        if init_request.get("permission_mode") is not None and reader.permission_mode is None:
            reader.permission_mode = init_request.get("permission_mode")
        catalog = init_request.get("catalog") or {}
        if isinstance(catalog, dict):
            reader.permission_catalog = catalog.get("permissionModes", [])
            reader.setting_catalog = catalog.get("models", [])
            commands = {cmd.get("name") for cmd in catalog.get("commands", []) if isinstance(cmd, dict)}
            reader.native_capabilities = {name: name in commands for name in ("goal", "compact")}
    if effort is not None:
        reader.effort = effort
    if permission_mode is not None:
        reader.permission_mode = permission_mode
    if not isinstance(native_control, dict) or not native_control:
        return
    if "goal" in native_control:
        reader.goal = copy.deepcopy(native_control.get("goal"))
    if isinstance(native_control.get("goalRevision"), str):
        reader.goal_revision = native_control["goalRevision"]
    if isinstance(native_control.get("goalNotice"), str):
        reader.goal_notice = native_control["goalNotice"]
    if isinstance(native_control.get("commands"), list):
        reader.native_commands = [copy.deepcopy(c) for c in native_control["commands"] if isinstance(c, dict)]
    prev_comp = native_control.get("compaction")
    if isinstance(prev_comp, dict) and prev_comp:
        if preserve_compaction_state:
            reader.compaction = copy.deepcopy(prev_comp)
        elif prev_comp.get("state") in ("pending", "running", "unknown"):
            reader.compaction = {**copy.deepcopy(prev_comp), "state": "unknown"}
        else:
            reader.compaction = copy.deepcopy(prev_comp)
    caps = native_control.get("capabilities")
    if isinstance(caps, dict):
        for name in ("goal", "compact"):
            if name in caps:
                reader.native_capabilities[name] = bool(caps[name])
        pmodes = caps.get("permissionModes")
        if isinstance(pmodes, list) and pmodes and not reader.permission_catalog:
            reader.permission_catalog = list(pmodes)
    if native_control.get("versionRecovery") is not None:
        reader.version_recovery = copy.deepcopy(native_control["versionRecovery"])
    reader.restore_settings(native_control)
    reader.restore_compaction_events(native_control)


def _run_stream_read_history_in_grandchild(task, claude_mod, login_env):
    """单会话 > 16 MiB 流式解析任务：在独立 Zygote 孙进程完成全量规范化，零 GIL 争抢、零主进程 RSS 驻留。"""
    os.environ.clear()
    os.environ.update(login_env)
    cli = task.get("cli") or "unused"
    native_id = task["native_id"]
    request = task.get("request") or {}
    transcript_path = task.get("transcript_path")
    reader = claude_mod.SdkReader(cli, native_id)
    if transcript_path:
        reader.log_path = Path(transcript_path)
    if request.get("clients"):
        reader.clients.update(request["clients"])
    if request.get("pending") is not None:
        reader.pending = list(request["pending"])
    native_control = request.get("native_control") or {}
    if request.get("model"):
        reader.model = request["model"]
    _hydrate_reader_from_control(
        reader,
        native_control,
        init_request=request.get("init_request"),
        preserve_compaction_state=bool(task.get("preserve_compaction_state", True)),
        permission_mode=request.get("permission_mode"),
        effort=request.get("effort"),
    )
    reader.read_messages()
    if not reader.log_path or not reader.log_path.exists():
        return {"ok": False, "error": WireError("ENOENT", "指定 WSL 内没有该原生会话的有效历史").to_dict()}
    effective_cut = _apply_saved_cut_before_if_active(reader, task.get("cut_before"))
    tail_meta, _ = reader.build_tail_meta()
    snapshot = {
        "type": "shared_snapshot",
        "native_id": native_id,
        "job_id": "",
        "messages": reader.messages,
        **tail_meta,
    }
    inode = reader.log_identity[1] if reader.log_identity else 0
    cur_head = reader.history.current_head()
    # OPT-046（Neon F-04）：沿真实 reply_owners 映射取当前 head 的最初用户消息归属 UUID（而非 tool_result 行自身 uuid），
    # 并在手动 /compact 断链后忠实返回 None。
    last_turn_owner = reader.reply_owners.get(cur_head) if cur_head else None
    seen_tail_uuids = [row.get("uuid") for row in reader.all_messages[-64:] if row.get("uuid")]
    return {
        "ok": True,
        "result": snapshot,
        "offset": reader.log_offset,
        "inode": inode,
        "log_path": str(reader.log_path),
        "history_head": cur_head,
        "tail_meta": tail_meta,
        "message_count": len(reader.messages),
        "last_turn_owner": last_turn_owner,
        "seen_tail_uuids": seen_tail_uuids,
        "cut_before": effective_cut,
    }


def _run_sdk_edit_prepare_in_grandchild(task, claude_mod, login_env):
    """单会话 > 16 MiB 编辑预检交由独立 Zygote 孙进程完成，避免主进程全量重读与 RSS 暴涨。"""
    os.environ.clear()
    os.environ.update(login_env)
    cli = task["cli"]
    native_id = task["native_id"]
    request = task["action"]
    transcript_path = task.get("transcript_path")
    reader = claude_mod.SdkReader(cli, native_id)
    if transcript_path:
        reader.log_path = Path(transcript_path)
    if task.get("clients"):
        reader.clients.update(task["clients"])
    if task.get("pending") is not None:
        reader.pending = list(task["pending"])
    reader.model = task.get("model", "")
    _hydrate_reader_from_control(
        reader,
        task.get("native_control") or {},
        init_request=task.get("init_request"),
        preserve_compaction_state=True,
        permission_mode=task.get("permission_mode"),
        effort=task.get("effort"),
    )
    reader.initialized = True
    try:
        reader.read_messages()
        _apply_saved_cut_before_if_active(reader, task.get("cut_before"))
        res = reader.sdk_edit_prepare(request)
        return {"ok": True, "result": res}
    except claude_mod.NativeError as exc:
        return {"ok": False, "error": WireError(exc.code, str(exc), not_sent=True).to_dict()}
    except Exception as exc:
        return {"ok": False, "error": WireError("EREMOTE", str(exc), not_sent=False).to_dict()}


def _run_sdk_edit_lock_verify_in_grandchild(task, claude_mod, login_env):
    """OPT-046（Helium F-06 / Neon F-03）：> 16 MiB 会话 sdk_edit_lock_acquire 在主进程拿住 flock 后，
    由独立 Zygote 孙进程只读核验 history_head 与外部持有者，避免主进程从偏移 0 重读 45 MiB JSONL。"""
    os.environ.clear()
    os.environ.update(login_env)
    cli = task["cli"]
    native_id = task["native_id"]
    request = task["action"]
    transcript_path = task.get("transcript_path")
    reader = claude_mod.SdkReader(cli, native_id)
    if transcript_path:
        reader.log_path = Path(transcript_path)
    _hydrate_reader_from_control(
        reader,
        task.get("native_control") or {},
        init_request=task.get("init_request"),
        preserve_compaction_state=True,
        permission_mode=task.get("permission_mode"),
        effort=task.get("effort"),
    )
    reader.initialized = True
    try:
        reader.read_messages()
        _apply_saved_cut_before_if_active(reader, task.get("cut_before"))
        if request.get("history_head") != reader.history.current_head():
            raise claude_mod.NativeError("ESTALE", "原生历史已变化，未提交编辑")
        raw_pid = request.get("allowed_pid")
        allowed_pid = raw_pid if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) and raw_pid > 0 else None
        if reader.wait_for_external_holders(allowed_pid):
            raise claude_mod.NativeError("ESESSIONOPEN", "原生会话仍在其他 CLI 中打开，未修改历史")
        return {"ok": True, "result": {"locked": True}}
    except claude_mod.NativeError as exc:
        return {"ok": False, "error": WireError(exc.code, str(exc), not_sent=True).to_dict()}
    except Exception as exc:
        return {"ok": False, "error": WireError("EREMOTE", str(exc), not_sent=False).to_dict()}


def _run_sdk_rewind_in_grandchild(task, claude_mod, login_env):
    os.environ.clear()
    os.environ.update(login_env)
    cli = task["cli"]
    native_id = task["native_id"]
    request = task["action"]
    transcript_path = task.get("transcript_path")
    reader = claude_mod.SdkReader(cli, native_id)
    if transcript_path:
        reader.log_path = Path(transcript_path)
    reader.initialized = True
    try:
        res = reader.sdk_rewind(request)
        cut_before = getattr(getattr(reader, "history", None), "cut_before", None)
        return {"ok": True, "result": res, "cut_before": cut_before}
    except claude_mod.NativeError as exc:
        return {"ok": False, "error": WireError(exc.code, str(exc), not_sent=True).to_dict()}
    except Exception as exc:
        return {"ok": False, "error": WireError("EREMOTE", str(exc), not_sent=False).to_dict()}


def _run_grandchild_task(task, claude_mod, login_env, base_env, init_cwd):
    kind = task.get("kind")
    if kind == "exec_isolated":
        return _run_exec_isolated_in_grandchild(task, login_env, base_env, init_cwd)
    if kind == "claude_discover":
        return _run_claude_discover_in_grandchild(task, claude_mod, login_env)
    if kind == "stream_read_history":
        return _run_stream_read_history_in_grandchild(task, claude_mod, login_env)
    if kind == "sdk_edit_prepare":
        return _run_sdk_edit_prepare_in_grandchild(task, claude_mod, login_env)
    if kind == "sdk_edit_lock_verify":
        return _run_sdk_edit_lock_verify_in_grandchild(task, claude_mod, login_env)
    if kind == "sdk_rewind":
        return _run_sdk_rewind_in_grandchild(task, claude_mod, login_env)
    if kind == "atomic_write_text_file":
        try:
            res = _atomic_write_text_file_impl(
                task["path"],
                task["content"],
                task.get("expected_revision"),
                bool(task.get("create_parents")),
                int(task.get("default_mode") or 0o644),
                bool(task.get("reject_symlink", True)),
                int(task.get("max_bytes") or (128 * 1024)),
            )
            return {"ok": True, "result": res}
        except WireError as exc:
            return {"ok": False, "error": exc.to_dict()}
        except Exception as exc:
            return {"ok": False, "error": WireError("EIO", f"保存文件失败：{exc}", http_status=503).to_dict()}
    return {"ok": False, "error": WireError("EUNSUPPORTED", f"未知 Zygote 任务类型：{kind}").to_dict()}


def _zygote_loop(zygote_sock: socket.socket, claude_mod, login_env, base_env, init_cwd):
    """单线程 Zygote 主循环（严禁在此进程中创建任何线程，确保 os.fork() 100% 无锁死锁）。"""
    active_grandchildren = set()

    def _reap_finished():
        while True:
            try:
                pid, _ = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            except OSError:
                break
            if pid <= 0:
                break
            active_grandchildren.discard(pid)

    def _kill_all_and_exit(_signum=None, _frame=None):
        for gpid in list(active_grandchildren):
            with contextlib.suppress(OSError):
                os.killpg(gpid, signal.SIGKILL)
            with contextlib.suppress(OSError):
                os.kill(gpid, signal.SIGKILL)
        os._exit(0)

    signal.signal(signal.SIGTERM, _kill_all_and_exit)
    poller = select.poll()
    poller.register(zygote_sock.fileno(), select.POLLIN)

    while True:
        _reap_finished()
        try:
            events = poller.poll(200)
        except InterruptedError:
            continue
        if not events:
            continue
        rev = events[0][1]
        if rev & (select.POLLHUP | select.POLLERR | select.POLLNVAL):
            _kill_all_and_exit()
        try:
            fds = array.array("i")
            msg, ancdata, _, _ = zygote_sock.recvmsg(
                64, socket.CMSG_SPACE(2 * fds.itemsize)
            )
        except OSError:
            _kill_all_and_exit()
        if not msg:
            _kill_all_and_exit()
        for cmsg_level, cmsg_type, cmsg_data in ancdata:
            if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
                fds.frombytes(cmsg_data[: len(cmsg_data) - (len(cmsg_data) % fds.itemsize)])
        if len(fds) < 2:
            for fd in fds:
                with contextlib.suppress(OSError):
                    os.close(fd)
            try:
                zygote_sock.sendall(struct.pack("<q", -1))
            except OSError:
                _kill_all_and_exit()
            continue

        req_fd, res_wfd = fds[0], fds[1]
        _reap_finished()
        pid = os.fork()
        if pid == 0:
            # 孙进程：独立 setsid 进程组，关闭 zygote_sock，执行完任务即 os._exit(0)。
            try:
                os.setsid()
            except OSError:
                pass
            with contextlib.suppress(Exception):
                zygote_sock.close()
            try:
                os.lseek(req_fd, 0, os.SEEK_SET)
                req_raw = _read_all_fd(req_fd)
            finally:
                with contextlib.suppress(OSError):
                    os.close(req_fd)
            try:
                task = json.loads(req_raw.decode("utf-8"))
                out_obj = _run_grandchild_task(task, claude_mod, login_env, base_env, init_cwd)
            except BaseException as exc:
                out_obj = {"ok": False, "error": WireError("EINTERNAL", f"Zygote 孙进程异常：{exc}").to_dict()}
            try:
                payload = json.dumps(out_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                _write_all_fd(res_wfd, payload)
            except OSError:
                pass
            finally:
                with contextlib.suppress(OSError):
                    os.close(res_wfd)
            os._exit(0)
        else:
            active_grandchildren.add(pid)
            with contextlib.suppress(OSError):
                os.close(req_fd)
            with contextlib.suppress(OSError):
                os.close(res_wfd)
            try:
                zygote_sock.sendall(struct.pack("<q", pid))
            except OSError:
                _kill_all_and_exit()


class ZygoteClient:
    """父进程侧经 AF_UNIX socketpair 与单线程 Zygote 通信的线程安全客户端。"""

    def __init__(self, parent_sock: socket.socket, zygote_pid: int):
        self._sock = parent_sock
        self.zygote_pid = zygote_pid
        self._lock = threading.Lock()
        self._closed = False

    def run_task(self, task: dict, timeout_s: float) -> dict:
        req_bytes = json.dumps(task, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        req_fd = _create_anonymous_memfd(req_bytes)
        res_rfd, res_wfd = os.pipe()
        os.set_inheritable(res_rfd, False)
        os.set_inheritable(res_wfd, False)
        grandchild_pid = -1
        try:
            with self._lock:
                if self._closed:
                    raise WireError("ESHUTDOWN", "Sidecar Zygote 正在关闭")
                fd_array = array.array("i", [req_fd, res_wfd])
                self._sock.sendmsg(
                    [b"FORK0001"],
                    [(socket.SOL_SOCKET, socket.SCM_RIGHTS, fd_array)],
                )
                reply = b""
                while len(reply) < 8:
                    chunk = self._sock.recv(8 - len(reply))
                    if not chunk:
                        raise WireError("EZYGOTE", "Zygote 通道意外关闭")
                    reply += chunk
                grandchild_pid = struct.unpack("<q", reply)[0]
        finally:
            with contextlib.suppress(OSError):
                os.close(req_fd)
            with contextlib.suppress(OSError):
                os.close(res_wfd)

        if grandchild_pid <= 0:
            with contextlib.suppress(OSError):
                os.close(res_rfd)
            raise WireError("EZYGOTE", "Zygote fork 孙进程失败")

        poller = select.poll()
        poller.register(res_rfd, select.POLLIN)
        deadline = time.monotonic() + max(0.05, timeout_s)
        chunks = []
        timed_out = False
        try:
            while True:
                remain = deadline - time.monotonic()
                if remain <= 0:
                    timed_out = True
                    break
                events = poller.poll(int(min(remain, 0.2) * 1000))
                if not events:
                    continue
                try:
                    data = os.read(res_rfd, 65536)
                except OSError:
                    break
                if not data:
                    break
                chunks.append(data)
        finally:
            with contextlib.suppress(OSError):
                os.close(res_rfd)

        if timed_out:
            # 超时立即向独立 setsid 孙进程组发 SIGKILL 瞬收整个后代进程树。
            with contextlib.suppress(OSError):
                os.killpg(grandchild_pid, signal.SIGKILL)
            with contextlib.suppress(OSError):
                os.kill(grandchild_pid, signal.SIGKILL)
            raise WireError("ETIMEDOUT", f"隔离执行超时（{int(timeout_s * 1000)}ms）")

        raw = b"".join(chunks)
        if not raw:
            raise WireError("ECRASH", "隔离执行子进程异常崩溃（未返回结果，Sidecar 主进程未受影响）")
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            raise WireError("EPROTO", f"隔离执行返回无效 JSON：{exc}") from exc

    def close(self):
        with self._lock:
            self._closed = True
            with contextlib.suppress(OSError):
                self._sock.close()
        if self.zygote_pid > 1:
            with contextlib.suppress(OSError):
                os.kill(self.zygote_pid, signal.SIGTERM)
            deadline = time.monotonic() + 0.5
            while time.monotonic() < deadline:
                try:
                    pid, _ = os.waitpid(self.zygote_pid, os.WNOHANG)
                    if pid == self.zygote_pid:
                        return
                except ChildProcessError:
                    return
                time.sleep(0.02)
            with contextlib.suppress(OSError):
                os.kill(self.zygote_pid, signal.SIGKILL)
            with contextlib.suppress(ChildProcessError, OSError):
                os.waitpid(self.zygote_pid, 0)


# ============================================================================
# 3. 舱壁 1：单进程唯一 1 个 inotify fd + 40ms 微批 + v9fs 自适应 stat + 溢出对账
# ============================================================================


class InotifyHub:
    """进程内唯一 1 个 inotify fd 管理器，严格禁止每会话开独立 inotify fd。"""

    def __init__(self, on_dispatch):
        self._on_dispatch = on_dispatch
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._wake_r, self._wake_w = os.pipe()
        os.set_blocking(self._wake_r, False)
        os.set_blocking(self._wake_w, False)
        os.set_inheritable(self._wake_r, False)
        os.set_inheritable(self._wake_w, False)

        self._libc = _get_libc()
        self._inotify_fd = -1
        if self._libc is not None:
            fn = getattr(self._libc, "inotify_init1", None)
            if fn is not None:
                fn.argtypes = [ctypes.c_int]
                fn.restype = ctypes.c_int
                fd = fn(IN_NONBLOCK | IN_CLOEXEC)
                if fd >= 0:
                    self._inotify_fd = fd

        self._dir_to_wd = {}  # dir_path -> (wd, ref_count)
        self._wd_to_dir = {}  # wd -> dir_path
        self._dir_subs = {}   # dir_path -> set[sub_id]
        self._sub_meta = {}   # sub_id -> dict(dir_path, file_path, fallback, last_stat, last_change_at, next_stat_at)
        self.pending_dirty = {}       # sub_id -> ready_at (monotonic)
        self._last_dispatched = {}    # sub_id -> last_dispatch_monotonic
        self.overflow_reconciles = 0
        self._thread = None

    def start(self):
        self._thread = threading.Thread(target=self._run_loop, name="sidecar-bulkhead1-inotify", daemon=True)
        self._thread.start()

    def _wake(self):
        with contextlib.suppress(OSError):
            os.write(self._wake_w, b"\x01")

    def _add_watch_dir_locked(self, dir_path: str) -> bool:
        if self._inotify_fd < 0 or self._libc is None:
            return False
        if dir_path in self._dir_to_wd:
            wd, ref = self._dir_to_wd[dir_path]
            self._dir_to_wd[dir_path] = (wd, ref + 1)
            return True
        fn = getattr(self._libc, "inotify_add_watch", None)
        if fn is None:
            return False
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
        fn.restype = ctypes.c_int
        ctypes.set_errno(0)
        wd = fn(self._inotify_fd, os.fsencode(dir_path), IN_WATCH_MASK)
        if wd < 0:
            err = ctypes.get_errno()
            if err in (errno.ENOSPC, errno.EMFILE, errno.EACCES, errno.ENOSYS, errno.ENOENT):
                return False
            return False
        self._dir_to_wd[dir_path] = (wd, 1)
        self._wd_to_dir[wd] = dir_path
        return True

    def _rm_watch_dir_locked(self, dir_path: str):
        entry = self._dir_to_wd.get(dir_path)
        if entry is None:
            return
        wd, ref = entry
        if ref > 1:
            self._dir_to_wd[dir_path] = (wd, ref - 1)
            return
        self._dir_to_wd.pop(dir_path, None)
        self._wd_to_dir.pop(wd, None)
        if self._inotify_fd >= 0 and self._libc is not None:
            fn = getattr(self._libc, "inotify_rm_watch", None)
            if fn is not None:
                fn.argtypes = [ctypes.c_int, ctypes.c_int]
                fn.restype = ctypes.c_int
                with contextlib.suppress(Exception):
                    fn(self._inotify_fd, wd)

    @staticmethod
    def _stat_tuple(file_path):
        if not file_path:
            return None
        try:
            st = os.stat(file_path)
            return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
        except OSError:
            return None

    def register(self, sub_id: str, file_path, preserve_dirty: bool = False, only_if_present: bool = False):
        dir_path = os.path.dirname(file_path) if file_path else None
        now = time.monotonic()
        with self._lock:
            if only_if_present and sub_id not in self._sub_meta:
                return
            saved_dirty = self.pending_dirty.get(sub_id) if preserve_dirty else None
            self._unregister_locked(sub_id)
            fallback = True
            if dir_path and os.path.isdir(dir_path) and not _is_polling_fs_path(dir_path):
                if self._add_watch_dir_locked(dir_path):
                    fallback = False
                    self._dir_subs.setdefault(dir_path, set()).add(sub_id)
            self._sub_meta[sub_id] = {
                "dir_path": dir_path if not fallback else None,
                "file_path": file_path,
                "fallback": fallback,
                "last_stat": self._stat_tuple(file_path),
                "last_change_at": now,
                "next_stat_at": now + ACTIVE_STAT_INTERVAL_SECONDS,
            }
            if saved_dirty is not None:
                self.pending_dirty[sub_id] = saved_dirty
        self._wake()

    def update_path(self, sub_id: str, file_path):
        with self._lock:
            meta = self._sub_meta.get(sub_id)
            if meta is not None and meta["file_path"] == file_path and not meta["fallback"]:
                return
        self.register(sub_id, file_path)

    def _unregister_locked(self, sub_id: str):
        meta = self._sub_meta.pop(sub_id, None)
        self.pending_dirty.pop(sub_id, None)
        self._last_dispatched.pop(sub_id, None)
        if meta and meta["dir_path"]:
            d = meta["dir_path"]
            subs = self._dir_subs.get(d)
            if subs is not None:
                subs.discard(sub_id)
                if not subs:
                    self._dir_subs.pop(d, None)
            self._rm_watch_dir_locked(d)

    def unregister(self, sub_id: str):
        with self._lock:
            self._unregister_locked(sub_id)
        self._wake()

    def fallback_watch_count(self) -> int:
        with self._lock:
            return sum(1 for m in self._sub_meta.values() if m["fallback"])

    def _mark_dirty_locked(self, sub_id: str, now: float):
        # Leading + Trailing 40ms 微批：空闲后首次写入立即派发（保障 P95 < 50ms），
        # 40ms 窗口内高频连续写入合并至窗口末尾批量派发一次。
        last_sent = self._last_dispatched.get(sub_id, 0.0)
        elapsed = now - last_sent
        ready_at = now if elapsed >= BATCH_WINDOW_SECONDS else (last_sent + BATCH_WINDOW_SECONDS)
        existing = self.pending_dirty.get(sub_id)
        if existing is None or ready_at < existing:
            self.pending_dirty[sub_id] = ready_at

    def handle_raw_event(self, wd: int, mask: int, name: bytes):
        now = time.monotonic()
        with self._lock:
            if mask & IN_Q_OVERFLOW:
                # 溢出全量 stat 对账一次，确保零丢事件。
                self.overflow_reconciles += 1
                for sub_id, meta in self._sub_meta.items():
                    meta["last_stat"] = self._stat_tuple(meta["file_path"])
                    meta["last_change_at"] = now
                    self._mark_dirty_locked(sub_id, now)
                return
            dir_path = self._wd_to_dir.get(wd)
            if not dir_path:
                return
            subs = self._dir_subs.get(dir_path)
            if not subs:
                return
            event_name = name.rstrip(b"\x00").decode("utf-8", errors="replace") if name else ""
            for sub_id in list(subs):
                meta = self._sub_meta.get(sub_id)
                if meta is None:
                    continue
                fp = meta["file_path"]
                if event_name and fp and os.path.basename(fp) != event_name:
                    continue
                meta["last_change_at"] = now
                self._mark_dirty_locked(sub_id, now)

    def _drain_inotify_fd(self):
        if self._inotify_fd < 0:
            return
        while True:
            try:
                buf = os.read(self._inotify_fd, 65536)
            except BlockingIOError:
                break
            except OSError:
                break
            if not buf:
                break
            pos = 0
            header_size = struct.calcsize("<iIII")
            while pos + header_size <= len(buf):
                wd, mask, _cookie, name_len = struct.unpack_from("<iIII", buf, pos)
                pos += header_size
                name = buf[pos : pos + name_len]
                pos += name_len
                self.handle_raw_event(wd, mask, name)

    def _poll_fallback_stats(self, now: float):
        upgrade_candidates = []
        with self._lock:
            for sub_id, meta in list(self._sub_meta.items()):
                if not meta["fallback"]:
                    continue
                if now < meta["next_stat_at"]:
                    continue
                if not meta["file_path"]:
                    # 新建会话订阅时转录文件尚未落盘：周期唤醒解析尝试定位文件并升级为 inotify。
                    self._mark_dirty_locked(sub_id, now)
                    interval = _adaptive_stat_interval(now - meta["last_change_at"])
                    meta["next_stat_at"] = now + interval
                    continue
                cur_stat = self._stat_tuple(meta["file_path"])
                if cur_stat != meta["last_stat"]:
                    meta["last_stat"] = cur_stat
                    meta["last_change_at"] = now
                    self._mark_dirty_locked(sub_id, now)
                    if cur_stat is not None:
                        upgrade_candidates.append((sub_id, meta["file_path"]))
                interval = _adaptive_stat_interval(now - meta["last_change_at"])
                meta["next_stat_at"] = now + interval
        for sub_id, fp in upgrade_candidates:
            d = os.path.dirname(fp)
            if d and os.path.isdir(d) and not _is_polling_fs_path(d):
                self.register(sub_id, fp, preserve_dirty=True, only_if_present=True)

    def _compute_poll_timeout_ms(self, now: float) -> int:
        earliest = now + 0.5
        with self._lock:
            for ready_at in self.pending_dirty.values():
                if ready_at < earliest:
                    earliest = ready_at
            for meta in self._sub_meta.values():
                if meta["fallback"] and meta["next_stat_at"] < earliest:
                    earliest = meta["next_stat_at"]
        return max(1, int(max(0.001, earliest - now) * 1000))

    def _run_loop(self):
        poller = select.poll()
        poller.register(self._wake_r, select.POLLIN)
        if self._inotify_fd >= 0:
            poller.register(self._inotify_fd, select.POLLIN)

        while not self._stop.is_set():
            now = time.monotonic()
            timeout_ms = self._compute_poll_timeout_ms(now)
            try:
                events = poller.poll(timeout_ms)
            except InterruptedError:
                continue
            for fd, _rev in events:
                if fd == self._wake_r:
                    while True:
                        try:
                            if not os.read(self._wake_r, 4096):
                                break
                        except BlockingIOError:
                            break
                        except OSError:
                            break
                elif fd == self._inotify_fd:
                    self._drain_inotify_fd()

            now = time.monotonic()
            self._poll_fallback_stats(now)
            due = []
            with self._lock:
                for sub_id, ready_at in list(self.pending_dirty.items()):
                    if ready_at <= now:
                        self.pending_dirty.pop(sub_id, None)
                        self._last_dispatched[sub_id] = now
                        due.append(sub_id)
            for sub_id in due:
                with contextlib.suppress(Exception):
                    self._on_dispatch(sub_id)

    def close(self):
        self._stop.set()
        self._wake()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=1.0)
        with self._lock:
            for d in list(self._dir_to_wd.keys()):
                self._dir_to_wd[d] = (self._dir_to_wd[d][0], 1)
                self._rm_watch_dir_locked(d)
            if self._inotify_fd >= 0:
                with contextlib.suppress(OSError):
                    os.close(self._inotify_fd)
                self._inotify_fd = -1
        with contextlib.suppress(OSError):
            os.close(self._wake_r)
        with contextlib.suppress(OSError):
            os.close(self._wake_w)


# ============================================================================
# 4. 双层分离有界工作集：不可驱逐 SessionControlBlock + LRU ParsedTranscriptCache
# ============================================================================


class SessionControlBlock:
    """不可驱逐轻量控制块（< 4 KiB），托管编辑 flock fd、未决跨步事务与文件水位，绝不进 LRU。"""

    def __init__(self, sub_id: str, session_id: str, native_id: str, cli: str, transcript_path, offset: int, inode: int):
        self.sub_id = sub_id
        self.session_id = session_id
        self.native_id = native_id
        self.cli = cli
        self.transcript_path = transcript_path
        self.st_dev = 0
        self.st_ino = int(inode or 0)
        self.last_offset = int(offset or 0)
        # OPT-046（Neon N-02）：emitted_offset 记录已实际向 Rust 推送并提交的偏移水位；
        # 非消息行推进 last_offset 时不推进 emitted_offset，确保下条 shared_delta 的 base_offset 与 Rust 严格连续。
        self.emitted_offset = int(offset or 0)
        self.last_mtime_ns = 0
        self.held_edit_lock_fd = None
        self.held_edit_lock_gen = 0
        self.edit_lock_txn_counted = False
        self.active_cross_step_txns = 0
        self.initialized = False
        self.baseline_sent = False
        # OPT-046（MUST-1）：单会话全量快照超过 32 MiB 触发 shared_frame_too_large 降级后置位，
        # 阻断后续纯追加继续发送无基线 shared_delta 或反复触发 Zygote 全量重扫风暴；文件截断/换 inode 或显式重载后清除。
        self.snapshot_oversized_degraded = False
        self.init_request = None
        self.clients = {}
        self.pending = []
        self.native_control = {}
        self.compaction_screen_active = False
        self.compaction_ended_at = None
        self.pre_compacting_status = None
        self.compaction_expire_timer = None
        self.model = ""
        self.effort = ""
        self.permission_mode = None
        self.cut_before = None
        self.streaming_large = False
        self.large_history_head = None
        self.large_tail_meta = {}
        self.large_message_count = 0
        self.large_last_turn_owner = None
        self.large_seen_tail_uuids = OrderedDict()
        self.unwatched = False
        self.in_flight_parse = False
        self.reparse_needed = False
        self.lock = threading.Lock()

    def release_held_lock(self):
        fd = self.held_edit_lock_fd
        self.held_edit_lock_fd = None
        self.held_edit_lock_gen += 1
        if fd is not None:
            with contextlib.suppress(OSError):
                os.close(fd)

    def cancel_compaction_expire_timer(self):
        timer = self.compaction_expire_timer
        self.compaction_expire_timer = None
        if timer is not None:
            with contextlib.suppress(Exception):
                timer.cancel()


class ParsedTranscriptCache:
    """可驱逐解析结果 LRU 缓存：严格受 max_entries=8 且 max_estimated_bytes=32 MiB 双上限约束。"""

    def __init__(self, max_entries=MAX_CACHE_ENTRIES, max_bytes=MAX_CACHE_ESTIMATED_BYTES):
        self._max_entries = max_entries
        self._max_bytes = max_bytes
        self._lock = threading.Lock()
        self._entries = OrderedDict()  # key -> (reader, estimated_bytes)
        self._total_bytes = 0

    @staticmethod
    def estimate_reader_bytes(reader, file_size_bytes: int) -> int:
        # 结合原始文件大小与内存中规范化消息条数估算实际工作集，防止大量短行撑爆 VmRSS。
        msg_count = len(getattr(reader, "all_messages", ()))
        py_est = msg_count * 768
        return max(int(file_size_bytes), py_est)

    def get(self, key: str):
        with self._lock:
            item = self._entries.get(key)
            if item is None:
                return None
            self._entries.move_to_end(key)
            return item[0]

    def put(self, key: str, reader, estimated_bytes: int) -> bool:
        """写入或更新 LRU 缓存；单会话 > 16 MiB 直接拒绝驻留（流式直发）。"""
        if estimated_bytes > STREAM_THRESHOLD_BYTES:
            self.remove(key)
            return False
        evicted = False
        with self._lock:
            old = self._entries.pop(key, None)
            if old is not None:
                self._total_bytes = max(0, self._total_bytes - old[1])
            self._entries[key] = (reader, estimated_bytes)
            self._total_bytes += estimated_bytes
            while len(self._entries) > self._max_entries or self._total_bytes > self._max_bytes:
                _, (ev_reader, ev_bytes) = self._entries.popitem(last=False)
                self._total_bytes = max(0, self._total_bytes - ev_bytes)
                # 绝不关闭 SessionControlBlock 托管的编辑锁，只断开缓存对象引用。
                if hasattr(ev_reader, "_held_edit_lock"):
                    ev_reader._held_edit_lock = None
                evicted = True
        if evicted:
            gc.collect(0)
            _malloc_trim()
        return True

    def remove(self, key: str):
        removed = False
        with self._lock:
            old = self._entries.pop(key, None)
            if old is not None:
                self._total_bytes = max(0, self._total_bytes - old[1])
                if hasattr(old[0], "_held_edit_lock"):
                    old[0]._held_edit_lock = None
                removed = True
        if removed:
            gc.collect(0)
            _malloc_trim()

    def stats(self):
        with self._lock:
            return len(self._entries), self._total_bytes


# ============================================================================
# 5. 唯一 fd 4 优先级帧写入器与 Sidecar 核心调度器
# ============================================================================


class FrameWriter:
    """进程内唯一操作 fd 4 的严格 FIFO 专用写线程，保证同会话事件序与事件-响应因果序绝不乱序且关停零崩溃。

    OPT-046（MUST-1）：在出站序列化点强制执行 `max_frame_bytes`（默认 32 MiB，与 Rust `SIDECAR_MAX_FRAME_BYTES` 对齐），
    单会话响应超限转结构化 `ETOOLARGE(413)` 错误帧、单会话事件超限转 `shared_frame_too_large` 隔离降级帧，
    绝不向共享 `fd 4` 写入超过上限的裸帧冲断同实例健康兄弟订阅与并发 RPC。
    """

    def __init__(self, fd: int, max_frame_bytes: int = MAX_FRAME_BYTES):
        self._fd = fd
        self._max_frame_bytes = max(4096, int(max_frame_bytes))
        self._queue = queue.Queue()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="sidecar-fd4-writer", daemon=True)
        self._thread.start()

    @property
    def max_frame_bytes(self) -> int:
        return self._max_frame_bytes

    def send(self, frame_obj: dict, high_priority: bool = True) -> bool:
        _ = high_priority
        raw = (json.dumps(frame_obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        if len(raw) > self._max_frame_bytes:
            actual_bytes = len(raw)
            del raw
            gc.collect(0)
            _malloc_trim()
            if frame_obj.get("frame") == "response":
                fallback = {
                    "frame": "response",
                    "id": frame_obj.get("id", 0),
                    "ok": False,
                    "result": {},
                    "error": WireError(
                        "ETOOLARGE",
                        f"Sidecar 响应帧超出单帧上限（{actual_bytes} > {self._max_frame_bytes} 字节）",
                        not_sent=False,
                        http_status=413,
                    ).to_dict(),
                }
            else:
                orig_payload = frame_obj.get("payload") if isinstance(frame_obj.get("payload"), dict) else {}
                fallback = {
                    "frame": "event",
                    "sub_id": frame_obj.get("sub_id", ""),
                    "session_id": frame_obj.get("session_id", ""),
                    "event_type": "shared_frame_too_large",
                    "offset": frame_obj.get("offset"),
                    "inode": frame_obj.get("inode"),
                    "payload": {
                        "type": "shared_frame_too_large",
                        "original_event_type": frame_obj.get("event_type", ""),
                        "native_id": str(orig_payload.get("native_id") or ""),
                        "frame_bytes": actual_bytes,
                        "max_frame_bytes": self._max_frame_bytes,
                        "code": "ETOOLARGE",
                        "http_status": 413,
                        "message": f"单会话推送帧超出 Sidecar 单帧上限（{actual_bytes} > {self._max_frame_bytes} 字节），已单会话隔离降级以保护同实例其他会话",
                    },
                }
            fb_raw = (json.dumps(fallback, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
            self._queue.put(fb_raw)
            return False
        self._queue.put(raw)
        return True

    def _run(self):
        while True:
            raw = self._queue.get()
            if raw is None:
                return
            large = len(raw) >= 4 * 1024 * 1024
            try:
                _write_all_fd(self._fd, raw)
            except OSError:
                return
            finally:
                del raw
                if large:
                    gc.collect(0)
                    _malloc_trim()

    def close(self):
        if not self._stop.is_set():
            self._stop.set()
            self._queue.put(None)
            self._thread.join(timeout=2.0)


class SidecarServer:
    """三舱壁多路复用 Sidecar 服务主控器。"""

    def __init__(self, fd_in: int, fd_out: int, prefetched: bytes, claude_mod, zygote: ZygoteClient, login_env: dict, base_env: dict, init_cwd: str):
        self._fd_in = fd_in
        self._fd_out = fd_out
        self._prefetched = prefetched
        self._claude = claude_mod
        self._zygote = zygote
        self._login_env = login_env
        self._base_env = base_env
        self._init_cwd = init_cwd
        self._shutting_down = threading.Event()

        self._writer = FrameWriter(fd_out)
        self._script_cache = OrderedDict()  # sha -> script_source (上限 64)
        self._script_lock = threading.Lock()

        self._control_blocks = {}  # sub_id -> SessionControlBlock
        self._cb_lock = threading.Lock()
        self._fast_locks = OrderedDict()  # native_id -> threading.RLock（保证 Bulkhead 2 同会话快读串行）
        self._fast_locks_guard = threading.Lock()
        self._transcript_cache = ParsedTranscriptCache()
        self._sub_seq = 0

        # 舱壁 2：2 解析工作线程；舱壁 3：2 Zygote 调度线程
        self._bulkhead2 = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="sidecar-b2-parse")
        self._bulkhead3 = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="sidecar-b3-zygote")
        # 舱壁 1：单进程唯一 inotify 事件线程
        self._inotify = InotifyHub(on_dispatch=self._schedule_watch_parse)
        self._inotify.start()

    def _emit_response(self, req_id: int, ok: bool, result=None, error: WireError = None):
        frame = {
            "frame": "response",
            "id": req_id,
            "ok": bool(ok),
            "result": result if result is not None else {},
            "error": error.to_dict() if error is not None else None,
        }
        self._writer.send(frame, high_priority=True)

    def _emit_event(self, cb: SessionControlBlock, event_type: str, payload: dict, offset=None, inode=None) -> bool:
        frame = {
            "frame": "event",
            "sub_id": cb.sub_id,
            "session_id": cb.session_id,
            "event_type": event_type,
            "offset": offset,
            "inode": inode,
            "payload": payload,
        }
        return self._writer.send(frame, high_priority=(event_type != "shared_snapshot"))

    @staticmethod
    def _record_transcript_emit_result(
        cb: SessionControlBlock, event_type: str, sent: bool, new_offset: int
    ) -> bool:
        """OPT-046（R2-MUST-1）：统一收敛全部 shared_snapshot / shared_delta 发帧后的控制块偏移与降级状态。
        绝不在 _emit_event 返回 True 前提前推进 cb.emitted_offset；凡被 FrameWriter 拦截降级为 shared_frame_too_large
        （sent == False），一律同步置位 baseline_sent=False、emitted_offset=0、snapshot_oversized_degraded=True，
        与 Rust peer.rs 的 snapshot_oversized_degraded 屏障 100% 对称，彻底杜绝断层 shared_delta 导致会话永久失同步。"""
        if event_type not in ("shared_snapshot", "shared_delta"):
            return sent
        if sent:
            cb.baseline_sent = True
            cb.emitted_offset = new_offset
            cb.snapshot_oversized_degraded = False
        else:
            cb.baseline_sent = False
            cb.emitted_offset = 0
            cb.snapshot_oversized_degraded = True
        return sent

    def _claude_config_root(self) -> Path:
        raw = self._login_env.get("CLAUDE_CONFIG_DIR") or os.environ.get("CLAUDE_CONFIG_DIR")
        if raw:
            return Path(raw).expanduser().resolve()
        home_raw = self._login_env.get("HOME") or os.environ.get("HOME")
        base_home = Path(home_raw) if home_raw else Path.home()
        return (base_home / ".claude").resolve()

    def _get_fast_lock(self, native_id: str) -> threading.RLock:
        with self._fast_locks_guard:
            lock = self._fast_locks.get(native_id)
            if lock is None:
                lock = threading.RLock()
                self._fast_locks[native_id] = lock
                while len(self._fast_locks) > 128:
                    self._fast_locks.popitem(last=False)
            else:
                self._fast_locks.move_to_end(native_id)
            return lock

    def _resolve_transcript_path(self, cb: SessionControlBlock, allow_inotify_update: bool = True):
        if cb.transcript_path and os.path.exists(cb.transcript_path):
            return Path(cb.transcript_path)
        root = self._claude_config_root()
        paths = list((root / "projects").glob(f"*/{cb.native_id}.jsonl"))
        if paths:
            cb.transcript_path = str(paths[0])
            if allow_inotify_update and not cb.unwatched:
                self._inotify.update_path(cb.sub_id, cb.transcript_path)
            return paths[0]
        return Path(cb.transcript_path) if cb.transcript_path else None

    def _borrow_watch_reader(self, cb: SessionControlBlock):
        cache_key = f"watch:{cb.sub_id}"
        reader = self._transcript_cache.get(cache_key)
        rebuilt = False
        if reader is None:
            reader = self._claude.SdkReader(cb.cli, cb.native_id)
            reader.root = self._claude_config_root()
            if cb.transcript_path:
                reader.log_path = Path(cb.transcript_path)
            if cb.init_request is not None:
                reader.initialize(copy.deepcopy(cb.init_request))
            # OPT-046（MUST-3）：无条件用控制块当前真源深拷贝覆盖 clients / pending（严禁 if cb.pending: 判真跳过），
            # 彻底杜绝已放弃的 pending 意图与陈旧 clients 在 LRU 驱逐重建后复活。
            reader.clients = copy.deepcopy(cb.clients)
            reader.pending = copy.deepcopy(cb.pending)
            _hydrate_reader_from_control(
                reader,
                cb.native_control,
                init_request=copy.deepcopy(cb.init_request),
                preserve_compaction_state=True,
                permission_mode=cb.permission_mode,
                effort=cb.effort,
            )
            reader.compaction_screen_active = cb.compaction_screen_active
            reader.compaction_ended_at = cb.compaction_ended_at
            reader.initialized = cb.initialized
            rebuilt = True
        elif cb.transcript_path and not reader.log_path:
            reader.log_path = Path(cb.transcript_path)
        reader._held_edit_lock = cb.held_edit_lock_fd
        return cache_key, reader, rebuilt

    def _sync_cb_from_reader(
        self,
        cb: SessionControlBlock,
        reader,
        cache_key: str,
        file_size: int,
        sync_file_watermark: bool = True,
        skip_cache_put: bool = False,
    ):
        # OPT-046（MUST-4 / Helium M2）：<= 16 MiB 路径变更编辑锁 fd 时同步递增 held_edit_lock_gen，
        # 彻底杜绝跨 16 MiB 边界释放后 POSIX 复用同一 fd 触发的异步校验 ABA 错释活锁或双计数泄漏。
        new_lock_fd = reader._held_edit_lock
        if cb.held_edit_lock_fd != new_lock_fd:
            cb.held_edit_lock_fd = new_lock_fd
            cb.held_edit_lock_gen += 1
        reader._held_edit_lock = None
        if reader.log_path:
            cb.transcript_path = str(reader.log_path)
        if sync_file_watermark and (reader.log_identity is not None or reader.log_offset > 0):
            if reader.log_identity:
                cb.st_dev, cb.st_ino = reader.log_identity
            cb.last_offset = reader.log_offset
            cb.last_mtime_ns = reader.log_mtime or 0
            cb.large_message_count = len(reader.messages)
        cb.streaming_large = False
        cb.clients = copy.deepcopy(reader.clients)
        cb.pending = copy.deepcopy(reader.pending)
        cb.native_control = copy.deepcopy(reader.control_projection())
        cb.compaction_screen_active = bool(getattr(reader, "compaction_screen_active", False))
        cb.compaction_ended_at = getattr(reader, "compaction_ended_at", None)
        # OPT-046（Neon N-03）：仅当 reader 显式设置了 cut_before 或已实际读盘（log_offset > 0）时才同步
        # cb.cut_before，防止 LRU 驱逐重建空 SdkReader 在轻量控制调用后将已保存的 cut_before 静默抹为 None。
        reader_cut = getattr(getattr(reader, "history", None), "cut_before", None)
        if reader_cut is not None or reader.log_offset > 0:
            cb.cut_before = reader_cut
        if not skip_cache_put:
            est = ParsedTranscriptCache.estimate_reader_bytes(reader, file_size)
            self._transcript_cache.put(cache_key, reader, est)

    def _schedule_watch_parse(self, sub_id: str):
        with self._cb_lock:
            cb = self._control_blocks.get(sub_id)
        if cb is None or cb.unwatched or self._shutting_down.is_set():
            return
        with cb.lock:
            if cb.in_flight_parse:
                cb.reparse_needed = True
                return
            cb.in_flight_parse = True
        self._bulkhead2.submit(self._run_watch_parse, cb)

    def _run_watch_parse(self, cb: SessionControlBlock):
        while True:
            try:
                self._parse_watch_once(cb, force_snapshot=False)
            except Exception:
                pass
            with cb.lock:
                if cb.reparse_needed and not cb.unwatched and not self._shutting_down.is_set():
                    cb.reparse_needed = False
                    continue
                cb.in_flight_parse = False
                return

    def _stream_large_full_snapshot(self, cb: SessionControlBlock, log_path: Path, st):
        out = self._zygote.run_task(
            {
                "kind": "stream_read_history",
                "cli": cb.cli,
                "native_id": cb.native_id,
                "transcript_path": str(log_path),
                "cut_before": cb.cut_before,
                "request": {
                    "clients": copy.deepcopy(cb.clients),
                    "pending": copy.deepcopy(cb.pending),
                    "native_control": copy.deepcopy(cb.native_control),
                    "init_request": copy.deepcopy(cb.init_request),
                    "model": cb.model,
                    "effort": cb.effort,
                    "permission_mode": cb.permission_mode,
                },
            },
            timeout_s=30.0,
        )
        if out.get("ok"):
            cb.st_dev = st.st_dev
            cb.st_ino = int(out.get("inode") or st.st_ino)
            cb.last_offset = int(out.get("offset") or st.st_size)
            cb.last_mtime_ns = st.st_mtime_ns
            cb.streaming_large = True
            cb.large_history_head = out.get("history_head")
            cb.large_tail_meta = copy.deepcopy(out.get("tail_meta") or {})
            # OPT-046（MUST-3 / Neon MUST-FIX-2）：将 Zygote 核销后的 clients/pending/native_control 深拷贝回写控制块，
            # 防止后续 shared_delta / _emit_large_meta_delta 用陈旧 cb.pending 复活已落盘意图或丢失新 clients 映射。
            if isinstance(cb.large_tail_meta.get("clients"), dict):
                cb.clients = copy.deepcopy(cb.large_tail_meta["clients"])
            if isinstance(cb.large_tail_meta.get("pending"), list):
                cb.pending = copy.deepcopy(cb.large_tail_meta["pending"])
            if isinstance(cb.large_tail_meta.get("native_control"), dict):
                cb.native_control = copy.deepcopy(cb.large_tail_meta["native_control"])
            # OPT-046（Neon N2-01）：全量快照已将压缩结算离场（非 running）时，同步清理旧 ended_at/定时器与
            # pre_compacting_status，防止 5.05s 后旧定时器误发冗余 delta 或污染下一轮压缩退出状态。
            if (cb.native_control.get("compaction") or {}).get("state") != "running":
                cb.compaction_ended_at = None
                cb.pre_compacting_status = None
                cb.cancel_compaction_expire_timer()
            cb.large_message_count = int(out.get("message_count") or 0)
            cb.large_last_turn_owner = out.get("last_turn_owner")
            # OPT-046（Neon F-01 / Helium S-04）：回写 Zygote 判定后的有效 cut_before，
            # 新分支脱离旧回退点后自动清零，恢复后续追加的 O(1) pread shared_delta。
            cb.cut_before = out.get("cut_before")
            cb.large_seen_tail_uuids.clear()
            for uid in out.get("seen_tail_uuids") or []:
                cb.large_seen_tail_uuids[uid] = True
            result_payload = out.pop("result")
            sent = self._emit_event(cb, "shared_snapshot", result_payload, offset=cb.last_offset, inode=cb.st_ino)
            self._record_transcript_emit_result(cb, "shared_snapshot", sent, cb.last_offset)
            del result_payload
        del out
        gc.collect(0)
        _malloc_trim()

    def _emit_large_meta_delta(self, cb: SessionControlBlock):
        """OPT-046（Neon F-03 / N-02 / R2-MUST-1）：> 16 MiB 会话在文件无新增消息行时（如 sdk_abandon / sdk_signal / sdk_command_result），
        通过 0 消息 shared_delta 立即同步 pending / native_control / native_status；
        base_offset 严格取 cb.emitted_offset，仅在 _emit_event 返回 True 后由 _record_transcript_emit_result 推进 emitted_offset，
        超限时立刻置位 snapshot_oversized_degraded 屏障。"""
        if cb.snapshot_oversized_degraded or not cb.baseline_sent or not cb.st_ino:
            return
        meta = copy.deepcopy(cb.large_tail_meta)
        meta["pending"] = copy.deepcopy(cb.pending)
        meta["clients"] = copy.deepcopy(cb.clients)
        if cb.native_control:
            meta["native_control"] = copy.deepcopy(cb.native_control)
        if cb.large_history_head is not None:
            meta["history_head"] = cb.large_history_head
        cb.large_tail_meta = meta
        base_offset = cb.emitted_offset
        new_offset = cb.last_offset
        delta_payload = {
            "type": "shared_delta",
            "native_id": cb.native_id,
            "job_id": "",
            "base_offset": base_offset,
            "new_offset": new_offset,
            "inode": cb.st_ino,
            "appended_messages": [],
            "tail_meta": meta,
        }
        sent = self._emit_event(cb, "shared_delta", delta_payload, offset=new_offset, inode=cb.st_ino)
        self._record_transcript_emit_result(cb, "shared_delta", sent, new_offset)

    def _apply_large_compaction_status(self, cb: SessionControlBlock, is_running: bool):
        """维护 > 16 MiB 会话进入/退出压缩态时的 native_status，退出时按进入前非空快照还原而不盲写空 {}（Helium NEW-F2 / MUST-4）。"""
        cur_status = dict(cb.large_tail_meta.get("native_status") or {})
        if is_running:
            if cb.pre_compacting_status is None and cur_status and cur_status.get("state") != "compacting":
                cb.pre_compacting_status = dict(cur_status)
            cur_status.update(tempo="active", state="compacting", sessionAlive=False)
            cb.large_tail_meta["native_status"] = cur_status
        else:
            if cur_status.get("state") == "compacting":
                if cb.pre_compacting_status:
                    cb.large_tail_meta["native_status"] = dict(cb.pre_compacting_status)
                else:
                    cur_status.update(tempo="idle", state="idle", sessionAlive=False)
                    cb.large_tail_meta["native_status"] = cur_status
            cb.pre_compacting_status = None

    def _expire_large_compaction_if_due(self, cb: SessionControlBlock, emit_delta: bool = True) -> bool:
        """OPT-046（Helium NEW-F2）：在 > 16 MiB 会话无 compact_boundary 落盘时按 5s 阈值执行与 SdkReader.expire_compaction()
        一致的收敛，杜绝 compaction.state 永久卡死在 running 阻塞编辑与续发。"""
        if cb.compaction_ended_at is None or cb.compaction_screen_active:
            return False
        if time.monotonic() - cb.compaction_ended_at < 5.0:
            return False
        helper = self._claude.SdkReader(cb.cli, cb.native_id)
        helper.root = self._claude_config_root()
        helper.model = cb.model
        helper.effort = cb.effort
        helper.permission_mode = cb.permission_mode
        helper.compaction_screen_active = cb.compaction_screen_active
        helper.compaction_ended_at = cb.compaction_ended_at
        _hydrate_reader_from_control(
            helper,
            cb.native_control,
            init_request=cb.init_request,
            preserve_compaction_state=True,
            permission_mode=cb.permission_mode,
            effort=cb.effort,
        )
        helper.expire_compaction()
        cb.compaction_ended_at = helper.compaction_ended_at
        cb.native_control = helper.control_projection()
        cb.large_tail_meta["native_control"] = dict(cb.native_control)
        self._apply_large_compaction_status(cb, helper.compaction.get("state") == "running")
        cb.cancel_compaction_expire_timer()
        if emit_delta:
            self._emit_large_meta_delta(cb)
        return True

    def _schedule_large_compaction_expire(self, cb: SessionControlBlock):
        cb.cancel_compaction_expire_timer()
        if cb.compaction_ended_at is None or cb.compaction_screen_active:
            return
        delay = max(0.05, 5.05 - (time.monotonic() - cb.compaction_ended_at))

        def _on_timer():
            if self._shutting_down.is_set() or cb.unwatched:
                return
            with contextlib.suppress(RuntimeError):
                self._bulkhead2.submit(self._run_large_compaction_expire, cb)

        timer = threading.Timer(delay, _on_timer)
        timer.daemon = True
        cb.compaction_expire_timer = timer
        timer.start()

    def _run_large_compaction_expire(self, cb: SessionControlBlock):
        with cb.lock:
            if cb.unwatched or self._shutting_down.is_set():
                return
            self._expire_large_compaction_if_due(cb, emit_delta=True)

    def _parse_large_watch_append(self, cb: SessionControlBlock, log_path: Path, st) -> bool:
        """单会话 > 16 MiB 纯追加增量通道（OPT-046 Neon N-01/F-04 / Helium N-02/F-03 加固）：
        仅 pread [cb.last_offset, st.st_size) 完整新增行，严格校验线性父链（含显式 parentUuid: null 断链检测）、
        完整恢复 native_control 与 reply_owners 归属（保留多工具轮次 nativeReplyTo）、跳过纯非消息行不抹空 tail_meta；
        遇任何复杂分叉/回退/同大小重写/超大块一律转交 Zygote 孙进程流式全量直发，0 阻塞主进程、0 LRU 驻留。"""
        if cb.snapshot_oversized_degraded and st.st_ino == cb.st_ino and st.st_size >= cb.last_offset:
            cb.last_offset = st.st_size
            cb.last_mtime_ns = st.st_mtime_ns
            return False
        delta_bytes = st.st_size - cb.last_offset
        if delta_bytes <= 0:
            if st.st_mtime_ns != cb.last_mtime_ns:
                self._stream_large_full_snapshot(cb, log_path, st)
                return True
            return False
        if delta_bytes > 1024 * 1024:
            self._stream_large_full_snapshot(cb, log_path, st)
            return True
        try:
            fd = os.open(str(log_path), os.O_RDONLY)
            try:
                raw_chunk = os.pread(fd, delta_bytes, cb.last_offset)
            finally:
                os.close(fd)
        except OSError:
            return False
        last_nl = raw_chunk.rfind(b"\n")
        if last_nl < 0:
            return False
        complete_chunk = raw_chunk[: last_nl + 1]

        # 预检新增完整行：凡出现回退、压缩边界、重复 UUID、显式 parentUuid: null 断链或 parentUuid 指向历史更早非 head 祖先，
        # 立即交 Zygote 流式全量重算，严禁强挂旧 head 尾部损坏历史。
        expected_parent = cb.large_history_head
        batch_uuids = set()
        for raw_line in complete_chunk.splitlines():
            if not raw_line.strip():
                continue
            try:
                row = json.loads(raw_line)
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            if row.get("type") == "last-prompt" or row.get("subtype") == "compact_boundary":
                self._stream_large_full_snapshot(cb, log_path, st)
                return True
            if row.get("isSidechain"):
                continue
            uid = row.get("uuid")
            if not uid:
                continue
            if uid in cb.large_seen_tail_uuids or uid in batch_uuids:
                self._stream_large_full_snapshot(cb, log_path, st)
                return True
            is_history_node = row.get("type") in ("user", "assistant", "system", "attachment")
            has_parent_key = "parentUuid" in row
            parent = row.get("parentUuid")
            if is_history_node and expected_parent is not None:
                if has_parent_key and parent is None:
                    self._stream_large_full_snapshot(cb, log_path, st)
                    return True
                if parent is not None and parent != expected_parent and parent not in batch_uuids:
                    self._stream_large_full_snapshot(cb, log_path, st)
                    return True
            elif parent is not None and parent != expected_parent and parent not in batch_uuids:
                self._stream_large_full_snapshot(cb, log_path, st)
                return True
            batch_uuids.add(uid)
            if is_history_node:
                expected_parent = uid

        reader = self._claude.SdkReader(cb.cli, cb.native_id)
        reader.root = self._claude_config_root()
        reader.log_path = log_path
        reader.log_identity = (st.st_dev, st.st_ino)
        reader.log_offset = cb.last_offset
        reader.log_mtime = cb.last_mtime_ns
        reader.clients = copy.deepcopy(cb.clients)
        reader.pending = copy.deepcopy(cb.pending)
        _hydrate_reader_from_control(
            reader,
            cb.native_control,
            init_request=copy.deepcopy(cb.init_request),
            preserve_compaction_state=True,
            permission_mode=cb.permission_mode,
            effort=cb.effort,
        )
        reader.compaction_screen_active = cb.compaction_screen_active
        reader.compaction_ended_at = cb.compaction_ended_at
        reader.model = cb.model
        reader.initialized = cb.initialized
        if cb.large_history_head:
            reader.history.parents[cb.large_history_head] = None
            reader.history.head = cb.large_history_head
            if cb.large_last_turn_owner:
                reader.reply_owners[cb.large_history_head] = cb.large_last_turn_owner

        def _sink(frame_val):
            ftype = frame_val.get("type", "shared_event")
            self._emit_event(cb, ftype, frame_val, offset=reader.log_offset, inode=st.st_ino)

        with self._claude.scoped_emit_sink(_sink):
            reader.read_messages()
        if reader.log_offset <= cb.last_offset:
            return False
        if reader.history.cut_before is not None:
            self._stream_large_full_snapshot(cb, log_path, st)
            return True

        # 若新增行全为非消息控制/进度记录（messages 为空），仅推进文件水位（不推进 emitted_offset），
        # 绝不发空 delta 抹空 tail_meta，且下条真实 delta 的 base_offset 仍从 emitted_offset 连续衔接（Neon N-02）！
        if not reader.messages:
            cb.last_offset = reader.log_offset
            cb.last_mtime_ns = st.st_mtime_ns
            for uid in batch_uuids:
                cb.large_seen_tail_uuids[uid] = True
                while len(cb.large_seen_tail_uuids) > 64:
                    cb.large_seen_tail_uuids.popitem(last=False)
            return False

        prev_emitted_offset = cb.emitted_offset
        reader.expire_compaction()
        tail_meta, _ = reader.build_tail_meta()
        merged_meta = dict(cb.large_tail_meta)
        # 聚合类/上下文类字段在仅解析局部增量块时可能返回 None / {} / []，严禁用空值覆盖已有基线字段。
        preserve_nonempty = (
            "updated_at",
            "preview_basis",
            "first_tokens",
            "compaction_anchor",
            "context_configuration",
            "background_task_results",
        )
        for key, val in tail_meta.items():
            if key == "retired_usage":
                existing_ru = list(cb.large_tail_meta.get("retired_usage") or [])
                seen_ru = {item.get("uuid") for item in existing_ru if isinstance(item, dict) and item.get("uuid")}
                for item in val or []:
                    uid = item.get("uuid") if isinstance(item, dict) else None
                    if uid and uid not in seen_ru:
                        existing_ru.append(item)
                        seen_ru.add(uid)
                merged_meta["retired_usage"] = existing_ru
            elif key in preserve_nonempty and not val:
                if key in cb.large_tail_meta:
                    merged_meta[key] = cb.large_tail_meta[key]
            else:
                merged_meta[key] = val

        cb.last_offset = reader.log_offset
        cb.last_mtime_ns = st.st_mtime_ns
        cb.clients = copy.deepcopy(reader.clients)
        cb.pending = copy.deepcopy(reader.pending)
        cb.native_control = copy.deepcopy(reader.control_projection())
        cb.compaction_screen_active = bool(getattr(reader, "compaction_screen_active", False))
        cb.compaction_ended_at = getattr(reader, "compaction_ended_at", None)
        if cb.compaction_ended_at is None:
            cb.cancel_compaction_expire_timer()
            cb.pre_compacting_status = None
        new_head = reader.history.current_head()
        if new_head:
            cb.large_history_head = new_head
            # OPT-046（Neon F-04）：沿 reply_owners 映射取真实用户消息归属 UUID（保留多工具轮次 nativeReplyTo）。
            cb.large_last_turn_owner = reader.reply_owners.get(new_head)
        cb.large_message_count += len(reader.messages)
        for uid in batch_uuids:
            cb.large_seen_tail_uuids[uid] = True
            while len(cb.large_seen_tail_uuids) > 64:
                cb.large_seen_tail_uuids.popitem(last=False)
        cb.large_tail_meta = merged_meta

        delta_payload = {
            "type": "shared_delta",
            "native_id": cb.native_id,
            "job_id": "",
            "base_offset": prev_emitted_offset,
            "new_offset": reader.log_offset,
            "inode": st.st_ino,
            "appended_messages": reader.messages,
            "tail_meta": merged_meta,
        }
        sent = self._emit_event(cb, "shared_delta", delta_payload, offset=reader.log_offset, inode=st.st_ino)
        self._record_transcript_emit_result(cb, "shared_delta", sent, reader.log_offset)
        return True

    def _parse_watch_once(self, cb: SessionControlBlock, force_snapshot: bool, allow_inotify_update: bool = True):
        with cb.lock:
            if cb.unwatched or not cb.initialized:
                return
            log_path = self._resolve_transcript_path(cb, allow_inotify_update=allow_inotify_update)
            if log_path is None or not log_path.exists():
                return
            try:
                st = log_path.stat()
            except OSError:
                return

            # 单会话 > 16 MiB：全量加载经 Zygote 流式直发，后续纯追加仅 pread 新增行发 shared_delta，
            # 严禁跌回主进程全量重解析或驻留 LRU 缓存。
            if st.st_size > STREAM_THRESHOLD_BYTES:
                self._transcript_cache.remove(f"watch:{cb.sub_id}")
                expired = self._expire_large_compaction_if_due(cb, emit_delta=False)
                if cb.compaction_ended_at is not None and not cb.compaction_screen_active and cb.compaction_expire_timer is None:
                    self._schedule_large_compaction_expire(cb)
                file_changed_structurally = (
                    st.st_ino != cb.st_ino
                    or st.st_size < cb.last_offset
                    or (st.st_size == cb.last_offset and st.st_mtime_ns != cb.last_mtime_ns)
                )
                if cb.snapshot_oversized_degraded and not force_snapshot and not file_changed_structurally:
                    # OPT-046（MUST-1）：已触发超 32 MiB 单会话隔离降级，文件未截断/替换前静默更新偏移水位，
                    # 绝不反复 fork Zygote 全量重扫或发无基线 shared_delta 诱发重同步风暴。
                    cb.last_offset = st.st_size
                    cb.last_mtime_ns = st.st_mtime_ns
                    return
                need_full = (
                    not cb.baseline_sent
                    or not cb.streaming_large
                    or force_snapshot
                    or bool(cb.cut_before)
                    or file_changed_structurally
                )
                if need_full:
                    self._stream_large_full_snapshot(cb, log_path, st)
                elif not self._parse_large_watch_append(cb, log_path, st) and expired:
                    # OPT-046（Neon N2-01 / Helium NEW2-F2）：5s 压缩到期已被消费并取消定时器，
                    # 若本次未走全量快照也未发出消息 delta（如无新字节/progress 行），必须补推 meta delta 避免永久卡死 compacting。
                    self._emit_large_meta_delta(cb)
                return

            if cb.snapshot_oversized_degraded:
                if (
                    not force_snapshot
                    and st.st_ino == cb.st_ino
                    and st.st_size >= cb.last_offset
                    and (st.st_size > cb.last_offset or st.st_mtime_ns == cb.last_mtime_ns)
                ):
                    cb.last_offset = st.st_size
                    cb.last_mtime_ns = st.st_mtime_ns
                    return
                # OPT-046（R2-F1-REG-1）：从超限降级态恢复前先移除可能停留在旧偏移的缓存 reader，保证完整重读新文件。
                self._transcript_cache.remove(f"watch:{cb.sub_id}")

            cache_key, reader, rebuilt = self._borrow_watch_reader(cb)
            prev_cb_offset = cb.last_offset
            prev_cb_ino = cb.st_ino
            had_baseline = cb.baseline_sent

            def _sink(frame_val):
                ftype = frame_val.get("type", "shared_event")
                self._emit_event(cb, ftype, frame_val, offset=reader.log_offset, inode=st.st_ino)

            with self._claude.scoped_emit_sink(_sink):
                reader.read_messages()
                if rebuilt and cb.cut_before and reader.log_offset > 0:
                    cb.cut_before = _apply_saved_cut_before_if_active(reader, cb.cut_before)
                reader.expire_compaction()
                delta = reader._last_read_delta or {}
                tail_meta, sig = reader.build_tail_meta()
                if not force_snapshot and had_baseline and not delta.get("changed") and sig == reader.signature:
                    self._sync_cb_from_reader(cb, reader, cache_key, st.st_size)
                    return

                can_emit_delta = (
                    not force_snapshot
                    and had_baseline
                    and not rebuilt
                    and delta.get("is_pure_append")
                    and delta.get("base_offset") == prev_cb_offset
                    and delta.get("inode") == prev_cb_ino
                    and delta.get("appended_messages") is not None
                )
                reader.signature = sig
                if can_emit_delta:
                    delta_payload = {
                        "type": "shared_delta",
                        "native_id": cb.native_id,
                        "job_id": "",
                        "base_offset": delta["base_offset"],
                        "new_offset": delta["new_offset"],
                        "inode": delta["inode"],
                        "appended_messages": delta["appended_messages"],
                        "tail_meta": tail_meta,
                    }
                    sent = self._emit_event(cb, "shared_delta", delta_payload, offset=delta["new_offset"], inode=delta["inode"])
                    self._record_transcript_emit_result(cb, "shared_delta", sent, delta["new_offset"])
                else:
                    snap_payload = {
                        "type": "shared_snapshot",
                        "native_id": cb.native_id,
                        "job_id": "",
                        "messages": reader.messages,
                        **tail_meta,
                    }
                    sent = self._emit_event(cb, "shared_snapshot", snap_payload, offset=reader.log_offset, inode=st.st_ino)
                    self._record_transcript_emit_result(cb, "shared_snapshot", sent, reader.log_offset)
                self._sync_cb_from_reader(cb, reader, cache_key, st.st_size)

    def _handle_exec_isolated(self, req_id: int, req: dict):
        sha = str(req.get("sha") or "")
        script = req.get("script")
        with self._script_lock:
            if script is not None:
                self._script_cache[sha] = script
                self._script_cache.move_to_end(sha)
                while len(self._script_cache) > MAX_SCRIPT_CACHE:
                    self._script_cache.popitem(last=False)
            else:
                script = self._script_cache.get(sha)
                if script is not None:
                    self._script_cache.move_to_end(sha)
        if script is None:
            self._emit_response(req_id, False, error=WireError("ENEEDCODE", "脚本未缓存，请携带源码重发", need_code=True))
            return

        timeout_s = max(0.05, float(req.get("timeout_ms") or 10000) / 1000.0)
        task = {
            "kind": "exec_isolated",
            "label": req.get("label") or "script.py",
            "script": script,
            "args": req.get("args") or [],
            "stdin_b64": req.get("stdin_b64") or "",
            "cwd": req.get("cwd"),
            "use_login_env": bool(req.get("use_login_env")),
            "max_stdout_bytes": int(req.get("max_stdout_bytes") or (4 * 1024 * 1024)),
            "max_stderr_bytes": int(req.get("max_stderr_bytes") or (64 * 1024)),
        }
        try:
            out = self._zygote.run_task(task, timeout_s=timeout_s)
            if out.get("ok"):
                self._emit_response(req_id, True, result=out.get("result"))
            else:
                err_d = out.get("error") or {}
                self._emit_response(
                    req_id,
                    False,
                    error=WireError(
                        err_d.get("code", "EREMOTE"),
                        err_d.get("message", "隔离脚本执行失败"),
                        http_status=err_d.get("http_status"),
                        not_sent=bool(err_d.get("not_sent")),
                        need_code=bool(err_d.get("need_code")),
                        overflow=bool(err_d.get("overflow")),
                    ),
                )
        except WireError as exc:
            self._emit_response(req_id, False, error=exc)

    def _handle_claude_discover(self, req_id: int, req: dict):
        task = {
            "kind": "claude_discover",
            "cli": req.get("cli") or "unused",
            "request": req.get("request") or {"subtype": "discover"},
        }
        try:
            out = self._zygote.run_task(task, timeout_s=30.0)
            if out.get("ok"):
                self._emit_response(req_id, True, result=out.get("result"))
            else:
                err_d = out.get("error") or {}
                self._emit_response(
                    req_id,
                    False,
                    error=WireError(err_d.get("code", "EREMOTE"), err_d.get("message", "发现会话失败")),
                )
        except WireError as exc:
            self._emit_response(req_id, False, error=exc)

    def _handle_claude_read_fast(self, req_id: int, req: dict):
        cli = req.get("cli") or "unused"
        inner = req.get("request") or {}
        subtype = inner.get("subtype")
        if subtype == "initialize":
            self._emit_response(req_id, True, result={})
            return
        if subtype in ("discover", "release_holders", "project_trust"):
            self._bulkhead3.submit(self._handle_claude_discover, req_id, {"cli": cli, "request": inner})
            return

        root = self._claude_config_root()
        try:
            if subtype == "holders":
                own = inner.get("own", [])
                if not isinstance(own, list) or len(own) > 8:
                    raise WireError("EINVAL", "本程序脚本标记无效")
                if "native_ids" in inner:
                    ids = inner["native_ids"]
                    if not isinstance(ids, list) or len(ids) > 4096:
                        raise WireError("EINVAL", "会话占用查询范围无效")
                    ids = {str(uuid.UUID(v)) for v in ids}
                    res = {
                        "externalWriters": {
                            nid: bool(rows)
                            for nid, rows in self._claude.native_session_holders_by_id(root, ids, own).items()
                        }
                    }
                else:
                    nid = str(uuid.UUID(inner["native_id"]))
                    res = {"holders": self._claude.native_session_holders(root, nid, own)}
                self._emit_response(req_id, True, result=res)
                return

            if subtype in ("read_subagents", "read_subagent"):
                nid = str(uuid.UUID(inner["native_id"]))
                sub = self._claude.NativeSubagents(root, nid)
                if subtype == "read_subagents":
                    self._emit_response(req_id, True, result={"agents": sub.collect()})
                else:
                    aid = inner.get("agent_id")
                    if not self._claude.NativeSubagents.valid_id(aid):
                        raise WireError("EINVAL", "原生子代理 ID 无效")
                    self._emit_response(
                        req_id,
                        True,
                        result={"agent": sub.collect(aid, inner.get("include_messages") is True)[0]},
                    )
                return

            if subtype != "read_history":
                raise WireError("EUNSUPPORTED", f"不支持的快通道读取操作：{subtype}")

            nid = str(uuid.UUID(inner["native_id"]))
            projects = (root / "projects").resolve()
            matched = list(projects.glob(f"*/{nid}.jsonl"))
            if not matched:
                raise WireError("ENOENT", "指定 WSL 内没有该原生会话的有效历史")
            log_path = matched[0]
            st = log_path.stat()

            # 单会话 > 16 MiB 直接交由 Zygote 流式解析并直发，不驻留主进程缓存、不占主进程 GIL。
            cache_key = f"fast:{nid}"
            if st.st_size > STREAM_THRESHOLD_BYTES:
                self._transcript_cache.remove(cache_key)
                def _offload_large():
                    try:
                        out = self._zygote.run_task(
                            {
                                "kind": "stream_read_history",
                                "cli": cli,
                                "native_id": nid,
                                "transcript_path": str(log_path),
                                "preserve_compaction_state": False,
                                "request": inner,
                            },
                            timeout_s=30.0,
                        )
                        if out.get("ok"):
                            result_payload = out.pop("result")
                            self._emit_response(req_id, True, result=result_payload)
                            del result_payload
                        else:
                            err_d = out.get("error") or {}
                            self._emit_response(
                                req_id,
                                False,
                                error=WireError(err_d.get("code", "EREMOTE"), err_d.get("message", "大历史读取失败")),
                            )
                        del out
                        gc.collect(0)
                        _malloc_trim()
                    except WireError as exc:
                        self._emit_response(req_id, False, error=exc)

                self._bulkhead3.submit(_offload_large)
                return

            with self._get_fast_lock(nid):
                # OPT-046（MUST-3 / Neon MUST-FIX-R3-1 / Helium MUST-FIX-R3-1~3）：
                # 1) 锁内重查 stat 消除截断/换 inode TOCTOU；
                # 2) 按本次请求完整上下文（clients/pending/native_control/model）计算指纹：
                #    仅当 pending 为空、文件未结构变化且指纹一致时原地复用缓存做 O(1) 增量快读；
                #    否则新建干净 SdkReader，严格保持原版“先载入本次 clients/pending/nc/model -> 后唯一一遍 read_messages()”顺序，
                #    彻底消除顺序反转（旧设置覆写、/compact 卡 unknown、历史卡片裂变、/goal 不核销）与 web_images/跨请求串态；
                # 3) _emit_response 留在 per-session 锁内同步完成 JSON 序列化，杜绝并发线程修改活引用引发竞态。
                cur_st = log_path.stat()
                clients_in = inner.get("clients") or {}
                pending_in = inner.get("pending") or []
                nc_in = inner.get("native_control") or {}
                model_in = inner.get("model", "")
                ctx_key = json.dumps(
                    {
                        "clients": clients_in,
                        "pending": pending_in,
                        "native_control": nc_in,
                        "model": model_in,
                    },
                    sort_keys=True,
                    ensure_ascii=False,
                    separators=(",", ":"),
                )

                def _build_fresh_fast_reader():
                    fresh = self._claude.SdkReader(cli, nid)
                    fresh.root = root
                    fresh.log_path = log_path
                    fresh.clients = copy.deepcopy(clients_in)
                    fresh.pending = copy.deepcopy(pending_in)
                    fresh.native_commands = copy.deepcopy(nc_in.get("commands", []))
                    prev_comp = nc_in.get("compaction") or {}
                    if prev_comp.get("state") in ("pending", "running", "unknown"):
                        fresh.compaction = {**copy.deepcopy(prev_comp), "state": "unknown"}
                    fresh.restore_compaction_events(nc_in)
                    fresh.model = model_in
                    fresh.restore_settings(nc_in)
                    fresh._fast_ctx_key = None if pending_in else ctx_key
                    return fresh

                reused = False
                reader = None if pending_in else self._transcript_cache.get(cache_key)
                if reader is not None:
                    file_replaced = reader.log_identity is not None and (
                        reader.log_identity != (cur_st.st_dev, cur_st.st_ino)
                        or cur_st.st_size < reader.log_offset
                        or (cur_st.st_size == reader.log_offset and cur_st.st_mtime_ns != reader.log_mtime)
                    )
                    if file_replaced or getattr(reader, "_fast_ctx_key", None) != ctx_key:
                        reader = None
                    else:
                        reused = True
                prev_identity = reader.log_identity if reused else None
                prev_offset = reader.log_offset if reused else 0
                prev_mtime = reader.log_mtime if reused else None
                if reader is None:
                    reader = _build_fresh_fast_reader()
                reader.read_messages()
                # 防微秒级 did_reset TOCTOU（含换 inode / 截断变短 / 同大小同 inode 覆写 mtime 变化）：重建干净实例重扫。
                if reused and (
                    bool((getattr(reader, "_last_read_delta", None) or {}).get("did_reset"))
                    or (prev_identity is not None and reader.log_identity != prev_identity)
                    or reader.log_offset < prev_offset
                    or (reader.log_offset == prev_offset and prev_mtime is not None and reader.log_mtime != prev_mtime)
                ):
                    reader = _build_fresh_fast_reader()
                    reader.read_messages()
                tail_meta, _ = reader.build_tail_meta()
                snapshot = {
                    "type": "shared_snapshot",
                    "native_id": nid,
                    "job_id": "",
                    "messages": reader.messages,
                    **tail_meta,
                }
                if not pending_in and cur_st.st_size <= STREAM_THRESHOLD_BYTES:
                    est = ParsedTranscriptCache.estimate_reader_bytes(reader, cur_st.st_size)
                    self._transcript_cache.put(cache_key, reader, est)
                else:
                    self._transcript_cache.remove(cache_key)
                self._emit_response(req_id, True, result=snapshot)
        except WireError as exc:
            self._emit_response(req_id, False, error=exc)
        except self._claude.NativeError as exc:
            self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
        except Exception as exc:
            self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc)))

    def _handle_watch_session(self, req_id: int, req: dict):
        session_id = str(req.get("session_id") or "")
        native_id = str(req.get("native_id") or "")
        cli = str(req.get("cli") or "unused")
        transcript_path = req.get("transcript_path")
        last_offset = int(req.get("last_committed_offset") or 0)
        last_inode = int(req.get("last_inode") or 0)
        with self._cb_lock:
            self._sub_seq += 1
            sub_id = f"sub-{self._sub_seq}"
            cb = SessionControlBlock(sub_id, session_id, native_id, cli, transcript_path, last_offset, last_inode)
            self._control_blocks[sub_id] = cb
        resolved = self._resolve_transcript_path(cb)
        self._inotify.register(sub_id, str(resolved) if resolved else transcript_path)
        self._emit_response(req_id, True, result={"subId": sub_id})

    def _handle_unwatch_session(self, req_id: int, req: dict):
        sub_id = str(req.get("sub_id") or "")
        req_session_id = str(req.get("session_id") or "")
        with self._cb_lock:
            cb = self._control_blocks.get(sub_id)
            if cb is not None and req_session_id and cb.session_id != req_session_id:
                self._emit_response(
                    req_id,
                    False,
                    error=WireError("ENOENT", f"订阅会话不匹配：{sub_id}", not_sent=True),
                )
                return
            cb = self._control_blocks.pop(sub_id, None)
        if cb is not None:
            # 退订前同步刷出 40ms inotify 微批缓冲中尚未发送的 JSONL 尾行（如 retired_usage），
            # 依赖严格 FIFO FrameWriter 保证尾帧先于 UnwatchSession 响应送达 Rust；
            # 刷尾帧时禁调 _inotify.update_path 且在刷完后再 unregister，避免新建会话退订泄漏 wd。
            with contextlib.suppress(Exception):
                self._parse_watch_once(cb, force_snapshot=False, allow_inotify_update=False)
            with cb.lock:
                cb.unwatched = True
                cb.active_cross_step_txns = 0
                cb.edit_lock_txn_counted = False
                cb.cancel_compaction_expire_timer()
                cb.release_held_lock()
            self._transcript_cache.remove(f"watch:{sub_id}")
        self._inotify.unregister(sub_id)
        self._emit_response(req_id, True, result={"unwatched": True})

    def _handle_session_control(self, req_id: int, req: dict):
        sub_id = str(req.get("sub_id") or "")
        req_session_id = str(req.get("session_id") or "")
        action = req.get("action") or {}
        subtype = action.get("subtype")
        with self._cb_lock:
            cb = self._control_blocks.get(sub_id)
        if cb is None or (req_session_id and cb.session_id != req_session_id):
            self._emit_response(req_id, False, error=WireError("ENOENT", f"订阅不存在：{sub_id}", not_sent=True))
            return

        if subtype == "shared_sync":
            # 统一经 _parse_watch_once 推送同步（> 16 MiB 自动走 Zygote 流式全量或 pread 增量，绝不跌落主进程重读）。
            self._parse_watch_once(cb, force_snapshot=bool(action.get("full_snapshot")))
            self._emit_response(req_id, True, result={})
            return

        if subtype == "sdk_rewind":
            # 回退会拉起原生 Claude 短进程，交由舱壁 3 Zygote 隔离执行，完成后强制重扫并推全量快照。
            def _do_rewind():
                try:
                    out = self._zygote.run_task(
                        {
                            "kind": "sdk_rewind",
                            "cli": cb.cli,
                            "native_id": cb.native_id,
                            "transcript_path": cb.transcript_path,
                            "action": action,
                        },
                        timeout_s=90.0,
                    )
                    if out.get("ok"):
                        with cb.lock:
                            cb.cut_before = out.get("cut_before")
                        self._transcript_cache.remove(f"watch:{sub_id}")
                        self._parse_watch_once(cb, force_snapshot=True)
                        self._emit_response(req_id, True, result=out.get("result"))
                    else:
                        err_d = out.get("error") or {}
                        self._emit_response(
                            req_id,
                            False,
                            error=WireError(
                                err_d.get("code", "EREMOTE"),
                                err_d.get("message", "回退失败"),
                                not_sent=bool(err_d.get("not_sent")),
                            ),
                        )
                except WireError as exc:
                    self._emit_response(req_id, False, error=exc)

            self._bulkhead3.submit(_do_rewind)
            return

        with cb.lock:
            if cb.unwatched:
                self._emit_response(req_id, False, error=WireError("ENOENT", "订阅已关闭", not_sent=True))
                return
            log_path = self._resolve_transcript_path(cb)
            file_size = log_path.stat().st_size if (log_path and log_path.exists()) else 0

            # OPT-046（Neon N-02 / F-03 & Helium F-06）：> 16 MiB 大会话所有读盘控制动作均在主进程 0 读盘处理或交 Zygote！
            if file_size > STREAM_THRESHOLD_BYTES:
                if subtype == "sdk_edit_prepare":
                    self._expire_large_compaction_if_due(cb, emit_delta=True)
                    task = {
                        "kind": "sdk_edit_prepare",
                        "cli": cb.cli,
                        "native_id": cb.native_id,
                        "transcript_path": str(log_path) if log_path else cb.transcript_path,
                        "action": copy.deepcopy(action),
                        "cut_before": cb.cut_before,
                        "clients": copy.deepcopy(cb.clients),
                        "pending": copy.deepcopy(cb.pending),
                        "native_control": copy.deepcopy(cb.native_control),
                        "init_request": copy.deepcopy(cb.init_request),
                        "model": cb.model,
                        "effort": cb.effort,
                        "permission_mode": cb.permission_mode,
                    }

                    def _do_large_edit_prepare():
                        try:
                            out = self._zygote.run_task(task, timeout_s=30.0)
                            if out.get("ok"):
                                self._emit_response(req_id, True, result=out.get("result"))
                            else:
                                err_d = out.get("error") or {}
                                self._emit_response(
                                    req_id,
                                    False,
                                    error=WireError(
                                        err_d.get("code", "EREMOTE"),
                                        err_d.get("message", "大历史编辑预检失败"),
                                        not_sent=bool(err_d.get("not_sent", True)),
                                    ),
                                )
                        except WireError as exc:
                            self._emit_response(req_id, False, error=exc)
                        except Exception as exc:
                            self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=True))

                    self._bulkhead3.submit(_do_large_edit_prepare)
                    return

                if subtype == "sdk_edit_lock_acquire":
                    if cb.held_edit_lock_fd is not None:
                        self._emit_response(
                            req_id,
                            False,
                            error=WireError("EBUSY", "该会话正在编辑历史，请稍后重试", not_sent=True),
                        )
                        return
                    handle = None
                    try:
                        helper = self._claude.SdkReader(cb.cli, cb.native_id)
                        helper.root = self._claude_config_root()
                        folder = helper.lock_folder
                        folder.mkdir(mode=0o700, exist_ok=True)
                        if folder.is_symlink() or folder.stat().st_uid != os.getuid():
                            raise self._claude.NativeError("ESESSION", "编辑锁目录归属异常，未修改历史")
                        handle = os.open(
                            folder / f"edit-{uuid.UUID(cb.native_id)}.lock",
                            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
                            0o600,
                        )
                        try:
                            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            raise self._claude.NativeError(
                                "EBUSY", "该会话正在由另一个网页编辑历史或恢复环境，请稍后重试"
                            ) from None
                        cb.held_edit_lock_fd = handle
                        cb.held_edit_lock_gen += 1
                        acquired_gen = cb.held_edit_lock_gen
                        acquired_fd = handle
                        cb.edit_lock_txn_counted = False
                        handle = None
                    except self._claude.NativeError as exc:
                        if handle is not None:
                            with contextlib.suppress(OSError):
                                os.close(handle)
                        self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
                        return
                    except Exception as exc:
                        if handle is not None:
                            with contextlib.suppress(OSError):
                                os.close(handle)
                        self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=True))
                        return

                    verify_task = {
                        "kind": "sdk_edit_lock_verify",
                        "cli": cb.cli,
                        "native_id": cb.native_id,
                        "transcript_path": str(log_path) if log_path else cb.transcript_path,
                        "action": copy.deepcopy(action),
                        "cut_before": cb.cut_before,
                        "native_control": copy.deepcopy(cb.native_control),
                        "init_request": copy.deepcopy(cb.init_request),
                        "effort": cb.effort,
                        "permission_mode": cb.permission_mode,
                    }

                    def _do_large_edit_lock_verify():
                        try:
                            out = self._zygote.run_task(verify_task, timeout_s=30.0)
                        except WireError as exc:
                            with cb.lock:
                                if cb.held_edit_lock_gen == acquired_gen and cb.held_edit_lock_fd == acquired_fd:
                                    cb.release_held_lock()
                            self._emit_response(req_id, False, error=exc)
                            return
                        except Exception as exc:
                            with cb.lock:
                                if cb.held_edit_lock_gen == acquired_gen and cb.held_edit_lock_fd == acquired_fd:
                                    cb.release_held_lock()
                            self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=True))
                            return
                        with cb.lock:
                            # OPT-046（Helium NEW-F1）：严格校验锁代次与 fd 身份，杜绝 release -> acquire_2 后的 ABA 错释或双成功。
                            still_owns_lock = (
                                cb.held_edit_lock_gen == acquired_gen and cb.held_edit_lock_fd == acquired_fd
                            )
                            if not still_owns_lock:
                                self._emit_response(
                                    req_id,
                                    False,
                                    error=WireError("ECANCELLED", "编辑锁已释放或失效", not_sent=True),
                                )
                                return
                            if cb.unwatched:
                                cb.release_held_lock()
                                self._emit_response(
                                    req_id,
                                    False,
                                    error=WireError("ENOENT", "订阅已关闭", not_sent=True),
                                )
                                return
                            if out.get("ok"):
                                cb.edit_lock_txn_counted = True
                                cb.active_cross_step_txns += 1
                                self._emit_response(req_id, True, result={"locked": True})
                            else:
                                cb.release_held_lock()
                                err_d = out.get("error") or {}
                                self._emit_response(
                                    req_id,
                                    False,
                                    error=WireError(
                                        err_d.get("code", "EREMOTE"),
                                        err_d.get("message", "大历史编辑锁校验失败"),
                                        not_sent=bool(err_d.get("not_sent", True)),
                                    ),
                                )

                    self._bulkhead3.submit(_do_large_edit_lock_verify)
                    return

                if subtype == "sdk_prepare":
                    try:
                        client_id = action["client_id"]
                        content = action["content"]
                        native_uuid = action["uuid"]
                        if not isinstance(content, list) or str(uuid.UUID(native_uuid)) != native_uuid:
                            raise self._claude.NativeError("EINVAL", "Claude 消息格式无效")
                        if any(part.get("type") == "image" for part in content) and not re.fullmatch(
                            r"[A-Za-z0-9_-]{1,120}", client_id
                        ):
                            raise self._claude.NativeError("EINVAL", "Claude 消息标识无效，图片未保存")
                        helper = self._claude.SdkReader(cb.cli, cb.native_id)
                        helper.root = self._claude_config_root()
                        text = helper.prepare_text(content, client_id)
                        intent = {
                            "id": client_id,
                            "clientUserMessageId": client_id,
                            "text": "\n".join(p.get("text", "") for p in content if p.get("type") == "text"),
                            "content": content,
                            "_nativeText": text,
                            "_nativeUuid": native_uuid,
                            "_after": cb.large_message_count,
                            "_afterOffset": cb.last_offset,
                            "deliveryConfirmed": False,
                        }
                        cb.pending.append(intent)
                        cb.active_cross_step_txns += 1
                        self._emit_event(
                            cb,
                            "shared_delivery_intent",
                            {"type": "shared_delivery_intent", "intent": intent},
                            offset=cb.last_offset,
                            inode=cb.st_ino,
                        )
                        self._emit_response(req_id, True, result={"text": text})
                    except self._claude.NativeError as exc:
                        self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
                    except Exception as exc:
                        self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=True))
                    return

                if subtype in ("sdk_delivered", "sdk_abandon"):
                    if subtype == "sdk_delivered":
                        for intent in cb.pending:
                            if intent.get("_nativeUuid") == action.get("uuid"):
                                intent["deliveryConfirmed"] = True
                    else:
                        cb.pending = [
                            intent for intent in cb.pending if intent.get("_nativeUuid") != action.get("uuid")
                        ]
                    cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)
                    st = None
                    try:
                        st = log_path.stat()
                    except OSError:
                        st = None
                    if st is not None:
                        file_changed_structurally = (
                            st.st_ino != cb.st_ino
                            or st.st_size < cb.last_offset
                            or (st.st_size == cb.last_offset and st.st_mtime_ns != cb.last_mtime_ns)
                        )
                        if cb.snapshot_oversized_degraded and not file_changed_structurally:
                            cb.last_offset = st.st_size
                            cb.last_mtime_ns = st.st_mtime_ns
                        elif not cb.streaming_large or bool(cb.cut_before) or file_changed_structurally:
                            self._stream_large_full_snapshot(cb, log_path, st)
                        elif st.st_size > cb.last_offset:
                            if not self._parse_large_watch_append(cb, log_path, st):
                                self._emit_large_meta_delta(cb)
                        else:
                            self._emit_large_meta_delta(cb)
                    else:
                        self._emit_large_meta_delta(cb)
                    self._emit_response(req_id, True, result={})
                    return

                if subtype == "sdk_edit_lock_release":
                    rewound = action.get("rewound") is True
                    emit_snapshot = action.get("emit_snapshot") is not False
                    target = action.get("target")
                    cb.release_held_lock()
                    if cb.edit_lock_txn_counted:
                        cb.edit_lock_txn_counted = False
                        cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)
                    if rewound:
                        if isinstance(target, str) and target:
                            cb.cut_before = target
                        # OPT-046（R3-F1-1）：> 16 MiB 编辑回退（含 emit_snapshot=False 原地 edit_message）
                        # 同步清除超限降级屏障与基线标记，保证后续 sdk_delivered / _parse_watch_once 必定尝试全量快照恢复。
                        cb.snapshot_oversized_degraded = False
                        cb.baseline_sent = False
                        cb.emitted_offset = 0
                        if emit_snapshot:
                            try:
                                self._stream_large_full_snapshot(cb, log_path, log_path.stat())
                            except OSError:
                                pass
                    self._emit_response(req_id, True, result={"released": True})
                    return

                if subtype == "sdk_configured_mode":
                    try:
                        helper = self._claude.SdkReader(cb.cli, cb.native_id)
                        helper.root = self._claude_config_root()
                        self._emit_response(req_id, True, result=helper.sdk_configured_mode(action))
                    except self._claude.NativeError as exc:
                        self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
                    except Exception as exc:
                        self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=False))
                    return

                if subtype in ("sdk_signal", "sdk_command", "sdk_command_result"):
                    expired_before_ctrl = False
                    try:
                        # OPT-046（MUST-4）：<= 16 MiB 跨线涨超 16 MiB 且 40ms inotify 尚未触发 _parse_watch_once
                        # （cb.streaming_large == False）时，必须先完成大文件基线交接以填充 compaction_anchor 与真实 native_status。
                        if not cb.streaming_large and not cb.snapshot_oversized_degraded and log_path and log_path.exists():
                            with contextlib.suppress(OSError):
                                self._stream_large_full_snapshot(cb, log_path, log_path.stat())
                        expired_before_ctrl = self._expire_large_compaction_if_due(
                            cb, emit_delta=(subtype == "sdk_command")
                        )
                        helper = self._claude.SdkReader(cb.cli, cb.native_id)
                        helper.root = self._claude_config_root()
                        helper.clients = copy.deepcopy(cb.clients)
                        helper.pending = copy.deepcopy(cb.pending)
                        helper.model = cb.model
                        helper.effort = cb.effort
                        helper.permission_mode = cb.permission_mode
                        helper.initialized = cb.initialized
                        helper.compaction_screen_active = cb.compaction_screen_active
                        helper.compaction_ended_at = cb.compaction_ended_at
                        _hydrate_reader_from_control(
                            helper,
                            cb.native_control,
                            init_request=copy.deepcopy(cb.init_request),
                            preserve_compaction_state=True,
                            permission_mode=cb.permission_mode,
                            effort=cb.effort,
                        )
                        anchor_uuid = cb.large_tail_meta.get("compaction_anchor")
                        if anchor_uuid:
                            helper.compaction_anchor = lambda before=None, _a=anchor_uuid: _a
                        helper.read_messages = lambda: None
                        helper.poll = lambda force=False, skip_unchanged=False: None
                        emitted_ctrl = []
                        with self._claude.scoped_emit_sink(emitted_ctrl.append):
                            res = helper.control(action)
                        helper.expire_compaction()
                        cb.native_control = helper.control_projection()
                        cb.compaction_screen_active = bool(helper.compaction_screen_active)
                        cb.compaction_ended_at = helper.compaction_ended_at
                        cb.large_tail_meta["native_control"] = dict(cb.native_control)
                        self._apply_large_compaction_status(cb, helper.compaction.get("state") == "running")
                        if cb.compaction_ended_at is not None and not cb.compaction_screen_active:
                            self._schedule_large_compaction_expire(cb)
                        else:
                            cb.cancel_compaction_expire_timer()
                        for frame_val in emitted_ctrl:
                            ftype = frame_val.get("type", "shared_event")
                            self._emit_event(cb, ftype, frame_val, offset=cb.last_offset, inode=cb.st_ino)
                        if subtype in ("sdk_signal", "sdk_command_result"):
                            st = None
                            try:
                                st = log_path.stat()
                            except OSError:
                                st = None
                            if st is not None:
                                file_changed_structurally = (
                                    st.st_ino != cb.st_ino
                                    or st.st_size < cb.last_offset
                                    or (st.st_size == cb.last_offset and st.st_mtime_ns != cb.last_mtime_ns)
                                )
                                if cb.snapshot_oversized_degraded and not file_changed_structurally:
                                    cb.last_offset = st.st_size
                                    cb.last_mtime_ns = st.st_mtime_ns
                                elif not cb.streaming_large or bool(cb.cut_before) or file_changed_structurally:
                                    self._stream_large_full_snapshot(cb, log_path, st)
                                elif st.st_size > cb.last_offset:
                                    if not self._parse_large_watch_append(cb, log_path, st):
                                        self._emit_large_meta_delta(cb)
                                else:
                                    self._emit_large_meta_delta(cb)
                            else:
                                self._emit_large_meta_delta(cb)
                        self._emit_response(req_id, True, result=res)
                    except self._claude.NativeError as exc:
                        if expired_before_ctrl and subtype != "sdk_command":
                            self._emit_large_meta_delta(cb)
                        self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
                    except Exception as exc:
                        if expired_before_ctrl and subtype != "sdk_command":
                            self._emit_large_meta_delta(cb)
                        self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=False))
                    return

            # OPT-046（R2-MUST-1 / Helium F1 / F1-R1 / F1-R2 / R3-F1-1 / R3-F1-2）：<= 16 MiB 超限降级态统一收敛：
            # 1) 文件结构变化（截断/换 inode/同大小覆写）或 rewound=True 时移除旧缓存 reader，并在未发快照分支清除降级标志，
            #    确保后续 _parse_watch_once / sdk_delivered 必定尝试合法 shared_snapshot 恢复同步，绝不吞噬恢复信号；
            # 2) 无结构变化时对 sdk_delivered/sdk_abandon/sdk_signal/sdk_command_result 屏蔽超 32 MiB poll(force=True)；
            # 3) 全量以真实读盘事实 did_read_disk 控制 sync_file_watermark 与 skip_cache_put，任何未读盘控制动作
            #    （含 sdk_configured_mode/sdk_edit_lock_release(rewound=False)/EINVAL 早退）绝不倒退 cb.last_offset 或污染 LRU。
            st_ctrl = None
            file_changed_structurally = False
            suppress_oversized_poll = False
            was_degraded = cb.snapshot_oversized_degraded
            if was_degraded:
                if log_path and log_path.exists():
                    with contextlib.suppress(OSError):
                        st_ctrl = log_path.stat()
                file_changed_structurally = st_ctrl is not None and (
                    st_ctrl.st_ino != cb.st_ino
                    or st_ctrl.st_size < cb.last_offset
                    or (st_ctrl.st_size == cb.last_offset and st_ctrl.st_mtime_ns != cb.last_mtime_ns)
                )
                if file_changed_structurally or (subtype == "sdk_edit_lock_release" and action.get("rewound") is True):
                    self._transcript_cache.remove(f"watch:{cb.sub_id}")
                elif subtype in (
                    "sdk_delivered",
                    "sdk_abandon",
                    "sdk_signal",
                    "sdk_command_result",
                ):
                    suppress_oversized_poll = True

            saved_cut_before = cb.cut_before
            cache_key, reader, rebuilt = self._borrow_watch_reader(cb)
            # OPT-046（Neon F-02 / Helium F-02 / NEW-S1）：LRU 驱逐重建 SdkReader 后，必须在 reader.control(action) 之前
            # 按当前活跃分支先恢复 cut_before 并重算 retired_usage；仅在读盘成功（log_offset > 0）时才更新 cb.cut_before，
            # 防止瞬态 OSError 误抹已保存的回退点。
            pre_read_disk = False
            if rebuilt and saved_cut_before and subtype != "initialize" and not suppress_oversized_poll:
                reader._last_read_delta = None
                with contextlib.suppress(OSError):
                    reader.read_messages()
                if getattr(reader, "_last_read_delta", None) is not None:
                    pre_read_disk = True
                if reader.log_offset > 0:
                    cb.cut_before = _apply_saved_cut_before_if_active(reader, saved_cut_before)
            emitted_frames = []

            def _sink(frame_val):
                emitted_frames.append(frame_val)

            def _finish_sync(emitted_transcript: bool, allow_rewound_clear: bool):
                did_read_disk = pre_read_disk or (getattr(reader, "_last_read_delta", None) is not None)
                rewound_release = allow_rewound_clear and subtype == "sdk_edit_lock_release" and action.get("rewound") is True
                if was_degraded and not emitted_transcript and (file_changed_structurally or rewound_release):
                    cb.snapshot_oversized_degraded = False
                    cb.baseline_sent = False
                    cb.emitted_offset = 0
                sync_watermark = (not suppress_oversized_poll) and did_read_disk
                skip_cache_put = rebuilt and (not did_read_disk)
                self._sync_cb_from_reader(
                    cb,
                    reader,
                    cache_key,
                    file_size,
                    sync_file_watermark=sync_watermark,
                    skip_cache_put=skip_cache_put,
                )
                if cb.snapshot_oversized_degraded and not file_changed_structurally and not did_read_disk and st_ctrl is not None:
                    cb.last_offset = st_ctrl.st_size
                    cb.last_mtime_ns = st_ctrl.st_mtime_ns

            reader._last_read_delta = None
            had_own_poll = "poll" in getattr(reader, "__dict__", {})
            orig_poll = getattr(reader, "poll", None)
            try:
                if suppress_oversized_poll and callable(orig_poll):
                    reader.poll = lambda force=False, skip_unchanged=False: None
                try:
                    with self._claude.scoped_emit_sink(_sink):
                        result = reader.control(action)
                finally:
                    if suppress_oversized_poll and callable(orig_poll):
                        if had_own_poll:
                            reader.poll = orig_poll
                        else:
                            with contextlib.suppress(AttributeError):
                                del reader.poll
                if subtype == "initialize":
                    cb.initialized = True
                    # OPT-046（MUST-3）：深拷贝静态配置与 catalog，剥离动态易变的 clients/pending/native_control，
                    # 杜绝引用别名反向污染或 LRU 重建时复活已放弃的 pending 意图与陈旧 clients。
                    cb.init_request = {
                        k: copy.deepcopy(v)
                        for k, v in action.items()
                        if k not in ("clients", "pending", "native_control")
                    }
                    cb.model = action.get("model", "")
                    cb.effort = action.get("effort", "")
                    cb.permission_mode = action.get("permission_mode")
                elif subtype == "sdk_prepare":
                    cb.active_cross_step_txns += 1
                elif subtype == "sdk_edit_lock_acquire":
                    # OPT-046（MUST-4）：与 > 16 MiB 路径对称维护 edit_lock_txn_counted，持锁跨 16 MiB 释放零泄漏、重复释放零误扣。
                    if not cb.edit_lock_txn_counted:
                        cb.edit_lock_txn_counted = True
                        cb.active_cross_step_txns += 1
                elif subtype in ("sdk_delivered", "sdk_abandon"):
                    cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)
                elif subtype in ("sdk_edit_abort", "sdk_edit_lock_release"):
                    if cb.edit_lock_txn_counted:
                        cb.edit_lock_txn_counted = False
                        cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)

                inode = reader.log_identity[1] if reader.log_identity else cb.st_ino
                emitted_transcript = False
                for frame_val in emitted_frames:
                    ftype = frame_val.get("type", "shared_event")
                    if ftype in ("shared_snapshot", "shared_delta"):
                        emitted_transcript = True
                    sent = self._emit_event(cb, ftype, frame_val, offset=reader.log_offset, inode=inode)
                    self._record_transcript_emit_result(cb, ftype, sent, reader.log_offset)
                _finish_sync(emitted_transcript=emitted_transcript, allow_rewound_clear=True)
                self._emit_response(req_id, True, result=result)
            except self._claude.NativeError as exc:
                _finish_sync(emitted_transcript=False, allow_rewound_clear=False)
                if subtype in ("sdk_edit_abort", "sdk_edit_lock_release") and cb.held_edit_lock_fd is None and cb.edit_lock_txn_counted:
                    cb.edit_lock_txn_counted = False
                    cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)
                self._emit_response(req_id, False, error=WireError(exc.code, str(exc), not_sent=True))
            except Exception as exc:
                _finish_sync(emitted_transcript=False, allow_rewound_clear=False)
                if subtype in ("sdk_edit_abort", "sdk_edit_lock_release") and cb.held_edit_lock_fd is None and cb.edit_lock_txn_counted:
                    cb.edit_lock_txn_counted = False
                    cb.active_cross_step_txns = max(0, cb.active_cross_step_txns - 1)
                self._emit_response(req_id, False, error=WireError("EREMOTE", str(exc), not_sent=False))

        # initialize 完成后立即触发一次初始快照推送（含重连按基线补齐）。
        if subtype == "initialize":
            self._schedule_watch_parse(sub_id)

    def _handle_read_text_file(self, req_id: int, req: dict):
        try:
            res = _read_text_file_impl(
                req.get("path", ""),
                int(req.get("max_bytes") or (128 * 1024)),
                bool(req.get("reject_symlink", True)),
            )
            self._emit_response(req_id, True, result=res)
        except WireError as exc:
            self._emit_response(req_id, False, error=exc)
        except Exception as exc:
            self._emit_response(req_id, False, error=WireError("EIO", f"读取文件失败：{exc}", http_status=503))

    def _handle_atomic_write_text_file(self, req_id: int, req: dict):
        task = {
            "kind": "atomic_write_text_file",
            "path": req.get("path", ""),
            "content": req.get("content", ""),
            "expected_revision": req.get("expected_revision"),
            "create_parents": bool(req.get("create_parents")),
            "default_mode": int(req.get("default_mode") or 0o644),
            "reject_symlink": bool(req.get("reject_symlink", True)),
        }
        try:
            out = self._zygote.run_task(task, timeout_s=15.0)
            if out.get("ok"):
                self._emit_response(req_id, True, result=out.get("result"))
            else:
                err_d = out.get("error") or {}
                self._emit_response(
                    req_id,
                    False,
                    error=WireError(
                        err_d.get("code", "EIO"),
                        err_d.get("message", "保存文件失败"),
                        http_status=err_d.get("http_status"),
                    ),
                )
        except WireError as exc:
            self._emit_response(req_id, False, error=exc)

    def _handle_stats(self, req_id: int):
        cache_entries, cache_bytes = self._transcript_cache.stats()
        with self._cb_lock:
            active_watches = len(self._control_blocks)
            active_txns = sum(cb.active_cross_step_txns for cb in self._control_blocks.values())
        stats = {
            "pid": os.getpid(),
            "zygotePid": self._zygote.zygote_pid,
            "inotifyFdCount": _count_self_inotify_fds(),
            "activeWatches": active_watches,
            "controlBlockCount": active_watches,
            "cacheEntries": cache_entries,
            "cacheEstimatedBytes": cache_bytes,
            "vmRssBytes": _read_self_vm_rss_bytes(),
            "v9fsFallbackWatches": self._inotify.fallback_watch_count(),
            "overflowReconciles": self._inotify.overflow_reconciles,
            "activeCrossStepTxns": active_txns,
        }
        self._emit_response(req_id, True, result=stats)

    def _dispatch_request(self, frame: dict) -> bool:
        req_id = int(frame.get("id") or 0)
        op = frame.get("op")
        if op == "ping":
            self._emit_response(req_id, True, result={"pong": True})
        elif op == "stats":
            self._handle_stats(req_id)
        elif op == "shutdown":
            self._shutting_down.set()
            self._emit_response(req_id, True, result={"shuttingDown": True})
            return False
        elif op == "exec_isolated":
            self._bulkhead3.submit(self._handle_exec_isolated, req_id, frame)
        elif op == "claude_discover":
            self._bulkhead3.submit(self._handle_claude_discover, req_id, frame)
        elif op == "claude_read_fast":
            self._bulkhead2.submit(self._handle_claude_read_fast, req_id, frame)
        elif op == "watch_session":
            self._handle_watch_session(req_id, frame)
        elif op == "unwatch_session":
            self._bulkhead2.submit(self._handle_unwatch_session, req_id, frame)
        elif op == "session_control":
            self._bulkhead2.submit(self._handle_session_control, req_id, frame)
        elif op == "read_text_file":
            self._bulkhead2.submit(self._handle_read_text_file, req_id, frame)
        elif op == "atomic_write_text_file":
            self._bulkhead3.submit(self._handle_atomic_write_text_file, req_id, frame)
        else:
            self._emit_response(req_id, False, error=WireError("EUNSUPPORTED", f"不支持的 Sidecar 操作：{op}"))
        return True

    def serve(self):
        # 发送 Ready 握手帧
        self._writer.send(
            {
                "frame": "ready",
                "version": PROTOCOL_VERSION,
                "pid": os.getpid(),
                "zygote_pid": self._zygote.zygote_pid,
            },
            high_priority=True,
        )

        buf = self._prefetched
        self._prefetched = b""
        try:
            while not self._shutting_down.is_set():
                nl = buf.find(b"\n")
                while nl >= 0:
                    raw_line = buf[:nl].strip()
                    buf = buf[nl + 1 :]
                    if raw_line:
                        try:
                            frame = json.loads(raw_line.decode("utf-8"))
                        except ValueError:
                            frame = None
                        if isinstance(frame, dict):
                            keep_going = self._dispatch_request(frame)
                            if not keep_going:
                                return
                    nl = buf.find(b"\n")
                try:
                    chunk = os.read(self._fd_in, 65536)
                except InterruptedError:
                    continue
                except OSError:
                    break
                if not chunk:
                    # 仅用于单测验证 fd 3 POLLHUP 2.0s 看门狗自毁防线。
                    if os.environ.get("ELVES_SIDECAR_TEST_STALL_ON_EOF") == "1":
                        time.sleep(30.0)
                    break
                if len(buf) + len(chunk) > MAX_FRAME_BYTES:
                    break
                buf += chunk
        finally:
            self.cleanup()

    def cleanup(self):
        self._shutting_down.set()
        self._inotify.close()
        with self._cb_lock:
            for cb in self._control_blocks.values():
                cb.unwatched = True
                cb.release_held_lock()
            self._control_blocks.clear()
        self._bulkhead2.shutdown(wait=False, cancel_futures=True)
        self._bulkhead3.shutdown(wait=False, cancel_futures=True)
        self._zygote.close()
        self._writer.close()


# ============================================================================
# 6. 启动前单线程初始化：dup2(0->3,1->4)、LOGIN_ENV、claude_shared、预 fork Zygote 与看门狗
# ============================================================================


def _capture_login_env() -> dict:
    """按 $SHELL -> /bin/bash -> /bin/sh 顺序一次性捕获登录环境变量字典。"""
    base = dict(os.environ)
    candidates = []
    user_shell = os.environ.get("SHELL", "").strip()
    if user_shell and os.path.isabs(user_shell):
        candidates.append(user_shell)
    for fallback in ("/bin/bash", "/bin/sh"):
        if fallback not in candidates:
            candidates.append(fallback)
    for shell_path in candidates:
        if not os.path.exists(shell_path):
            continue
        try:
            sentinel = b"__ELVES_SIDECAR_ENV_BEGIN__\x00"
            proc = subprocess.run(
                [shell_path, "-lc", "printf '__ELVES_SIDECAR_ENV_BEGIN__\\0'; env -0"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=3.0,
                close_fds=True,
            )
            if proc.returncode == 0 and proc.stdout:
                marker_idx = proc.stdout.rfind(sentinel)
                if marker_idx < 0:
                    continue
                env_blob = proc.stdout[marker_idx + len(sentinel) :]
                captured = {}
                for item in env_blob.split(b"\x00"):
                    if not item or b"=" not in item:
                        continue
                    k, v = item.split(b"=", 1)
                    captured[k.decode("utf-8", errors="replace")] = v.decode("utf-8", errors="replace")
                if captured:
                    # 保留由父网关注入的追踪令牌与测试覆写目录，避免登录 shell 清理掉关键上下文。
                    for keep_key in ("ELVES_WSL_TOKEN", "CLAUDE_CONFIG_DIR", "ELVES_SIDECAR_FORCE_STAT_PREFIX"):
                        if keep_key in base and keep_key not in captured:
                            captured[keep_key] = base[keep_key]
                    return captured
        except (OSError, subprocess.SubprocessError):
            continue
    return base


def _load_claude_shared_module(source_text: str):
    mod = types.ModuleType("claude_shared")
    mod.__file__ = "claude_shared.py"
    exec(compile(source_text, "claude_shared.py", "exec"), mod.__dict__)
    return mod


def _read_bootstrap_line(fd_in: int, prefetched: bytes):
    buf = prefetched
    while True:
        nl = buf.find(b"\n")
        if nl >= 0:
            return buf[:nl], buf[nl + 1 :]
        chunk = os.read(fd_in, 65536)
        if not chunk:
            raise EOFError("Sidecar 引导阶段未收到 claude_shared.py 载荷")
        buf += chunk


def _start_fd3_pollhup_watchdog(fd_in: int, zygote_pid: int, shutting_down_event: threading.Event):
    """OPT-046（2-a1）：监听 fd 3 POLLHUP|POLLERR 持续满 2.0s 且未正常关停时自毁自身与 Zygote 进程组。"""

    def _watch():
        poller = select.poll()
        poller.register(fd_in, 0)
        mask = select.POLLHUP | select.POLLERR | select.POLLNVAL
        lost_since = None
        while not shutting_down_event.is_set():
            try:
                events = poller.poll(200)
            except InterruptedError:
                continue
            except OSError:
                break
            rev = events[0][1] if events else 0
            if rev & mask:
                now = time.monotonic()
                if lost_since is None:
                    lost_since = now
                elif now - lost_since >= WATCHDOG_POLLHUP_SECONDS:
                    if shutting_down_event.is_set():
                        return
                    # 先温和终止 Zygote 子进程，等 0.3s 后再对 Zygote 与自身进程组升级 SIGKILL，
                    # 避免主进程在首轮 SIGTERM 自杀导致 SIGKILL 升级永远执行不到。
                    if zygote_pid > 1:
                        with contextlib.suppress(OSError):
                            os.kill(zygote_pid, signal.SIGTERM)
                    time.sleep(0.3)
                    if zygote_pid > 1:
                        with contextlib.suppress(OSError):
                            os.kill(zygote_pid, signal.SIGKILL)
                    try:
                        pgid = os.getpgrp()
                        if pgid == os.getpid():
                            os.killpg(pgid, signal.SIGKILL)
                        else:
                            os.kill(os.getpid(), signal.SIGKILL)
                    except OSError:
                        pass
                    os._exit(1)
                time.sleep(0.05)
            else:
                lost_since = None

    threading.Thread(target=_watch, name="elves-sidecar-pollhup-watchdog", daemon=True).start()


def main():
    # 第一步（起任何线程前）：dup2(0->3, 1->4) 并重绑 fd 0/1 -> /dev/null，同时零阻塞排干 BufferedReader 预读字节。
    os.dup2(0, 3)
    os.dup2(1, 4)
    os.set_inheritable(3, False)
    os.set_inheritable(4, False)
    devnull_fd = os.open(os.devnull, os.O_RDWR)
    try:
        os.dup2(devnull_fd, 0)
        os.dup2(devnull_fd, 1)
    finally:
        os.close(devnull_fd)

    # 此时 fd 0 已指向 /dev/null，读取 sys.stdin.buffer 仅取出 bootstrap readline() 预读进缓冲的字节，绝不阻塞。
    prefetched = b""
    try:
        if hasattr(sys.stdin, "buffer"):
            prefetched = sys.stdin.buffer.read() or b""
    except Exception:
        prefetched = b""
    sys.stdin = open(0, "r", encoding="utf-8", closefd=False)
    sys.stdout = open(1, "w", encoding="utf-8", closefd=False)

    init_cwd = os.getcwd()
    base_env = dict(os.environ)

    # 第二步（单线程）：读取引导帧，将 claude_shared.py 载入内存命名空间，后续经 COW 零拷贝共享给 Zygote。
    bootstrap_line, remainder = _read_bootstrap_line(3, prefetched)
    boot_obj = json.loads(bootstrap_line.decode("utf-8"))
    shared_src = base64.b64decode(boot_obj["claude_shared_b64"].encode("ascii")).decode("utf-8")
    claude_mod = _load_claude_shared_module(shared_src)

    # 第三步（单线程）：一次性按 $SHELL -> bash -> sh 捕获 LOGIN_ENV。
    login_env = _capture_login_env()

    # 第四步（单线程，创建任何后台线程前）：建立进程组并预 fork 单线程 Zygote 子进程。
    with contextlib.suppress(OSError):
        os.setpgrp()
    parent_sock, zygote_sock = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
    zygote_pid = os.fork()
    if zygote_pid == 0:
        parent_sock.close()
        # Zygote 立即关闭协议管道 fd 3/4，确保子进程与所有孙进程物理无法污染协议通道。
        with contextlib.suppress(OSError):
            os.close(3)
        with contextlib.suppress(OSError):
            os.close(4)
        _zygote_loop(zygote_sock, claude_mod, login_env, base_env, init_cwd)
        os._exit(0)

    zygote_sock.close()
    zygote_client = ZygoteClient(parent_sock, zygote_pid)
    server = SidecarServer(3, 4, remainder, claude_mod, zygote_client, login_env, base_env, init_cwd)

    # 第五步：启动 fd 3 POLLHUP 2.0s 看门狗线程，随后进入主帧服务循环。
    _start_fd3_pollhup_watchdog(3, zygote_pid, server._shutting_down)
    server.serve()
    return 0


if __name__ == "__main__":
    sys.exit(main())
