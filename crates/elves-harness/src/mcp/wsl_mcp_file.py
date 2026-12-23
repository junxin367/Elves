"""在所选 WSL 用户内安全读写 Claude (.claude.json) 与 Antigravity (mcp_config.json) 用户级 MCP 配置。

安全与原子性边界：
- 严格白名单目标路径，拒绝符号链接、非普通文件及非当前 WSL 用户拥有的文件；
- 读取仅返回 `mcpServers` 子对象与文件 SHA-256 修订号，绝不透传 `.claude.json` 的账号/项目/凭据等其他键；
- 写入 Claude 时复用原生 `.claude.json.lock` 目录锁（5s 超时，不强删他人持有的锁）；
- 写入前复核 `expectedRevision` 并在替换前核对 `(st_ino, st_mtime_ns, st_size)`，保留 Linux 文件权限（默认 0600）。
"""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time

MAX_REQUEST_BYTES = 1024 * 1024
MAX_CLAUDE_BYTES = 16 * 1024 * 1024
MAX_ANTIGRAVITY_BYTES = 2 * 1024 * 1024
LOCK_WAIT_SECONDS = 5.0


class McpFileError(Exception):
    def __init__(self, code, message, error_code=None):
        self.code = code
        self.message = message
        self.error_code = error_code


def resolve_target(target, claude_config_dir):
    if target == "claude":
        # 若调用方显式传入了 claudeConfigDir（含空字符串表示默认 $HOME/.claude.json），严格按入参解析；
        # 仅当调用方省略该字段（None）时才回退环境变量，保证与 Rust 侧显示路径完全一致。
        if claude_config_dir is None:
            override = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
        else:
            override = str(claude_config_dir).strip()
        if override:
            root = Path(override).expanduser()
            if not root.is_absolute() or ".." in root.parts:
                raise McpFileError(400, "Claude 配置目录必须为不含相对跳转的绝对路径")
            return root / ".claude.json", MAX_CLAUDE_BYTES, True, "Claude .claude.json"
        return Path.home() / ".claude.json", MAX_CLAUDE_BYTES, True, "Claude .claude.json"
    if target == "antigravity":
        return (
            Path.home() / ".gemini" / "config" / "mcp_config.json",
            MAX_ANTIGRAVITY_BYTES,
            False,
            "Antigravity mcp_config.json",
        )
    raise McpFileError(400, "不支持的 WSL MCP 目标类型")


def compute_revision(exists, raw_bytes):
    inner = hashlib.sha256(raw_bytes).hexdigest()
    return hashlib.sha256(f"{str(exists).lower()}:{inner}".encode("utf-8")).hexdigest()


def read_raw(path, max_bytes, label, check_owner):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return b"", "", None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise McpFileError(403, f"{label} 必须为普通文件，未读取或修改符号链接")
    if check_owner and info.st_uid != os.getuid():
        raise McpFileError(403, f"{label} 必须归属当前 WSL 用户")
    if info.st_size > max_bytes:
        raise McpFileError(413, f"{label} 超出大小上限")
    raw = path.read_bytes()
    if len(raw) > max_bytes:
        raise McpFileError(413, f"{label} 超出大小上限")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise McpFileError(422, f"{label} 需要使用 UTF-8 编码") from None
    return raw, text, info


def strip_jsonc(raw):
    no_comments = []
    i = 0
    n = len(raw)
    in_str = False
    while i < n:
        ch = raw[i]
        if in_str:
            no_comments.append(ch)
            if ch == "\\":
                i += 1
                if i < n:
                    no_comments.append(raw[i])
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            no_comments.append(ch)
            i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "/":
            i += 2
            while i < n and raw[i] not in ("\n", "\r"):
                i += 1
        elif ch == "/" and i + 1 < n and raw[i + 1] == "*":
            end_idx = raw.find("*/", i + 2)
            if end_idx != -1:
                no_comments.append(" ")
                i = end_idx + 2
            else:
                no_comments.append(raw[i:])
                break
        else:
            no_comments.append(ch)
            i += 1
    stage1 = "".join(no_comments)
    out = []
    k = 0
    m = len(stage1)
    in_str = False
    prev_non_ws = ""
    while k < m:
        ch = stage1[k]
        if in_str:
            out.append(ch)
            if ch == "\\":
                k += 1
                if k < m:
                    out.append(stage1[k])
            elif ch == '"':
                in_str = False
                prev_non_ws = '"'
            k += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            prev_non_ws = '"'
            k += 1
        elif ch == ",":
            can_trail = prev_non_ws not in ("", "{", "[", ",", ":")
            p = k + 1
            while p < m and stage1[p] in (" ", "\t", "\r", "\n"):
                p += 1
            next_non_ws = stage1[p] if p < m else ""
            if can_trail and next_non_ws in ("}", "]"):
                prev_non_ws = ","
            else:
                out.append(",")
                prev_non_ws = ","
            k += 1
        else:
            out.append(ch)
            if ch not in (" ", "\t", "\r", "\n"):
                prev_non_ws = ch
            k += 1
    return "".join(out)


def parse_document(text, label, allow_jsonc=False):
    clean = text.lstrip("\ufeff")
    if not clean.strip():
        return {}
    try:
        doc = json.loads(clean)
    except ValueError:
        if not allow_jsonc:
            raise McpFileError(422, f"{label} 格式无效，未覆盖原文件") from None
        try:
            doc = json.loads(strip_jsonc(clean))
        except ValueError:
            raise McpFileError(422, f"{label} 格式无效，未覆盖原文件") from None
    if not isinstance(doc, dict):
        raise McpFileError(422, f"{label} 必须为 JSON 对象")
    servers = doc.get("mcpServers")
    if servers is not None and not isinstance(servers, dict):
        raise McpFileError(422, f"{label} 中的 mcpServers 必须为对象")
    return doc


