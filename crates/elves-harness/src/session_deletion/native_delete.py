"""所属 WSL 用户的原生会话删除器。只处理明确 UUID 及原生关联记录，不删除工作区。"""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import uuid

PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
LIMIT = 4096
MAX_INDEX = 64 * 1024 * 1024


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


def prepare(backend, root, sid, check_idle=True):
    identity(sid)
    paths, indexes, ids, busy_ids = [], [], [sid], []
    if backend == "claude":
        projects = safe(root, "projects")
        logs = list(projects.glob("*/" + sid + ".jsonl"))
        require(len(logs) == 1, "无法唯一定位 Claude 原生会话，未删除")
        parent = logs[0].parent
        paths += [str(logs[0].relative_to(root)), str((parent / sid).relative_to(root))]
        paths += [str((root / name / sid).relative_to(root)) for name in ("tasks", "file-history", "session-env")]
        paths += ["debug/" + sid + ".txt"]
        paths += [str(p.relative_to(root)) for p in safe(root, "todos").glob(sid + "-*.json")]
        for path, kind in [(parent / "sessions-index.json", "claude-index"), (root / "history.jsonl", "jsonl")]:
            if path.exists():
                indexes.append({"path": str(path.relative_to(root)), "kind": kind})
        databases = []
    else:
        rows, databases = agy_rows(root)
        require(sid in rows, "缺少原生会话索引，无法核对关联子会话")
        for current in ids:
            for child, copies in sorted(rows.items()):
                if any(row["parent"] == current for row in copies):
                    require(child not in ids and len(ids) < LIMIT, "原生子会话关联重复、循环或过多")
                    ids.append(child)
        for current in ids:
            owners = []
            for product in PRODUCTS:
                if any(safe(root, product + "/conversations/" + current + ext).exists() for ext in (".db", ".pb")):
                    owners.append(product)
            require(len(owners) == 1, "无法唯一定位原生会话数据目录")
            product = owners[0]
            copies = rows[current]
            row = next((copy for copy in copies if copy["product"] == product), None)
            require(row is not None, "原生会话所属目录缺少索引，无法确认状态，本次未删除")
            require(row["source"] in ("", product), "原生会话所属目录与索引归属不符，本次未删除")
            require(all(copy["parent"] == row["parent"] for copy in copies),
                    "目标或关联子会话的父子关联索引互相冲突，本次未删除")
            # 与 Windows 实现一致：所属目录须有空闲证据，任一副本明确忙碌或状态未知仍拒绝；
            # 非所属目录的空状态与步数差异不能独立决定删除，也不能掩盖真实活动。
            idle = (not row["busy"]
                    and (row["status"] == "CASCADE_RUN_STATUS_IDLE" or not row["status"] and row["steps"] == 0)
                    and all(not copy["busy"] and copy["status"] in ("", "CASCADE_RUN_STATUS_IDLE") for copy in copies))
            if not idle:
                busy_ids.append(current)
            require(not check_idle or idle, "会话或关联子会话仍在执行或状态未知")
            paths += [product + "/conversations/" + current + ext for ext in (".db", ".db-wal", ".db-shm", ".pb")]
            paths += [product + "/brain/" + current, product + "/annotations/" + current + ".pbtxt"]
        for product in PRODUCTS:
            for tail, kind in [("jetbox_summaries_proto.pb", "proto"), ("cache/conversation_metadata.json", "json")]:
                path = safe(root, product + "/" + tail)
                if path.exists():
                    indexes.append({"path": str(path.relative_to(root)), "kind": kind})
    plan = {"backend": backend, "root": str(root), "ids": ids, "paths": paths,
            "indexes": indexes, "databases": databases, "files": {}, "directories": [], "busyIds": busy_ids}
    for relative in paths:
        path = safe(root, relative)
        if not path.exists():
            continue
        if path.is_dir():
            plan["directories"].append(relative)
            for child in path.rglob("*"):
                child = safe(root, str(child.relative_to(root)))
                if child.is_dir():
                    plan["directories"].append(str(child.relative_to(root)))
                else:
                    require(child.is_file(), "会话目录包含特殊文件")
                    plan["files"][str(child.relative_to(root))] = stamp(child)
        else:
            require(path.is_file(), "会话记录不是普通文件")
            plan["files"][relative] = stamp(path)
    require(len(plan["files"]) <= 100000, "会话文件数量过多")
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
                    if os.readlink(fd) in targets:
                        raise RuntimeError("会话文件仍被其他进程持有，未删除")
                except FileNotFoundError:
                    pass
        except (FileNotFoundError, ProcessLookupError):
            pass


