"""在所选 WSL 用户内安全扫描、导出与原子同步用户级 Skills 目录（Claude 与 Antigravity）。

安全与一致性边界：
- 严格白名单目标根目录（Claude: `<claude_home>/skills` + `<claude_home>/settings.json`；
  Antigravity: `~/.gemini/config/skills`），拒绝 `..` 跳转、符号链接与非当前 WSL 用户拥有的目录；
- 目录哈希 `compute_bundle_hash` 与修订号 `compute_dir_revision` 与 Rust 侧逐字节一致；
- 所有输出经 `sys.stdout.buffer` 直接写 UTF-8 字节，兼容 `LC_ALL=C` 等极简 WSL locale；
- 写入前校验 `expectedRevision`（冲突返回 409 `revisionConflict`），先写同级暂存目录再原子替换。
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import uuid

MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_SKILL_MD_BYTES = 64 * 1024
MAX_BUNDLE_FILES = 128
MAX_BUNDLE_BYTES = 10 * 1024 * 1024
MAX_SETTINGS_BYTES = 2 * 1024 * 1024
IGNORED_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
WINDOWS_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


class SkillFileError(Exception):
    def __init__(self, code, message, error_code=None):
        self.code = code
        self.message = message
        self.error_code = error_code


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def validate_skill_id(skill_id):
    if not isinstance(skill_id, str) or not (1 <= len(skill_id) <= 128):
        raise SkillFileError(400, "Skill 目录标识无效")
    if skill_id in (".", "..") or skill_id.startswith("."):
        raise SkillFileError(400, "Skill 目录标识不能以点号开头或为保留路径")
    for ch in skill_id:
        if not (ch.isascii() and (ch.isalnum() or ch in "-_.")):
            raise SkillFileError(400, "Skill 目录标识仅允许字母、数字及 - _ . 字符")
    if skill_id.split(".", 1)[0].upper() in WINDOWS_RESERVED:
        raise SkillFileError(400, "Skill 目录标识不能使用系统保留名称")


def validate_rel_path(rel):
    if not isinstance(rel, str) or not (1 <= len(rel) <= 240):
        raise SkillFileError(400, "Skill 内部文件路径无效")
    if rel.startswith("/") or rel.endswith("/") or "\\" in rel or ":" in rel:
        raise SkillFileError(400, "Skill 内部文件路径包含非法字符")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in rel):
        raise SkillFileError(400, "Skill 内部文件路径包含控制字符")
    try:
        rel.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise SkillFileError(400, "Skill 内部文件路径包含无效 UTF-8 字符") from exc
    for seg in rel.split("/"):
        if not seg or seg in (".", "..", ".git"):
            raise SkillFileError(400, "Skill 内部文件路径包含越界或非法目录段")
        if seg.split(".", 1)[0].upper() in WINDOWS_RESERVED:
            raise SkillFileError(400, "Skill 内部文件名不能使用系统保留名称")


def resolve_target(target, claude_config_dir):
    if target == "claude":
        if claude_config_dir is None:
            override = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
        else:
            override = str(claude_config_dir).strip()
        if override:
            root = Path(override).expanduser()
            if not root.is_absolute() or ".." in root.parts:
                raise SkillFileError(400, "Claude 配置目录必须为不含相对跳转的绝对路径")
        else:
            root = Path.home() / ".claude"
        return root / "skills", root / "settings.json", "Claude skills"
    if target == "antigravity":
        root = Path.home() / ".gemini" / "config"
        return root / "skills", None, "Antigravity skills"
    raise SkillFileError(400, "不支持的 WSL Skills 目标类型")


def unquote_double_yaml(inner: str) -> str:
    out = []
    idx = 0
    n = len(inner)
    while idx < n:
        ch = inner[idx]
        if ch == "\\" and idx + 1 < n:
            nxt = inner[idx + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == "t":
                out.append("\t")
            elif nxt == '"':
                out.append('"')
            elif nxt == "\\":
                out.append("\\")
            else:
                out.append("\\" + nxt)
            idx += 2
        else:
            out.append(ch)
            idx += 1
    return "".join(out)


def parse_frontmatter(text: str):
    clean = text.lstrip("\ufeff").replace("\r\n", "\n")
    name = ""
    description = ""
    body = clean
    if clean.startswith("---\n") or clean.startswith("--- \n"):
        after = clean.split("\n", 1)[1]
        lines = after.splitlines()
        end_idx = None
        for i, line in enumerate(lines):
            if line.strip() == "---":
                end_idx = i
                break
        if end_idx is not None:
            fm = lines[:end_idx]
            body = "\n".join(lines[end_idx + 1:])
            i = 0
            while i < len(fm):
                line = fm[i]
                if not line or line[0] in (" ", "\t") or ":" not in line:
                    i += 1
                    continue
                k, raw_v = line.split(":", 1)
                key = k.strip()
                vt = raw_v.strip()
                if vt in ("|", ">", "|-", ">-", "|+", ">+"):
                    fold = vt.startswith(">")
                    col = []
                    j = i + 1
                    while j < len(fm) and (fm[j].startswith((" ", "\t")) or not fm[j].strip()):
                        col.append(fm[j].strip())
                        j += 1
                    val = " ".join(s for s in col if s) if fold else "\n".join(col).strip()
                    i = j
                else:
                    if len(vt) >= 2 and vt[0] == '"' and vt[-1] == '"':
                        val = unquote_double_yaml(vt[1:-1])
                    elif len(vt) >= 2 and vt[0] == "'" and vt[-1] == "'":
                        val = vt[1:-1].replace("''", "'")
                    else:
                        val = vt
                    i += 1
                if key == "name":
                    name = val.strip()
                elif key == "description":
                    description = val.strip()
    if not description:
        for line in body.splitlines():
            t = line.strip()
            if not t or t.startswith("#") or t.startswith("```"):
                continue
            cleaned = t.lstrip("-*>").strip()
            if cleaned:
                description = cleaned[:160]
                break
    return name, description


def read_claude_skill_overrides(settings_path):
    if settings_path is None:
        return {}, ""
    try:
        st = settings_path.lstat()
    except FileNotFoundError:
        return {}, ""
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > MAX_SETTINGS_BYTES:
        return {}, ""
    try:
        raw = settings_path.read_bytes()
        doc = json.loads(raw.decode("utf-8").lstrip("\ufeff") or "{}")
    except (OSError, ValueError):
        return {}, ""
    overrides = doc.get("skillOverrides") if isinstance(doc, dict) else None
    if not isinstance(overrides, dict):
        return {}, ""
    cleaned = {str(k): str(v) for k, v in overrides.items() if isinstance(k, str) and isinstance(v, str)}
    tag = sha256_hex(json.dumps(cleaned, sort_keys=True, separators=(",", ":")).encode("utf-8"))
    return cleaned, tag


def clear_claude_skill_override(settings_path, keys_to_clear):
    if settings_path is None or not keys_to_clear:
        return
    try:
        st = settings_path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return
    if st.st_uid != os.getuid() or st.st_size > MAX_SETTINGS_BYTES:
        return
    try:
        raw = settings_path.read_bytes()
        text = raw.decode("utf-8")
        clean = text.lstrip("\ufeff")
        if not clean.strip():
            return
        doc = json.loads(clean)
    except (OSError, UnicodeDecodeError, ValueError):
        return
    if not isinstance(doc, dict):
        return
    overrides = doc.get("skillOverrides")
    if not isinstance(overrides, dict):
        return
    changed = False
    for key in keys_to_clear:
        if overrides.get(key) == "off":
            del overrides[key]
            changed = True
    if not changed:
        return
    if not overrides:
        doc.pop("skillOverrides", None)
    rendered = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    if "\r\n" in text:
        rendered = rendered.replace("\r\n", "\n").replace("\n", "\r\n")
    if text.startswith("\ufeff"):
        rendered = "\ufeff" + rendered
    out_bytes = rendered.encode("utf-8")
    tmp = settings_path.parent / f".elves-settings-{uuid.uuid4().hex}.tmp"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IMODE(st.st_mode) or 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(out_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, settings_path)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)


def compute_bundle_hash(files_map):
    h = hashlib.sha256()
    for rel in sorted(files_map.keys()):
        base = rel.rsplit("/", 1)[-1]
        if base in IGNORED_FILES:
            continue
        data = files_map[rel]
        h.update(rel.encode("utf-8"))
        h.update(b"\0")
        h.update(str(len(data)).encode("ascii"))
        h.update(b"\0")
        h.update(sha256_hex(data).encode("ascii"))
        h.update(b"\n")
    return h.hexdigest()


def compute_dir_revision(entries, cfg_tag):
    h = hashlib.sha256()
    for sid in sorted(entries.keys()):
        item = entries[sid]
        h.update(sid.encode("utf-8"))
        h.update(b"\0")
        h.update(b"1" if item["enabled"] else b"0")
        h.update(b"\0")
        h.update(item["contentHash"].encode("ascii"))
        h.update(b"\n")
    h.update(b"\0cfg:")
    h.update(cfg_tag.encode("utf-8"))
    return h.hexdigest()


def read_skill_dir_files(skill_path: Path):
    st = skill_path.lstat()
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise SkillFileError(403, "Skill 必须为普通目录，拒绝读取符号链接")
    files = {}
    total = 0

    def walk(cur: Path, prefix: str):
        nonlocal total
        for entry in sorted(cur.iterdir(), key=lambda p: p.name):
            name = entry.name
            if name in IGNORED_FILES or name == ".git":
                continue
            est = entry.lstat()
            if stat.S_ISLNK(est.st_mode):
                raise SkillFileError(403, f"Skill 内包含符号链接（{name}），已拒绝读取")
            rel = f"{prefix}/{name}" if prefix else name
            if stat.S_ISDIR(est.st_mode):
                walk(entry, rel)
            elif stat.S_ISREG(est.st_mode):
                validate_rel_path(rel)
                if len(files) >= MAX_BUNDLE_FILES:
                    raise SkillFileError(413, f"单个 Skill 文件数超过 {MAX_BUNDLE_FILES} 个上限")
                if est.st_size > MAX_BUNDLE_BYTES:
                    raise SkillFileError(413, "单个 Skill 文件超出大小上限")
                data = entry.read_bytes()
                total += len(data)
                if total > MAX_BUNDLE_BYTES:
                    raise SkillFileError(413, "单个 Skill 总大小超过 10 MiB 上限")
                files[rel] = data

    walk(skill_path, "")
    if "SKILL.md" not in files:
        raise SkillFileError(422, "Skill 目录缺少 SKILL.md")
    if len(files["SKILL.md"]) > MAX_SKILL_MD_BYTES:
        raise SkillFileError(413, "SKILL.md 超过 64 KiB 上限")
    skill_md_text = files["SKILL.md"].decode("utf-8")
    return files, skill_md_text, total


def scan_dir(skills_dir: Path, settings_path, label: str):
    overrides, cfg_tag = read_claude_skill_overrides(settings_path)
    entries = {}
    try:
        root_st = skills_dir.lstat()
    except FileNotFoundError:
        return entries, compute_dir_revision(entries, cfg_tag)
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SkillFileError(403, f"{label} 根目录必须为普通目录，拒绝读取符号链接")

    for child in sorted(skills_dir.iterdir(), key=lambda p: p.name):
        sid = child.name
        if sid.startswith("."):
            continue
        try:
            validate_skill_id(sid)
            files, md_text, total = read_skill_dir_files(child)
        except (SkillFileError, UnicodeError, OSError):
            continue
        parsed_name, desc = parse_frontmatter(md_text)
        display_name = parsed_name or sid
        override_disabled = (
            overrides.get(display_name) == "off"
            or overrides.get(sid) == "off"
        )
        entries[sid] = {
            "enabled": not override_disabled,
            "name": display_name,
            "description": desc,
            "contentHash": compute_bundle_hash(files),
            "fileCount": len(files),
            "totalBytes": total,
            "overrideDisabled": override_disabled,
        }
    return entries, compute_dir_revision(entries, cfg_tag)


def handle_scan(target, claude_dir):
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    entries, rev = scan_dir(skills_dir, settings_path, label)
    return {"ok": True, "revision": rev, "skills": entries}


def handle_export(target, claude_dir, skill_id):
    validate_skill_id(skill_id)
    skills_dir, _, label = resolve_target(target, claude_dir)
    try:
        root_st = skills_dir.lstat()
    except FileNotFoundError:
        raise SkillFileError(404, f"{label} 中未找到「{skill_id}」") from None
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SkillFileError(403, f"{label} 根目录必须为普通目录")
    skill_path = skills_dir / skill_id
    try:
        files, _, _ = read_skill_dir_files(skill_path)
    except FileNotFoundError:
        raise SkillFileError(404, f"{label} 中未找到「{skill_id}」") from None
    encoded = {
        rel: base64.b64encode(data).decode("ascii")
        for rel, data in sorted(files.items())
    }
    return {"ok": True, "id": skill_id, "files": encoded}


def handle_sync(target, claude_dir, expected_rev, skill_id, files_b64):
    validate_skill_id(skill_id)
    if not isinstance(files_b64, dict) or "SKILL.md" not in files_b64:
        raise SkillFileError(400, "Skill 包缺少必需的 SKILL.md 文件")
    if len(files_b64) > MAX_BUNDLE_FILES:
        raise SkillFileError(413, f"单个 Skill 文件数不能超过 {MAX_BUNDLE_FILES} 个")
    decoded = {}
    total = 0
    for rel, b64 in files_b64.items():
        validate_rel_path(rel)
        if not isinstance(b64, str):
            raise SkillFileError(400, "Skill 文件内容格式无效")
        raw = base64.b64decode(b64.encode("ascii"), validate=True)
        total += len(raw)
        if total > MAX_BUNDLE_BYTES:
            raise SkillFileError(413, "单个 Skill 总大小超过 10 MiB 上限")
        decoded[rel] = raw
    if len(decoded["SKILL.md"]) > MAX_SKILL_MD_BYTES:
        raise SkillFileError(413, "SKILL.md 超过 64 KiB 上限")
    md_text = decoded["SKILL.md"].decode("utf-8")
    parsed_name, _ = parse_frontmatter(md_text)

    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    _, current_rev = scan_dir(skills_dir, settings_path, label)
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")

    skills_dir.mkdir(parents=True, exist_ok=True)
    root_st = skills_dir.lstat()
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SkillFileError(403, f"{label} 根目录必须为普通目录")
    if root_st.st_uid != os.getuid():
        raise SkillFileError(403, f"{label} 根目录必须归属当前 WSL 用户")

    target_dir = skills_dir / skill_id
    try:
        cur_st = target_dir.lstat()
    except FileNotFoundError:
        cur_st = None
    if cur_st is not None:
        if stat.S_ISLNK(cur_st.st_mode) or not stat.S_ISDIR(cur_st.st_mode):
            raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 非普通目录或为符号链接，已拒绝覆盖")
        if cur_st.st_uid != os.getuid():
            raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")

    staging = skills_dir / f".elves-skill-stage-{uuid.uuid4().hex}.tmp"
    backup = skills_dir / f".elves-skill-old-{uuid.uuid4().hex}.tmp"
    try:
        staging.mkdir(mode=0o700)
        for rel, raw in decoded.items():
            dest = staging / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(str(dest), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(stream.fileno())
        if cur_st is not None:
            os.rename(target_dir, backup)
        moved = False
        try:
            os.rename(staging, target_dir)
            moved = True
            clear_claude_skill_override(settings_path, {skill_id, parsed_name} - {""})
        except Exception:
            if moved:
                shutil.rmtree(target_dir, ignore_errors=True)
            if cur_st is not None and backup.exists():
                os.rename(backup, target_dir)
            raise
        if cur_st is not None and backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)

    _, new_rev = scan_dir(skills_dir, settings_path, label)
    return {"ok": True, "revision": new_rev}


def handle_remove(target, claude_dir, expected_rev, skill_id):
    validate_skill_id(skill_id)
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    _, current_rev = scan_dir(skills_dir, settings_path, label)
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")
    target_dir = skills_dir / skill_id
    try:
        cur_st = target_dir.lstat()
    except FileNotFoundError:
        return {"ok": True, "revision": current_rev}
    if stat.S_ISLNK(cur_st.st_mode) or not stat.S_ISDIR(cur_st.st_mode):
        raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 为符号链接或非目录，已拒绝删除")
    if cur_st.st_uid != os.getuid():
        raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
    shutil.rmtree(target_dir)
    _, new_rev = scan_dir(skills_dir, settings_path, label)
    return {"ok": True, "revision": new_rev}


def main():
    try:
        raw_req = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw_req) > MAX_REQUEST_BYTES:
            raise SkillFileError(413, "请求体超过上限")
        req = json.loads(raw_req.decode("utf-8"))
        if not isinstance(req, dict):
            raise SkillFileError(400, "请求体必须为 JSON 对象")
        op = req.get("op")
        target = req.get("target")
        claude_dir = req.get("claudeConfigDir")
        if op == "scan":
            result = handle_scan(target, claude_dir)
        elif op == "export":
            result = handle_export(target, claude_dir, req.get("skillId"))
        elif op == "sync":
            result = handle_sync(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("skillId"),
                req.get("files"),
            )
        elif op == "remove":
            result = handle_remove(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("skillId"),
            )
        else:
            raise SkillFileError(400, "不支持的操作类型")
    except SkillFileError as err:
        result = {"ok": False, "code": err.code, "message": err.message}
        if err.error_code:
            result["errorCode"] = err.error_code
    except (OSError, ValueError):
        result = {"ok": False, "code": 503, "message": "无法安全读写 WSL Skills 目录，请核对后重试"}
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
