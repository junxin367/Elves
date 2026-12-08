"""所属 WSL 用户的原生会话删除器。只处理明确 UUID 及原生关联记录，不删除工作区。"""
import contextlib
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
import uuid

PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
LIMIT = 4096
MAX_INDEX = 64 * 1024 * 1024
MAX_WAL_INSPECT_BYTES = 256 * 1024 * 1024


def require(condition, message="原生会话清理条件未满足"):
    # 删除边界不能使用会被 PYTHONOPTIMIZE / -O 关闭的 assert。
    if not condition:
        raise ValueError(message)


def identity(value):
    require(isinstance(value, str) and str(uuid.UUID(value)) == value, "原生会话 ID 无效")
    return value


def safe(root, relative):
    relative = Path(relative)
    require(not relative.is_absolute() and ".." not in relative.parts, "删除路径越界")
    path = root
    for part in relative.parts:
        path /= part
        require(not path.is_symlink(), "会话数据包含符号链接，未删除")
    require(path.resolve().is_relative_to(root), "删除路径越界")
    return path


def stamp(path):
    info = path.stat()
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]


def read(path):
    require(path.stat().st_size <= MAX_INDEX, "会话索引过大，无法安全清理")
    return path.read_bytes()


def atomic(path, data, expected):
    require(stamp(path) == expected, "会话索引并发变化，停止清理")
    fd, name = tempfile.mkstemp(prefix=".elves-delete-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(name, path.stat().st_mode & 0o777)
        require(stamp(path) == expected, "会话索引并发变化，停止清理")
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def proto_varint(blob, offset):
    value = shift = 0
    while offset < len(blob) and shift < 70:
        byte = blob[offset]
        offset += 1
        value |= (byte & 127) << shift
        if not byte & 128:
            return value, offset
        shift += 7
    raise ValueError("原生摘要 protobuf 损坏")


def proto_fields(blob):
    offset = 0
    while offset < len(blob):
        start = offset
        tag, offset = proto_varint(blob, offset)
        wire = tag & 7
        if wire == 0:
            _, end = proto_varint(blob, offset)
        elif wire in (1, 5):
            end = offset + (8 if wire == 1 else 4)
        elif wire == 2:
            size, offset = proto_varint(blob, offset)
            end = offset + size
        else:
            raise ValueError("原生摘要 protobuf 格式不支持")
        require(tag >> 3 and end <= len(blob), "原生摘要 protobuf 损坏")
        yield tag >> 3, wire, blob[offset:end], blob[start:end]
        offset = end


def filter_index(kind, data, ids):
    if kind == "proto":
        output, seen = [], set()
        for number, wire, value, raw in proto_fields(data):
            require(number == 1 and wire == 2, "原生摘要字段发生变化，未删除")
            keys = [part.decode() for field, form, part, _ in proto_fields(value)
                    if field == 1 and form == 2]
            require(len(keys) == 1 and keys[0] not in seen, "原生摘要身份不明确")
            seen.add(keys[0])
            if keys[0] not in ids:
                output.append(raw)
        return b"".join(output)
    if kind == "jsonl":
        output = []
        for line in data.splitlines(keepends=True):
            if not line.strip():
                output.append(line)
                continue
            row = json.loads(line)
            require(isinstance(row, dict), "原生历史索引格式无效")
            if row.get("sessionId") not in ids:
                output.append(line)
        return b"".join(output)
    value = json.loads(data)
    if kind == "claude-index":
        require(isinstance(value.get("entries"), list), "Claude 会话索引格式无效")
        value["entries"] = [row for row in value["entries"] if row.get("sessionId") not in ids]
    else:
        require(isinstance(value.get("conversations"), dict), "Antigravity 会话缓存格式无效")
        for sid in ids:
            value["conversations"].pop(sid, None)
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def claude_index_mentions(data, sid):
    # 项目 sessions-index.json 是否记录了该会话；claude-index 过滤会重排格式，不能用“过滤后字节不同”判断。
    value = json.loads(data)
    require(isinstance(value.get("entries"), list), "Claude 会话索引格式无效")
    return any(isinstance(row, dict) and row.get("sessionId") == sid for row in value["entries"])


def agy_presence_unoccupied(root, sid):
    for product in PRODUCTS:
        try:
            path = safe(root, product + "/presence/" + sid + ".lock")
        except Exception:
            return False
        if not path.exists():
            continue
        try:
            with path.open("rb") as lock:
                # 预检使用共享锁 LOCK_SH：与外部排他锁互斥，与 Elves 自身只读占用探测兼容不互撞；
                # 真正删盘窗口（execute 阶段）仍由 LOCK_EX 排他锁守护。
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
                fcntl.flock(lock, fcntl.LOCK_UN)
        except OSError:
            return False
    return True


def agy_files_unoccupied(paths):
    proc = Path("/proc")
    if not proc.is_dir():
        return False
    targets = {os.path.realpath(str(p)) for p in paths}
    my_pid = str(os.getpid())
    my_uid = os.getuid()
    for process in proc.iterdir():
        if not process.name.isdigit() or process.name == my_pid:
            continue
        try:
            if process.stat().st_uid != my_uid:
                continue
            for fd in (process / "fd").iterdir():
                try:
                    if os.path.realpath(os.readlink(fd)) in targets:
                        return False
                except OSError:
                    continue
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
    return True


def agy_steps_all_terminal(db):
    # 与本机 Rust 实现共用官方 CortexStepStatus 终态白名单（经 agy 1.5.20 原生描述符核对）：
    # 3=DONE, 4=INVALID, 5=CLEARED, 6=CANCELED, 7=ERROR, 12=INTERRUPTED；其余一律视为非终态。
    row = db.execute(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN typeof(status) = 'integer' "
        "AND status IN (3, 4, 5, 6, 7, 12) THEN 0 ELSE 1 END), 0) FROM steps"
    ).fetchone()
    return bool(row and row[0] > 0 and row[1] == 0)


def agy_db_idle(root, product, sid):
    # 原生 agy 1.5.20 的 ListConversations 会把所属摘要的 status 写为空字符串（运行中会话亦然）；
    # 仅在 presence 锁未占用、对话 .db/-wal/-shm 无进程打开且 steps 均为已确认终态时才认定空闲。
    if not agy_presence_unoccupied(root, sid):
        return False
    try:
        db_path = safe(root, product + "/conversations/" + sid + ".db")
        if not db_path.exists() or not db_path.is_file():
            return False
        watched = [db_path]
        wal_path = safe(root, product + "/conversations/" + sid + ".db-wal")
        shm_path = safe(root, product + "/conversations/" + sid + ".db-shm")
        for side in (wal_path, shm_path):
            if side.exists():
                if not side.is_file():
                    return False
                watched.append(side)
        if not agy_files_unoccupied(watched):
            return False
        wal_len = wal_path.stat().st_size if wal_path.exists() else 0
        if wal_len > 0:
            if db_path.stat().st_size + wal_len > MAX_WAL_INSPECT_BYTES:
                return False
            with tempfile.TemporaryDirectory(prefix="elves-agy-check-") as temp_dir:
                temp_db = Path(temp_dir) / "session.db"
                temp_wal = Path(temp_dir) / "session.db-wal"
                shutil.copy2(db_path, temp_db)
                shutil.copy2(wal_path, temp_wal)
                # 仅在临时副本目录读写打开，使 SQLite 能安全重放 `-wal`（避免无 `-shm` 时 `mode=ro` 触发 SQLITE_READONLY_RECOVERY）。
                with contextlib.closing(sqlite3.connect(str(temp_db))) as db:
                    return agy_steps_all_terminal(db)
        with contextlib.closing(sqlite3.connect(db_path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            return agy_steps_all_terminal(db)
    except Exception:
        return False


def agy_blank_status_steps_terminal(root, sid, rows):
    """供 WSL 路线 2 延迟删除使用：调用方已通过 `wsl_occupancy_detailed_with_explicit_exempt`
    确认仅自家忙共享宿主持有 `.db` 句柄，此处在 presence 锁空闲与摘要非忙前提下，
    把 `.db` 及非空 `-wal` 拷贝至临时目录核验 `steps` 全为终态（不触碰原库）。"""
    if not agy_presence_unoccupied(root, sid):
        return False
    try:
        owners = []
        for product in PRODUCTS:
            if any(safe(root, product + "/conversations/" + sid + ext).exists() for ext in (".db", ".pb")):
                owners.append(product)
        if len(owners) != 1:
            return False
        product = owners[0]
        copies = rows.get(sid) or []
        owner_row = next((copy for copy in copies if copy["product"] == product), None)
        if owner_row is None:
            return False
        if not all(not copy["busy"] and copy["status"] in ("", "CASCADE_RUN_STATUS_IDLE") for copy in copies):
            return False
        db_path = safe(root, product + "/conversations/" + sid + ".db")
        if not db_path.exists() or not db_path.is_file():
            return False
        wal_path = safe(root, product + "/conversations/" + sid + ".db-wal")
        wal_len = 0
        if wal_path.exists():
            if not wal_path.is_file():
                return False
            wal_len = wal_path.stat().st_size
        if db_path.stat().st_size + wal_len > MAX_WAL_INSPECT_BYTES:
            return False
        with tempfile.TemporaryDirectory(prefix="elves-agy-blank-check-") as temp_dir:
            temp_db = Path(temp_dir) / "session.db"
            shutil.copy2(db_path, temp_db)
            if wal_len > 0:
                shutil.copy2(wal_path, Path(temp_dir) / "session.db-wal")
            with contextlib.closing(sqlite3.connect(str(temp_db))) as db:
                return agy_steps_all_terminal(db)
    except Exception:
        return False


def agy_rows(root):
    rows, databases = {}, []
    for product in PRODUCTS:
        path = safe(root, product + "/conversation_summaries.db")
        if not path.exists():
            continue
        databases.append(str(path.relative_to(root)))
        with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            for sid, parent, busy, status, steps, source in db.execute(
                    "SELECT conversation_id,parent_conversation_id,not_fully_idle,status,step_count,app_data_dir FROM conversation_summaries"):
                identity(sid)
                require(source in ("", *PRODUCTS), "原生会话归属不明")
                require(isinstance(parent, str) and busy in (0, 1) and isinstance(status, str)
                        and isinstance(steps, int) and steps >= 0, "原生会话执行状态字段无效")
                # 用户要求跨 CLI/桌面/IDE 删除同一原生会话；副本步数和缺省状态允许异步更新，
                # 必须保留来源，随后按实际数据归属和本次删除范围核对，不能全局整行判冲突。
                rows.setdefault(sid, []).append({
                    "product": product, "parent": parent, "busy": bool(busy),
                    "status": status, "steps": steps, "source": source,
                })
    return rows, databases


def agy_native_data_exists(root, sid):
    # 任一产品目录仍有对话文件（.db/-wal/-shm/.pb）时，原生会话仍可能存在或运行，不能当作“仅剩残留”。
    return any(
        safe(root, product + "/conversations/" + sid + suffix).exists()
        for product in PRODUCTS
        for suffix in (".db", ".db-wal", ".db-shm", ".pb")
    )


def agy_residue_exists(root, sid):
    # 是否有 brain/<id>、annotations/<id>.pbtxt 或 conversations_precompact/<id>.* 残留。
    return any(
        safe(root, product + tail).exists()
        for product in PRODUCTS
        for tail in (
            "/brain/" + sid,
            "/annotations/" + sid + ".pbtxt",
            "/conversations_precompact/" + sid + ".db",
            "/conversations_precompact/" + sid + ".db-wal",
            "/conversations_precompact/" + sid + ".db-shm",
        )
    )


def scan_brain_tree(root_dir, file_counter):
    hasher = hashlib.sha256()
    tree_files = 0
    tree_dirs = 0

    def walk(current_dir, rel_prefix, dir_mode):
        nonlocal tree_files, tree_dirs
        tree_dirs += 1
        rel_bytes = rel_prefix.encode("utf-8")
        hasher.update(b"D")
        hasher.update(len(rel_bytes).to_bytes(8, "little"))
        hasher.update(rel_bytes)
        hasher.update(f":{dir_mode}".encode("ascii"))

        child_dirs = []
        child_files = []
        with os.scandir(current_dir) as entries:
            for entry in entries:
                name = entry.name
                require("/" not in name and "\\" not in name and name not in (".", ".."), "会话文件名包含非法路径分隔符")
                require(not entry.is_symlink(), "会话数据包含符号链接，未删除")
                st = entry.stat(follow_symlinks=False)
                if stat.S_ISDIR(st.st_mode):
                    child_dirs.append((name, entry.path, stat.S_IMODE(st.st_mode)))
                else:
                    require(stat.S_ISREG(st.st_mode), "会话目录包含特殊文件")
                    child_files.append((name, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, stat.S_IMODE(st.st_mode)))

        child_files.sort(key=lambda item: item[0])
        for name, dev, ino, size, mtime_ns, mode in child_files:
            file_counter[0] += 1
            require(file_counter[0] <= 100000, "会话文件数量过多")
            tree_files += 1
            child_rel = name if not rel_prefix else rel_prefix + "/" + name
            child_bytes = child_rel.encode("utf-8")
            hasher.update(b"F")
            hasher.update(len(child_bytes).to_bytes(8, "little"))
            hasher.update(child_bytes)
            hasher.update(f"{dev}:{ino}:{size}:{mtime_ns}:{mode}".encode("ascii"))

        child_dirs.sort(key=lambda item: item[0])
        for name, child_path, child_mode in child_dirs:
            child_rel = name if not rel_prefix else rel_prefix + "/" + name
            walk(child_path, child_rel, child_mode)

    root_st = os.lstat(str(root_dir))
    require(not stat.S_ISLNK(root_st.st_mode) and stat.S_ISDIR(root_st.st_mode), "会话目录状态异常，未删除")
    walk(str(root_dir), "", stat.S_IMODE(root_st.st_mode))
    return {"files": tree_files, "directories": tree_dirs, "sha256": hasher.hexdigest()}


def _open_dir_nofollow(name, dir_fd=None):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        if dir_fd is None:
            return os.open(name, flags)
        return os.open(name, flags, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError("会话数据包含符号链接，未删除") from exc
        raise


def _remove_dir_fd(dir_fd):
    st = os.fstat(dir_fd)
    require(stat.S_ISDIR(st.st_mode), "会话目录状态异常，未删除")
    need_bits = stat.S_IRUSR | stat.S_IWUSR | stat.S_IXUSR
    if (st.st_mode & need_bits) != need_bits:
        os.fchmod(dir_fd, stat.S_IMODE(st.st_mode) | need_bits)
    for name in os.listdir(dir_fd):
        child_st = os.lstat(name, dir_fd=dir_fd)
        require(not stat.S_ISLNK(child_st.st_mode), "会话数据包含符号链接，未删除")
        if stat.S_ISDIR(child_st.st_mode):
            child_fd = _open_dir_nofollow(name, dir_fd=dir_fd)
            try:
                _remove_dir_fd(child_fd)
            finally:
                os.close(child_fd)
            os.rmdir(name, dir_fd=dir_fd)
        else:
            os.unlink(name, dir_fd=dir_fd)


def remove_tree_no_follow(target):
    # Linux/WSL 就地删除必须全程使用 O_NOFOLLOW + dir_fd，彻底消除 lstat/chmod/scandir 间的符号链接 TOCTOU 窗口。
    path_str = str(target)
    try:
        st = os.lstat(path_str)
    except FileNotFoundError:
        return
    require(not stat.S_ISLNK(st.st_mode), "会话数据包含符号链接，未删除")
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(path_str)
        return
    try:
        fd = _open_dir_nofollow(path_str)
    except FileNotFoundError:
        return
    try:
        _remove_dir_fd(fd)
    finally:
        os.close(fd)
    os.rmdir(path_str)


def prepare(backend, root, sid, check_idle=True, extra_ids=None):
    identity(sid)
    normalized_extras = []
    if backend == "antigravity" and extra_ids:
        require(isinstance(extra_ids, list) and len(extra_ids) <= LIMIT, "删除目标数量无效")
        for extra in extra_ids:
            identity(extra)
            if extra != sid and extra not in normalized_extras:
                normalized_extras.append(extra)
        normalized_extras.sort()
    paths, indexes, ids, busy_ids = [], [], [sid], []
    if backend == "claude":
        projects = safe(root, "projects")
        # 用户要求（AGY-001 扩展到所有实例）：Elves 里仍有记录、原生 `<id>.jsonl` 已被外部清理的 Claude 会话
        # 仍须能被永久删除，不能因找不到会话文件永远停在“无法唯一定位”。必须保留的约束
        # （与 Rust 实现 `claude::prepare_in` 保持一致）：
        # 1) `projects` 目录必须存在，否则可能是环境或用户目录错误，仍拒绝；
        # 2) 多个项目目录下都有同名 jsonl 仍拒绝（无法确定归属）；
        # 3) 仅剩残留时清理范围只限各项目目录下的 `<id>` 子代理目录、tasks/file-history/session-env/debug/todos 中该 ID 的残留，
        #    以及确实记录了该 ID 的项目 `sessions-index.json` 条目和 `history.jsonl` 条目；占用仍由原生进程登记核对。
        require(projects.is_dir(), "无法唯一定位 Claude 原生会话，未删除")
        logs = list(projects.glob("*/" + sid + ".jsonl"))
        require(len(logs) <= 1, "无法唯一定位 Claude 原生会话，未删除")
        project_indexes = []
        if logs:
            parent = logs[0].parent
            paths += [str(logs[0].relative_to(root)), str((parent / sid).relative_to(root))]
            project_indexes.append(parent / "sessions-index.json")
        else:
            for project in sorted(projects.iterdir()):
                if project.is_symlink() or not project.is_dir():
                    continue
                paths.append(str((project / sid).relative_to(root)))
                index = project / "sessions-index.json"
                if index.exists() and claude_index_mentions(read(index), sid):
                    project_indexes.append(index)
        paths += [str((root / name / sid).relative_to(root)) for name in ("tasks", "file-history", "session-env")]
        paths += ["debug/" + sid + ".txt"]
        paths += [str(p.relative_to(root)) for p in safe(root, "todos").glob(sid + "-*.json")]
        for path, kind in [(index, "claude-index") for index in project_indexes] + [(root / "history.jsonl", "jsonl")]:
            if path.exists():
                indexes.append({"path": str(path.relative_to(root)), "kind": kind})
        databases = []
    else:
        rows, databases = agy_rows(root)
        # 「仅剩残留」的原生会话：摘要库已无该 ID 的行，且三个产品目录都没有对话文件，
        # 只可能剩 brain/<id>、annotations/<id>.pbtxt 或什么都没有。
        # 用户要求（AGY-001）：扫描导入的 AGY 会话在原生索引与对话文件已缺失时仍须能被永久删除。
        # 必须保留的约束（与 Rust 实现 `resolve_scope` 保持一致）：
        # 1) 至少读到一个摘要库才能断言“索引缺失”，否则可能是环境/用户目录错误，仍拒绝；
        # 2) 仍有对话文件却缺摘要行时无法确认是否在运行，仍拒绝；
        # 3) 子会话由其他摘要行的 parent 发现，不依赖目标自身的行，仍逐个核验；
        # 4) 清理范围只限 brain/<id>、annotations/<id>.pbtxt 与索引文件中该 ID 的条目，占用以 presence 锁为准。
        orphans = []
        if sid not in rows:
            require(
                bool(databases) and not agy_native_data_exists(root, sid),
                "缺少原生会话索引，无法核对关联子会话",
            )
            orphans.append(sid)
        # 单轮 `/rewind` 清空重建新原生会话后，被替代的旧原生 ID 一并纳入同一删除计划：
        # 有索引的按正常会话处理；缺索引时与目标同一规则——仍有对话文件则拒绝，
        # 仅剩 brain/注释残留则一并清理，磁盘上什么都没有则跳过。
        for extra in normalized_extras:
            if extra in rows:
                if extra not in ids:
                    require(len(ids) < LIMIT, "原生子会话关联重复、循环或过多")
                    ids.append(extra)
            else:
                require(
                    not agy_native_data_exists(root, extra),
                    "被替代的旧原生会话缺少索引，无法确认状态，本次未删除",
                )
                if agy_residue_exists(root, extra) and extra not in ids:
                    require(len(ids) < LIMIT, "原生子会话关联重复、循环或过多")
                    ids.append(extra)
                    orphans.append(extra)
        for current in ids:
            for child, copies in sorted(rows.items()):
                if any(row["parent"] == current for row in copies):
                    require(child not in ids and len(ids) < LIMIT, "原生子会话关联重复、循环或过多")
                    ids.append(child)
        step_counts = {}
        for current in ids:
            if current in rows and rows[current]:
                step_counts[current] = max(copy["steps"] for copy in rows[current])
            if current in orphans:
                # 仅剩残留没有摘要行与对话库可核验执行状态，只能以 presence 锁判断是否仍被原生客户端持有。
                idle = agy_presence_unoccupied(root, current)
                if not idle:
                    busy_ids.append(current)
                require(not check_idle or idle, "会话或关联子会话仍在执行或状态未知")
                if check_idle:
                    for product in PRODUCTS:
                        paths += [
                            product + "/brain/" + current,
                            product + "/annotations/" + current + ".pbtxt",
                            product + "/conversations_precompact/" + current + ".db",
                            product + "/conversations_precompact/" + current + ".db-wal",
                            product + "/conversations_precompact/" + current + ".db-shm",
                        ]
                continue
            owners = []
            for product in PRODUCTS:
                if any(safe(root, product + "/conversations/" + current + ext).exists() for ext in (".db", ".pb")):
                    owners.append(product)
            if not owners:
                # 共享摘要库可能被同实例其他活跃 agy 进程回写已删会话的幽灵摘要行（如临时侧边闲置清盘后）：
                # 必须核验连 .db-wal/.db-shm 在内的原生数据文件均不存在，且全部摘要副本 parent 一致、非忙碌且 presence 空闲。
                require(not agy_native_data_exists(root, current), "无法唯一定位原生会话数据目录")
                copies = rows[current]
                if copies:
                    first_parent = copies[0]["parent"]
                    require(
                        all(copy["parent"] == first_parent for copy in copies),
                        "目标或关联子会话的父子关联索引互相冲突，本次未删除",
                    )
                summaries_clean = all(
                    not copy["busy"] and copy["status"] in ("", "CASCADE_RUN_STATUS_IDLE")
                    for copy in copies
                )
                idle = summaries_clean and agy_presence_unoccupied(root, current)
                if not idle:
                    busy_ids.append(current)
                require(not check_idle or idle, "会话或关联子会话仍在执行或状态未知")
                if check_idle:
                    for product in PRODUCTS:
                        paths += [
                            product + "/brain/" + current,
                            product + "/annotations/" + current + ".pbtxt",
                            product + "/conversations_precompact/" + current + ".db",
                            product + "/conversations_precompact/" + current + ".db-wal",
                            product + "/conversations_precompact/" + current + ".db-shm",
                        ]
                continue
            require(len(owners) == 1, "无法唯一定位原生会话数据目录")
            product = owners[0]
            copies = rows[current]
            row = next((copy for copy in copies if copy["product"] == product), None)
            require(row is not None, "原生会话所属目录缺少索引，无法确认状态，本次未删除")
            require(row["source"] in ("", product), "原生会话所属目录与索引归属不符，本次未删除")
            require(all(copy["parent"] == row["parent"] for copy in copies),
                    "目标或关联子会话的父子关联索引互相冲突，本次未删除")
            # 与 Windows 实现一致：所属目录须有空闲证据，任一副本明确忙碌或状态未知仍拒绝；
            # 非所属目录的空状态与步数差异不能独立决定删除，也不能掩盖真实活动；
            # 所属目录因原生 ListConversations 同步为空状态且已有历史时，须经本地锁、句柄与 steps 终态联合核验。
            replicas_clean = all(not copy["busy"] and copy["status"] in ("", "CASCADE_RUN_STATUS_IDLE") for copy in copies)
            owner_idle = (
                not row["busy"]
                and (
                    row["status"] == "CASCADE_RUN_STATUS_IDLE"
                    or (not row["status"] and (row["steps"] == 0 or agy_db_idle(root, product, current)))
                )
            )
            idle = owner_idle and replicas_clean
            if not idle:
                busy_ids.append(current)
            require(not check_idle or idle, "会话或关联子会话仍在执行或状态未知")
            if check_idle:
                paths += [product + "/conversations/" + current + ext for ext in (".db", ".db-wal", ".db-shm", ".pb")]
                paths += [product + "/conversations_precompact/" + current + ext for ext in (".db", ".db-wal", ".db-shm")]
                paths += [product + "/brain/" + current, product + "/annotations/" + current + ".pbtxt"]
        if not check_idle:
            # 轻量 discover 跳过数千个 brain/ 文件遍历与大索引解析，仅返回关联范围、忙闲状态与步数基线。
            plan = {
                "backend": backend, "root": str(root), "ids": ids, "paths": [],
                "indexes": [], "databases": databases, "files": {}, "directories": [],
                "busyIds": busy_ids, "stepCounts": step_counts, "discoverOnly": True,
            }
            if normalized_extras:
                plan["extraIds"] = normalized_extras
            return plan
        for product in PRODUCTS:
            for tail, kind in [("jetbox_summaries_proto.pb", "proto"), ("cache/conversation_metadata.json", "json")]:
                path = safe(root, product + "/" + tail)
                if path.exists():
                    indexes.append({"path": str(path.relative_to(root)), "kind": kind})
    plan = {"backend": backend, "root": str(root), "ids": ids, "paths": paths,
            "indexes": indexes, "databases": databases, "files": {}, "directories": [], "busyIds": busy_ids}
    if backend == "antigravity":
        plan["brainTrees"] = {}
        if step_counts:
            plan["stepCounts"] = step_counts
    if normalized_extras:
        plan["extraIds"] = normalized_extras
    file_counter = [0]
    for relative in paths:
        path = safe(root, relative)
        if not path.exists():
            continue
        if path.is_dir():
            if backend == "antigravity":
                plan["brainTrees"][relative] = scan_brain_tree(path, file_counter)
            else:
                plan["directories"].append(relative)
                for child in path.rglob("*"):
                    child = safe(root, str(child.relative_to(root)))
                    if child.is_dir():
                        plan["directories"].append(str(child.relative_to(root)))
                    else:
                        require(child.is_file(), "会话目录包含特殊文件")
                        file_counter[0] += 1
                        require(file_counter[0] <= 100000, "会话文件数量过多")
                        plan["files"][str(child.relative_to(root))] = stamp(child)
        else:
            require(path.is_file(), "会话记录不是普通文件")
            file_counter[0] += 1
            require(file_counter[0] <= 100000, "会话文件数量过多")
            plan["files"][relative] = stamp(path)
    for index in indexes:
        path = safe(root, index["path"])
        filter_index(index["kind"], read(path), ids)  # 全部解析成功后才允许进入删除阶段。
        index["stamp"] = stamp(path)
    return plan


def holders(root, plan, executable=None):
    ids = set(plan["ids"])
    if plan["backend"] == "claude":
        for path in safe(root, "sessions").glob("*.json"):
            try:
                row = json.loads(path.read_text())
                if row.get("sessionId") not in ids:
                    continue
                pid = int(row.get("pid", path.stem))
                state = (Path("/proc") / str(pid) / "stat").read_text().rsplit(") ", 1)[1].split()
                if state[0] != "Z" and (row.get("procStart") is None or str(row["procStart"]) == state[19]):
                    raise RuntimeError("Claude 会话仍被原生进程持有，请先释放占用")
            except (FileNotFoundError, ProcessLookupError):
                continue
        # Claude 原生进程登记是会话持有者来源；不能把 systemd 等非客户端的不可读 fd 当成会话占用。
        return
    targets = {str(safe(root, rel)) for rel in plan["files"]}
    brain_roots = [str(safe(root, rel)) for rel in plan.get("brainTrees", {})]
    brain_exact = set(brain_roots)
    brain_prefixes = tuple(item + "/" for item in brain_roots)
    for process in Path("/proc").iterdir():
        if not process.name.isdigit() or int(process.name) == os.getpid():
            continue
        try:
            if process.stat().st_uid != os.getuid():
                continue
            native_names = {"agy", "language_server"}
            if executable:
                native_names.add(Path(executable).name[:15])
            if (process / "comm").read_text().strip() not in native_names:
                continue
            for fd in (process / "fd").iterdir():
                try:
                    target = os.readlink(fd)
                    if target.startswith("/"):
                        target = os.path.realpath(target)
                    if target in targets or target in brain_exact or target.startswith(brain_prefixes):
                        raise RuntimeError("会话文件仍被其他进程持有，未删除")
                except OSError:
                    pass
        except (FileNotFoundError, ProcessLookupError, PermissionError, OSError):
            pass


def verify_remaining(root, plan):
    require(not plan.get("discoverOnly"), "仅发现计划不能用于删除结果核对")
    for path in plan["paths"]:
        if safe(root, path).exists():
            return path
    # 用户要求（2026-12-07）：Antigravity 的 `conversation_summaries.db` / `jetbox_summaries_proto.pb` /
    # `cache/conversation_metadata.json` 由同实例全部活跃 `agy` 进程共享并持续由内存快照回写；
    # 只要目标及关联子会话的全部实体数据（`plan["paths"]`）均已彻底消失即确认永久删除，不再被其他进程写回的幽灵摘要卡死。
    # 同步核对本机 Rust 实现 `session_deletion/agy.rs` 的 `verify_remaining` 与产品规范“各实例统一永久删除”。
    if plan["backend"] == "antigravity":
        return None
    for relative in plan["databases"]:
        path = safe(root, relative)
        if path.exists():
            with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                if any(db.execute("SELECT 1 FROM conversation_summaries WHERE conversation_id=?", (sid,)).fetchone()
                       for sid in plan["ids"]):
                    return relative
    for index in plan["indexes"]:
        path = safe(root, index["path"])
        if not path.exists():
            continue
        content = read(path)
        filtered = filter_index(index["kind"], content, plan["ids"])
        if index["kind"] in ("proto", "jsonl"):
            if filtered != content:
                return index["path"]
        elif json.loads(filtered) != json.loads(content):
            return index["path"]
    return None


def verify(root, plan):
    return verify_remaining(root, plan) is None


def clean_agy_index_best_effort(root, index, ids):
    # 尽力用最新内容按 CAS 过滤共享 `jetbox_summaries_proto.pb` / `cache/conversation_metadata.json`，
    # 避免并发覆盖其他活跃 `agy` 会话的写入，也不在并发争用时中止已提交的实体清理。
    # 同步核对本机 Rust 实现 `session_deletion/agy.rs` 的 `clean_shared_index_best_effort`。
    try:
        path = safe(root, index["path"])
    except Exception:
        return
    for attempt in range(3):
        try:
            if not path.exists():
                return
            before = stamp(path)
            content = read(path)
            filtered = filter_index(index["kind"], content, ids)
            unchanged = (filtered == content) if index["kind"] == "proto" else (json.loads(filtered) == json.loads(content))
            if unchanged:
                return
            atomic(path, filtered, before)
            return
        except Exception:
            if attempt < 2:
                time.sleep(0.02 * (attempt + 1))


def _agy_plan_without_index_stamps(plan):
    copy = dict(plan)
    copy["indexes"] = [{"path": item["path"], "kind": item["kind"]} for item in plan.get("indexes", [])]
    return copy


def execute(root, plan, progress, executable=None):
    require(not plan.get("discoverOnly"), "删除计划未完整准备，本次未删除")
    current = prepare(plan["backend"], root, plan["ids"][0], True, plan.get("extraIds") or [])
    if plan["backend"] == "antigravity":
        # 共享摘要索引会被同实例其他活跃 `agy` 进程并发更新；`prepare` 已校验索引格式有效，此处忽略无关会话导致的索引 stamp 漂移。
        require(_agy_plan_without_index_stamps(current) == _agy_plan_without_index_stamps(plan), "删除前会话数据已变化，本次未删除")
    else:
        require(current == plan, "删除前会话数据已变化，本次未删除")
    holders(root, plan, executable)
    with contextlib.ExitStack() as stack:
        # 同一 WSL 原生 presence 锁与数据库写锁覆盖清理窗口；占用或无法核对时不执行。
        conv_dbs = {}
        if plan["backend"] == "antigravity":
            for relative in plan["paths"]:
                if (relative.endswith(".db-wal") or relative.endswith(".db-shm")) and relative not in plan["files"]:
                    require(not safe(root, relative).exists(), "会话文件已变化，未删除")
            for relative in plan["files"]:
                if "/conversations/" in relative and relative.endswith(".db"):
                    path = safe(root, relative)
                    require(stamp(path) == plan["files"][relative], "会话文件已变化，未删除")
                    # 在 SQLite `BEGIN EXCLUSIVE` 重建已存在 WAL `-shm` 索引页之前，先校验伴随 `-wal`/`-shm` 的完整快照。
                    for suffix in ("-wal", "-shm"):
                        side_rel = relative + suffix
                        if side_rel in plan["files"]:
                            side_path = safe(root, side_rel)
                            require(
                                side_path.exists() and stamp(side_path) == plan["files"][side_rel],
                                "会话文件已变化，未删除",
                            )
                    db = stack.enter_context(contextlib.closing(sqlite3.connect(path, timeout=0)))
                    db.execute("BEGIN EXCLUSIVE")
                    conv_dbs[relative] = db
        databases = []
        db_timeout = 1.5 if plan["backend"] == "antigravity" else 0
        for relative in plan["databases"]:
            db = stack.enter_context(contextlib.closing(sqlite3.connect(safe(root, relative), timeout=db_timeout)))
            db.execute("BEGIN IMMEDIATE")
            databases.append(db)
        for product in PRODUCTS if plan["backend"] == "antigravity" else ():
            for sid in plan["ids"]:
                path = safe(root, product + "/presence/" + sid + ".lock")
                if path.exists():
                    lock = stack.enter_context(path.open("rb"))
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if plan["backend"] == "antigravity":
            for db in databases:
                for sid in plan["ids"]:
                    srow = db.execute(
                        "SELECT not_fully_idle,status FROM conversation_summaries WHERE conversation_id=?",
                        (sid,),
                    ).fetchone()
                    if srow is not None:
                        require(
                            srow[0] == 0 and srow[1] in ("", "CASCADE_RUN_STATUS_IDLE"),
                            "会话或关联子会话仍在执行或状态未知",
                        )
            for relative, conv_db in conv_dbs.items():
                product, _, tail = relative.partition("/conversations/")
                sid = tail[:-3]
                summary_rel = product + "/conversation_summaries.db"
                if summary_rel in plan["databases"]:
                    summary_db = databases[plan["databases"].index(summary_rel)]
                    srow = summary_db.execute(
                        "SELECT not_fully_idle,status,step_count FROM conversation_summaries WHERE conversation_id=?",
                        (sid,),
                    ).fetchone()
                    require(
                        srow is not None and srow[0] == 0 and srow[1] in ("", "CASCADE_RUN_STATUS_IDLE"),
                        "会话或关联子会话仍在执行或状态未知",
                    )
                    if srow[1] == "" and srow[2] > 0:
                        require(agy_steps_all_terminal(conv_db), "会话或关联子会话仍在执行或状态未知")
        replacements = []
        if plan["backend"] != "antigravity":
            for index in plan["indexes"]:
                path = safe(root, index["path"])
                require(stamp(path) == index["stamp"], "会话索引已变化，本次未删除")
                replacements.append((path, filter_index(index["kind"], read(path), plan["ids"]), index["stamp"]))
        holders(root, plan, executable)
        progress["changed"] = True
        for path, content, expected in replacements:
            atomic(path, content, expected)
        for db in databases:
            db.executemany("DELETE FROM conversation_summaries WHERE conversation_id=?", [(sid,) for sid in plan["ids"]])
            db.commit()
        for relative, expected in plan["files"].items():
            path = safe(root, relative)
            # 对本进程已持有 `BEGIN EXCLUSIVE` 的会话 `.db`，SQLite `unixShmMap` 会原地重写已存在的 `-shm`
            # 导致其 size/mtime_ns 变化；此前已先核验完整 stamp，此处校验同一 `(st_dev, st_ino)` 身份即可，其余文件校验完整 stamp。
            if relative.endswith(".db-shm") and relative[:-4] in conv_dbs:
                require(path.exists() and stamp(path)[:2] == expected[:2], "会话文件在清理时发生变化")
            else:
                require(path.exists() and stamp(path) == expected, "会话文件在清理时发生变化")
            path.unlink()
        if plan["backend"] == "antigravity":
            # 清理本进程 BEGIN EXCLUSIVE 在 WAL 模式下新建立的伴随 -wal/-shm，避免主 .db 删除后残留导致 verify 失败。
            for relative in plan["paths"]:
                if "/conversations/" in relative and (relative.endswith(".db-wal") or relative.endswith(".db-shm")) and relative not in plan["files"]:
                    side = safe(root, relative)
                    if side.exists():
                        side.unlink()
        for relative in plan.get("brainTrees", {}):
            remove_tree_no_follow(safe(root, relative))
        for relative in sorted(plan["directories"], key=lambda p: len(Path(p).parts), reverse=True):
            safe(root, relative).rmdir()
    if plan["backend"] == "antigravity":
        for index in plan["indexes"]:
            clean_agy_index_best_effort(root, index, plan["ids"])
    remaining = verify_remaining(root, plan)
    require(remaining is None, f"删除后的原生会话数据核对未通过（残留：{remaining}）")


def main():
    progress = {"changed": False}
    try:
        request = json.load(sys.stdin)
        backend = request["backend"]
        require(backend in ("claude", "antigravity"), '原生会话清理条件未满足')
        root = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))
                    if backend == "claude" else Path.home() / ".gemini").resolve()
        require(root.is_dir(), "原生会话目录不存在，未删除")
        if request["action"] in ("prepare", "discover"):
            plan = prepare(
                backend,
                root,
                request["nativeId"],
                request["action"] == "prepare",
                request.get("extraNativeIds") or [],
            )
            print(json.dumps({"ok": True, "plan": plan}))
            return
        if request["action"] == "check_blank_terminal" and backend == "antigravity":
            native_ids = request.get("nativeIds") or []
            require(
                isinstance(native_ids, list)
                and 0 < len(native_ids) <= LIMIT
                and all(identity(sid) for sid in native_ids),
                "原生会话标识无效",
            )
            rows, _ = agy_rows(root)
            all_ok = all(agy_blank_status_steps_terminal(root, sid, rows) for sid in native_ids)
            print(json.dumps({"ok": True, "allTerminal": all_ok}))
            return
        plan = request["plan"]
        require(plan["backend"] == backend and Path(plan["root"]) == root, "原生会话所属环境已变化")
        extra_ids = plan.get("extraIds") or []
        require(isinstance(extra_ids, list) and len(extra_ids) <= LIMIT, "删除目标数量无效")
        require(
            0 < len(plan["ids"]) <= LIMIT
            and all(identity(sid) for sid in plan["ids"])
            and all(identity(sid) for sid in extra_ids),
            '原生会话清理条件未满足',
        )
        if request["action"] == "verify":
            remaining = verify_remaining(root, plan)
            reply = {"ok": True, "deleted": remaining is None}
            if remaining is not None:
                reply["remainingPath"] = remaining
            print(json.dumps(reply, ensure_ascii=False))
            return
        require(request["action"] == "delete", '原生会话清理条件未满足')
        execute(root, plan, progress, request.get("executable"))
        print(json.dumps({"ok": True, "deleted": True}))
    except Exception as error:
        print(json.dumps({"ok": False, "changed": progress["changed"], "message": str(error)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