def verify(root, plan):
    if any(safe(root, path).exists() for path in plan["paths"]):
        return False
    for relative in plan["databases"]:
        path = safe(root, relative)
        if path.exists():
            with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                if any(db.execute("SELECT 1 FROM conversation_summaries WHERE conversation_id=?", (sid,)).fetchone()
                       for sid in plan["ids"]):
                    return False
    for index in plan["indexes"]:
        path = safe(root, index["path"])
        if not path.exists():
            continue
        content = read(path)
        filtered = filter_index(index["kind"], content, plan["ids"])
        if index["kind"] in ("proto", "jsonl"):
            if filtered != content:
                return False
        elif json.loads(filtered) != json.loads(content):
            return False
    return True


def execute(root, plan, progress, executable=None):
    current = prepare(plan["backend"], root, plan["ids"][0])
    require(current == plan, "删除前会话数据已变化，本次未删除")
    holders(root, plan, executable)
    with contextlib.ExitStack() as stack:
        # 同一 WSL 原生 presence 锁与数据库写锁覆盖清理窗口；占用或无法核对时不执行。
        if plan["backend"] == "antigravity":
            for relative in plan["files"]:
                if "/conversations/" in relative and relative.endswith(".db"):
                    db = stack.enter_context(contextlib.closing(sqlite3.connect(safe(root, relative), timeout=0)))
                    db.execute("BEGIN EXCLUSIVE")
        databases = []
        for relative in plan["databases"]:
            db = stack.enter_context(contextlib.closing(sqlite3.connect(safe(root, relative), timeout=0)))
            db.execute("BEGIN IMMEDIATE")
            databases.append(db)
        for product in PRODUCTS if plan["backend"] == "antigravity" else ():
            for sid in plan["ids"]:
                path = safe(root, product + "/presence/" + sid + ".lock")
                if path.exists():
                    lock = stack.enter_context(path.open("rb"))
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        replacements = []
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
            # SQLite 写锁可能建立 WAL/SHM；主记录的身份仍必须与原计划相同。
            require(path.exists() and stamp(path) == expected, "会话文件在清理时发生变化")
            path.unlink()
        for relative in sorted(plan["directories"], key=lambda p: len(Path(p).parts), reverse=True):
            safe(root, relative).rmdir()
    require(verify(root, plan), "删除后的原生会话数据核对未通过")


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
            plan = prepare(backend, root, request["nativeId"], request["action"] == "prepare")
            print(json.dumps({"ok": True, "plan": plan}))
            return
        plan = request["plan"]
        require(plan["backend"] == backend and Path(plan["root"]) == root, "原生会话所属环境已变化")
        require(0 < len(plan["ids"]) <= LIMIT and all(identity(sid) for sid in plan["ids"]), '原生会话清理条件未满足')
        if request["action"] == "verify":
            print(json.dumps({"ok": True, "deleted": verify(root, plan)}))
            return
        require(request["action"] == "delete", '原生会话清理条件未满足')
        execute(root, plan, progress, request.get("executable"))
        print(json.dumps({"ok": True, "deleted": True}))
    except Exception as error:
        print(json.dumps({"ok": False, "changed": progress["changed"], "message": str(error)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