def preserve_style(original, rendered):
    out = rendered
    if "\r\n" in original:
        out = out.replace("\r\n", "\n").replace("\n", "\r\n")
    if original.startswith("\ufeff") and not out.startswith("\ufeff"):
        out = "\ufeff" + out
    return out


def handle_read(target, claude_config_dir):
    path, max_bytes, _, label = resolve_target(target, claude_config_dir)
    raw, text, info = read_raw(path, max_bytes, label, check_owner=False)
    doc = parse_document(text, label, allow_jsonc=(target == "antigravity"))
    servers = doc.get("mcpServers")
    if servers is None:
        servers = {}
    return {
        "ok": True,
        "exists": info is not None,
        "revision": compute_revision(info is not None, raw),
        "mcpServers": servers,
    }


def handle_read_batch(targets):
    if not isinstance(targets, list):
        raise McpFileError(400, "批量读取目标列表无效")
    results = {}
    for item in targets:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        if not key:
            continue
        try:
            results[key] = handle_read(item.get("target"), item.get("claudeConfigDir"))
        except McpFileError as err:
            results[key] = {"ok": False, "code": err.code, "message": err.message}
        except (OSError, ValueError):
            results[key] = {"ok": False, "code": 503, "message": "无法安全读取 WSL MCP 配置文件"}
    return {"ok": True, "results": results}


def acquire_lock_dir(path, label):
    lock_dir = Path(f"{path}.lock")
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        try:
            lock_dir.mkdir(mode=0o700)
            return lock_dir
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise McpFileError(409, f"{label} 正在被其他进程更新，请稍后重试", "revisionConflict")
            time.sleep(0.05)


def handle_write(target, claude_config_dir, expected_revision, server_id, entry):
    if not isinstance(server_id, str) or not server_id or len(server_id) > 128:
        raise McpFileError(400, "MCP 服务名称无效")
    if entry is not None and not isinstance(entry, dict):
        raise McpFileError(400, "MCP 配置条目必须为 JSON 对象或 null")
    path, max_bytes, use_lock, label = resolve_target(target, claude_config_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_dir = acquire_lock_dir(path, label) if use_lock else None
    temporary = None
    try:
        raw, text, info = read_raw(path, max_bytes, label, check_owner=True)
        current_rev = compute_revision(info is not None, raw)
        if current_rev != expected_revision:
            raise McpFileError(
                409,
                f"{label} 已在外部变化，请重新读取核对后再修改",
                "revisionConflict",
            )
        if info is not None and not (stat.S_IMODE(info.st_mode) & 0o222):
            raise McpFileError(403, f"{label} 为只读文件，未修改原文件")
        doc = parse_document(text, label, allow_jsonc=(target == "antigravity"))
        if entry is None:
            servers = doc.get("mcpServers")
            if isinstance(servers, dict):
                servers.pop(server_id, None)
        else:
            servers = doc.get("mcpServers")
            if servers is None:
                servers = {}
                doc["mcpServers"] = servers
            servers[server_id] = entry
        rendered = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
        output = preserve_style(text, rendered)
        out_bytes = output.encode("utf-8")
        if len(out_bytes) > max_bytes:
            raise McpFileError(413, f"{label} 超出大小上限")
        fd, temporary = tempfile.mkstemp(prefix=".elves-mcp-", dir=path.parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode) if info is not None else 0o600)
                stream.write(out_bytes)
                stream.flush()
                os.fsync(stream.fileno())
        except Exception:
            if temporary:
                Path(temporary).unlink(missing_ok=True)
                temporary = None
            raise
        try:
            current_stat = path.lstat()
        except FileNotFoundError:
            current_stat = None
        if current_stat is not None and (
            stat.S_ISLNK(current_stat.st_mode) or not stat.S_ISREG(current_stat.st_mode)
        ):
            raise McpFileError(403, f"{label} 必须为普通文件，未读取或修改符号链接")
        if (info is None) != (current_stat is None) or (
            info is not None
            and current_stat is not None
            and (info.st_ino, info.st_mtime_ns, info.st_size)
            != (current_stat.st_ino, current_stat.st_mtime_ns, current_stat.st_size)
        ):
            raise McpFileError(
                409,
                f"{label} 在保存期间被其他进程修改，请重新读取核对",
                "revisionConflict",
            )
        os.replace(temporary, path)
        temporary = None
        servers_after = doc.get("mcpServers")
        return {
            "ok": True,
            "revision": compute_revision(True, out_bytes),
            "mcpServers": servers_after if isinstance(servers_after, dict) else {},
        }
    finally:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)
        if lock_dir is not None:
            try:
                lock_dir.rmdir()
            except OSError:
                pass


def main():
    try:
        raw_req = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw_req) > MAX_REQUEST_BYTES:
            raise McpFileError(413, "请求体超过上限")
        req = json.loads(raw_req.decode("utf-8"))
        if not isinstance(req, dict):
            raise McpFileError(400, "请求体必须为 JSON 对象")
        op = req.get("op")
        target = req.get("target")
        claude_dir = req.get("claudeConfigDir")
        if op == "read":
            result = handle_read(target, claude_dir)
        elif op == "readBatch":
            result = handle_read_batch(req.get("targets"))
        elif op == "write":
            result = handle_write(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("serverId"),
                req.get("entry"),
            )
        else:
            raise McpFileError(400, "不支持的操作类型")
    except McpFileError as err:
        result = {"ok": False, "code": err.code, "message": err.message}
        if err.error_code:
            result["errorCode"] = err.error_code
    except (OSError, ValueError):
        result = {"ok": False, "code": 503, "message": "无法安全读写 WSL MCP 配置文件，请核对后重试"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
