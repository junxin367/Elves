"""在所选 WSL 用户内安全扫描、导出与同步管理用户级 Skills（Claude 与 Antigravity）。

安全与一致性边界：
- 用户要求唯一实体数据保存在宿主机 `~/.agents/skills/<id>`：
  - WSL Claude 与独立 WSL Antigravity 通过 Linux 软链接指向 `/mnt/<drive>/.../.agents/skills/<id>`；
  - 若 WSL 用户的 `~/.agents/skills` 已直接共享宿主机源目录（如 `~/.agents -> /mnt/c/.../.agents`），
    WSL Antigravity 同步识别并通过 `~/.gemini/config/skills.json` 顶层 `exclude` 独立启停，无损保留 `entries`/`inherits`；
- 严格白名单目标根目录（Claude: `<claude_home>/skills` + `<claude_home>/settings.json`；
  Antigravity: `~/.gemini/config/skills` + `~/.gemini/config/skills.json`），拒绝 `..` 跳转与非当前 WSL 用户拥有的目录；
- `link` 严格校验 `targetPath` 必须位于调用方传入的 `canonicalWslRoot` 下且包含 `SKILL.md`；
- `remove` 对软链接仅执行 `os.unlink`，绝不触碰宿主机源文件；
- 目录哈希 `compute_bundle_hash` 与修订号 `compute_dir_revision` 与 Rust 侧逐字节一致；
- 所有输出经 `sys.stdout.buffer` 直接写 UTF-8 字节，兼容 `LC_ALL=C` 等极简 WSL locale。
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


def normalize_posix_path(raw: str) -> str:
    text = str(raw or "").strip().replace("\\", "/")
    if len(text) > 1:
        text = text.rstrip("/")
    return text


def canonical_lookup_key(raw: str) -> str:
    norm = normalize_posix_path(raw)
    # WSL 挂载的 Windows 盘符路径（/mnt/<drive>/...）大小写不敏感，统一小写便于 O(1) 命中宿主机权威缓存。
    if norm.lower().startswith("/mnt/"):
        return norm.lower()
    return norm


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
        return root / "skills", root / "skills.json", "Antigravity skills"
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
    clean = text.lstrip("\ufeff")
    if clean.startswith("---\r\n"):
        rest = clean[5:]
    elif clean.startswith("---\n"):
        rest = clean[4:]
    else:
        return "", ""
    name = ""
    desc = ""
    summary = ""
    for line in rest.splitlines():
        trimmed = line.strip()
        if trimmed in ("---", "..."):
            break
        if ":" not in trimmed:
            continue
        k, v = trimmed.split(":", 1)
        key = k.strip().lower()
        val = v.strip()
        if len(val) >= 2 and val.startswith('"') and val.endswith('"'):
            val = unquote_double_yaml(val[1:-1])
        elif len(val) >= 2 and val.startswith("'") and val.endswith("'"):
            val = val[1:-1].replace("''", "'")
        if key == "name" and not name:
            name = val
        elif key == "description" and not desc:
            desc = val
        elif key == "summary" and not summary:
            summary = val
    return name, (desc or summary)


def compute_bundle_hash(files: dict) -> str:
    h = hashlib.sha256()
    for rel in sorted(files.keys()):
        base = rel.rsplit("/", 1)[-1]
        if base in IGNORED_FILES:
            continue
        raw = files[rel]
        h.update(rel.encode("utf-8"))
        h.update(b"\0")
        h.update(str(len(raw)).encode("ascii"))
        h.update(b"\0")
        h.update(sha256_hex(raw).encode("ascii"))
        h.update(b"\n")
    return h.hexdigest()


def compute_dir_revision(entries: dict, cfg_tag: str) -> str:
    h = hashlib.sha256()
    for sid in sorted(entries.keys()):
        item = entries[sid]
        h.update(sid.encode("utf-8"))
        h.update(b"\0")
        h.update(b"1" if item["enabled"] else b"0")
        h.update(b"\0")
        h.update(b"L" if item.get("isLink") else b"D")
        h.update(b"\0")
        h.update(b"C" if item.get("hasLocalCopy") else b"S")
        h.update(b"\0")
        h.update(item["contentHash"].encode("ascii"))
        h.update(b"\n")
    h.update(b"\0cfg:")
    h.update(cfg_tag.encode("ascii"))
    return h.hexdigest()


def atomic_write_json_file(path: Path, raw_bytes: bytes, mode: int = 0o600):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".elves-skill-cfg-{uuid.uuid4().hex}.tmp"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def read_antigravity_skill_excludes(skills_json_path):
    if skills_json_path is None:
        return set(), ""
    try:
        st = skills_json_path.lstat()
    except FileNotFoundError:
        return set(), ""
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_size > MAX_SETTINGS_BYTES:
        return set(), ""
    try:
        raw = skills_json_path.read_bytes().decode("utf-8").lstrip("\ufeff")
        if not raw.strip():
            return set(), ""
        doc = json.loads(raw)
    except Exception:
        return set(), ""
    raw_list = doc.get("exclude") if isinstance(doc, dict) else None
    if not isinstance(raw_list, list):
        return set(), ""
    keys = sorted({item.strip() for item in raw_list if isinstance(item, str) and item.strip()})
    if not keys:
        return set(), ""
    return set(keys), sha256_hex("\n".join(keys).encode("utf-8"))


def set_antigravity_skill_excluded(skills_json_path, skill_id: str):
    if skills_json_path is None:
        return
    validate_skill_id(skill_id)
    has_bom = False
    has_crlf = False
    file_mode = 0o600
    doc = {}
    try:
        st = skills_json_path.lstat()
    except FileNotFoundError:
        st = None
    if st is not None:
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise SkillFileError(403, "Antigravity skills.json 必须为普通文件")
        if st.st_size > MAX_SETTINGS_BYTES:
            raise SkillFileError(413, "Antigravity skills.json 超过 2 MiB 上限")
        file_mode = (st.st_mode & 0o777) or 0o600
        raw_bytes = skills_json_path.read_bytes()
        has_bom = raw_bytes.startswith(b"\xef\xbb\xbf")
        try:
            text = raw_bytes.decode("utf-8").lstrip("\ufeff")
        except UnicodeError as exc:
            raise SkillFileError(422, "Antigravity skills.json 编码无效，无法写入 Skill 排除项") from exc
        has_crlf = "\r\n" in text
        if text.strip():
            try:
                doc = json.loads(text)
            except Exception as exc:
                raise SkillFileError(422, "Antigravity skills.json 格式无效，无法写入 Skill 排除项") from exc
            if not isinstance(doc, dict):
                raise SkillFileError(422, "Antigravity skills.json 根节点必须为 JSON 对象")
    raw_exclude = doc.get("exclude")
    if raw_exclude is None:
        exclude_list = []
    elif isinstance(raw_exclude, list):
        exclude_list = [item for item in raw_exclude if isinstance(item, str)]
    else:
        raise SkillFileError(422, "Antigravity skills.json 中的 exclude 字段必须为字符串数组")
    if any(item.strip() == skill_id for item in exclude_list):
        return
    exclude_list.append(skill_id)
    exclude_list.sort(key=lambda s: (s.lower(), s))
    doc["exclude"] = exclude_list
    rendered = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    if has_crlf:
        rendered = rendered.replace("\r\n", "\n").replace("\n", "\r\n")
    out_bytes = (("\ufeff" if has_bom else "") + rendered).encode("utf-8")
    atomic_write_json_file(skills_json_path, out_bytes, file_mode)


def clear_antigravity_skill_excluded(skills_json_path, skill_id: str):
    if skills_json_path is None:
        return
    validate_skill_id(skill_id)
    try:
        st = skills_json_path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise SkillFileError(403, "Antigravity skills.json 必须为普通文件")
    if st.st_size > MAX_SETTINGS_BYTES:
        raise SkillFileError(413, "Antigravity skills.json 超过 2 MiB 上限")
    file_mode = (st.st_mode & 0o777) or 0o600
    raw_bytes = skills_json_path.read_bytes()
    has_bom = raw_bytes.startswith(b"\xef\xbb\xbf")
    try:
        text = raw_bytes.decode("utf-8").lstrip("\ufeff")
    except UnicodeError as exc:
        raise SkillFileError(422, "Antigravity skills.json 编码无效，无法更新 Skill 排除项") from exc
    has_crlf = "\r\n" in text
    if not text.strip():
        return
    try:
        doc = json.loads(text)
    except Exception as exc:
        raise SkillFileError(422, "Antigravity skills.json 格式无效，无法更新 Skill 排除项") from exc
    if not isinstance(doc, dict):
        raise SkillFileError(422, "Antigravity skills.json 根节点必须为 JSON 对象")
    raw_exclude = doc.get("exclude")
    if not isinstance(raw_exclude, list):
        return
    new_list = [item for item in raw_exclude if not (isinstance(item, str) and item.strip() == skill_id)]
    if len(new_list) == len(raw_exclude):
        return
    if new_list:
        doc["exclude"] = new_list
    else:
        del doc["exclude"]
    rendered = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    if has_crlf:
        rendered = rendered.replace("\r\n", "\n").replace("\n", "\r\n")
    out_bytes = (("\ufeff" if has_bom else "") + rendered).encode("utf-8")
    atomic_write_json_file(skills_json_path, out_bytes, file_mode)


def detect_wsl_agents_skills(canonical_wsl_root: str):
    """检测当前 WSL 用户主目录下是否存在 `~/.agents/skills`，并判断是否直连宿主机唯一源目录。"""
    agents_dir = Path.home() / ".agents" / "skills"
    try:
        st = agents_dir.stat()
    except OSError:
        return None, False
    if not stat.S_ISDIR(st.st_mode):
        return None, False
    reads_canonical = False
    norm_root = normalize_posix_path(canonical_wsl_root)
    if norm_root:
        try:
            agents_real = canonical_lookup_key(os.path.realpath(str(agents_dir)))
            root_key = canonical_lookup_key(norm_root)
            root_real = canonical_lookup_key(os.path.realpath(norm_root))
            reads_canonical = agents_real in (root_key, root_real)
        except OSError:
            reads_canonical = False
    return agents_dir, reads_canonical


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
        raw = settings_path.read_bytes().decode("utf-8").lstrip("\ufeff")
        if not raw.strip():
            return {}, ""
        doc = json.loads(raw)
    except Exception:
        return {}, ""
    raw_map = doc.get("skillOverrides") if isinstance(doc, dict) else None
    if not isinstance(raw_map, dict):
        return {}, ""
    cleaned = {
        str(k): v
        for k, v in sorted(raw_map.items())
        if isinstance(k, str) and isinstance(v, str)
    }
    if not cleaned:
        return {}, ""
    canonical = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return cleaned, sha256_hex(canonical.encode("utf-8"))


def clear_claude_skill_override(settings_path, keys):
    if settings_path is None or not keys:
        return
    try:
        st = settings_path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise SkillFileError(403, "Claude settings.json 必须为普通文件")
    if st.st_size > MAX_SETTINGS_BYTES:
        raise SkillFileError(413, "Claude settings.json 超过 2 MiB 上限")
    raw_bytes = settings_path.read_bytes()
    has_bom = raw_bytes.startswith(b"\xef\xbb\xbf")
    try:
        text = raw_bytes.decode("utf-8").lstrip("\ufeff")
    except UnicodeError:
        return
    has_crlf = "\r\n" in text
    if not text.strip():
        return
    try:
        doc = json.loads(text)
    except Exception:
        return
    if not isinstance(doc, dict):
        return
    overrides = doc.get("skillOverrides")
    if not isinstance(overrides, dict):
        return
    changed = False
    for k in keys:
        if k and overrides.get(k) == "off":
            del overrides[k]
            changed = True
    if not changed:
        return
    if not overrides:
        del doc["skillOverrides"]
    rendered = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    if has_crlf:
        rendered = rendered.replace("\r\n", "\n").replace("\n", "\r\n")
    out_bytes = (("\ufeff" if has_bom else "") + rendered).encode("utf-8")
    tmp = settings_path.parent / f".elves-skill-settings-{uuid.uuid4().hex}.tmp"
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, st.st_mode & 0o777 or 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(out_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, settings_path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def read_skill_dir_files(skill_path: Path, allow_root_symlink: bool = True):
    st = skill_path.lstat()
    is_link = stat.S_ISLNK(st.st_mode)
    if is_link:
        if not allow_root_symlink:
            raise SkillFileError(403, "Skill 目录不能为符号链接")
        try:
            resolved = skill_path.resolve(strict=True)
            target_st = resolved.stat()
        except OSError:
            raise SkillFileError(404, "Skill 软链接目标目录不存在（断链）") from None
        if not stat.S_ISDIR(target_st.st_mode):
            raise SkillFileError(403, "Skill 软链接目标必须为目录")
        walk_root = resolved
    else:
        if not stat.S_ISDIR(st.st_mode):
            raise SkillFileError(403, "Skill 路径必须为目录")
        walk_root = skill_path

    files = {}
    total = 0

    def walk(cur: Path, prefix: str):
        nonlocal total
        for child in sorted(cur.iterdir(), key=lambda p: p.name):
            name = child.name
            if name in IGNORED_FILES or name == ".git":
                continue
            cst = child.lstat()
            if stat.S_ISLNK(cst.st_mode):
                raise SkillFileError(403, f"Skill 内包含符号链接（{name}），已拒绝读取")
            rel = name if not prefix else f"{prefix}/{name}"
            if stat.S_ISDIR(cst.st_mode):
                walk(child, rel)
            elif stat.S_ISREG(cst.st_mode):
                validate_rel_path(rel)
                if len(files) >= MAX_BUNDLE_FILES:
                    raise SkillFileError(413, f"单个 Skill 文件数超过 {MAX_BUNDLE_FILES} 个上限")
                if cst.st_size > MAX_BUNDLE_BYTES:
                    raise SkillFileError(413, "单个 Skill 文件超出 10 MiB 上限")
                raw = child.read_bytes()
                total += len(raw)
                if total > MAX_BUNDLE_BYTES:
                    raise SkillFileError(413, "单个 Skill 总大小超过 10 MiB 上限")
                files[rel] = raw

    walk(walk_root, "")
    if "SKILL.md" not in files:
        raise SkillFileError(422, "Skill 目录缺少 SKILL.md")
    if len(files["SKILL.md"]) > MAX_SKILL_MD_BYTES:
        raise SkillFileError(413, "SKILL.md 超过 64 KiB 上限")
    skill_md_text = files["SKILL.md"].decode("utf-8")
    return files, skill_md_text, total


def build_canonical_meta_index(raw_map):
    if not isinstance(raw_map, dict):
        return {}
    indexed = {}
    for raw_path, meta in raw_map.items():
        if not isinstance(raw_path, str) or not isinstance(meta, dict):
            continue
        content_hash = meta.get("contentHash")
        if not isinstance(content_hash, str) or len(content_hash) != 64:
            continue
        key = canonical_lookup_key(raw_path)
        if key:
            indexed[key] = {
                "contentHash": content_hash,
                "name": str(meta.get("name") or ""),
                "description": str(meta.get("description") or ""),
                "fileCount": int(meta.get("fileCount") or 1),
                "totalBytes": int(meta.get("totalBytes") or 0),
            }
    return indexed


def resolve_parent_cached(parent_str: str, cache: dict) -> str:
    cached = cache.get(parent_str)
    if cached is not None:
        return cached
    try:
        resolved = normalize_posix_path(os.path.realpath(parent_str))
    except OSError:
        resolved = normalize_posix_path(parent_str)
    cache[parent_str] = resolved
    return resolved


def is_symlink_to_target(entry_path: Path, expected_target: str, parent_cache=None) -> bool:
    if not expected_target:
        return False
    try:
        st = entry_path.lstat()
    except OSError:
        return False
    if not stat.S_ISLNK(st.st_mode):
        return False
    try:
        link_target = os.readlink(entry_path)
    except OSError:
        return False
    norm_expected = normalize_posix_path(expected_target)
    expected_key = canonical_lookup_key(norm_expected)
    abs_target = (
        normalize_posix_path(link_target)
        if link_target.startswith("/")
        else normalize_posix_path(os.path.normpath(os.path.join(str(entry_path.parent), link_target)))
    )
    abs_key = canonical_lookup_key(abs_target)
    if abs_target == norm_expected or abs_key == expected_key:
        return True
    parent_str, base_name = os.path.split(abs_target)
    if parent_str and base_name:
        if parent_cache is not None:
            parent_real = resolve_parent_cached(parent_str, parent_cache)
        else:
            try:
                parent_real = normalize_posix_path(os.path.realpath(parent_str))
            except OSError:
                parent_real = normalize_posix_path(parent_str)
        if canonical_lookup_key(f"{parent_real}/{base_name}") == expected_key:
            return True
    try:
        return canonical_lookup_key(os.path.realpath(str(entry_path))) == canonical_lookup_key(os.path.realpath(norm_expected))
    except OSError:
        return False


def replace_entry_with_symlink(link_path: Path, norm_target: str, skill_id: str):
    try:
        cur_st = link_path.lstat()
    except FileNotFoundError:
        cur_st = None

    if cur_st is not None:
        if stat.S_ISLNK(cur_st.st_mode):
            if normalize_posix_path(os.readlink(link_path)) == norm_target:
                return
        elif stat.S_ISDIR(cur_st.st_mode):
            if cur_st.st_uid != os.getuid():
                raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
        else:
            raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 为普通文件，已拒绝覆盖")

    tmp_link = link_path.parent / f".elves-skill-link-{uuid.uuid4().hex}.tmp"
    backup = link_path.parent / f".elves-skill-old-{uuid.uuid4().hex}.tmp"
    try:
        os.symlink(norm_target, str(tmp_link))
        if cur_st is None or stat.S_ISLNK(cur_st.st_mode):
            os.replace(str(tmp_link), str(link_path))
        else:
            os.rename(str(link_path), str(backup))
            try:
                os.rename(str(tmp_link), str(link_path))
            except Exception:
                if backup.exists():
                    os.rename(str(backup), str(link_path))
                raise
            shutil.rmtree(backup, ignore_errors=True)
    finally:
        if tmp_link.is_symlink() or tmp_link.exists():
            try:
                tmp_link.unlink()
            except OSError:
                pass


def scan_dir(
    skills_dir: Path,
    settings_path,
    label: str,
    target_kind: str,
    canonical_wsl_root: str = "",
    canonical_meta_index=None,
    parent_realpath_cache=None,
):
    is_antigravity = target_kind == "antigravity"
    if is_antigravity:
        excludes, cfg_tag = read_antigravity_skill_excludes(settings_path)
        overrides = {}
    else:
        overrides, cfg_tag = read_claude_skill_overrides(settings_path)
        excludes = set()

    norm_canonical_root = normalize_posix_path(canonical_wsl_root)
    meta_index = canonical_meta_index or {}
    parent_cache = parent_realpath_cache if parent_realpath_cache is not None else {}
    entries = {}
    reads_agents = False

    if is_antigravity:
        agents_dir, reads_agents = detect_wsl_agents_skills(canonical_wsl_root)
        if agents_dir is not None:
            try:
                agent_children = sorted(agents_dir.iterdir(), key=lambda p: p.name)
            except OSError:
                agent_children = []
            for child in agent_children:
                sid = child.name
                if sid.startswith("."):
                    continue
                try:
                    validate_skill_id(sid)
                    child_st = child.lstat()
                    child_is_link = stat.S_ISLNK(child_st.st_mode)
                    child_link_target = os.readlink(child) if child_is_link else None
                except (SkillFileError, UnicodeError, OSError):
                    continue
                expected_target = f"{norm_canonical_root}/{sid}" if norm_canonical_root else ""
                child_points_canonical = reads_agents or (
                    child_is_link and is_symlink_to_target(child, expected_target, parent_cache)
                )
                reused_meta = None
                if meta_index and child_points_canonical:
                    if expected_target:
                        reused_meta = meta_index.get(canonical_lookup_key(expected_target))
                    if reused_meta is None:
                        try:
                            real_key = canonical_lookup_key(os.path.realpath(str(child)))
                            reused_meta = meta_index.get(real_key)
                        except OSError:
                            reused_meta = None
                if reused_meta is not None:
                    display_name = reused_meta["name"] or sid
                    desc = reused_meta["description"]
                    content_hash = reused_meta["contentHash"]
                    file_count = reused_meta["fileCount"]
                    total = reused_meta["totalBytes"]
                else:
                    try:
                        files, md_text, total = read_skill_dir_files(child, allow_root_symlink=True)
                    except (SkillFileError, UnicodeError, OSError):
                        continue
                    parsed_name, desc = parse_frontmatter(md_text)
                    display_name = parsed_name or sid
                    content_hash = compute_bundle_hash(files)
                    file_count = len(files)
                override_disabled = sid in excludes
                entries[sid] = {
                    "enabled": not override_disabled,
                    "name": display_name,
                    "description": desc,
                    "contentHash": content_hash,
                    "fileCount": file_count,
                    "totalBytes": total,
                    "overrideDisabled": override_disabled,
                    "isLink": False if reads_agents else child_is_link,
                    "linkTarget": None if reads_agents else child_link_target,
                    "pointsToCanonical": child_points_canonical,
                    "hasLocalCopy": not child_points_canonical,
                }

    skills_dir_exists = True
    try:
        root_st = skills_dir.lstat()
    except FileNotFoundError:
        skills_dir_exists = False
        root_st = None
    if skills_dir_exists:
        if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
            raise SkillFileError(403, f"{label} 根目录必须为普通目录，拒绝读取符号链接")

        for child in sorted(skills_dir.iterdir(), key=lambda p: p.name):
            sid = child.name
            if sid.startswith("."):
                continue
            try:
                validate_skill_id(sid)
                child_st = child.lstat()
                is_link = stat.S_ISLNK(child_st.st_mode)
                link_target = os.readlink(child) if is_link else None
            except (SkillFileError, UnicodeError, OSError):
                continue

            expected_target = f"{norm_canonical_root}/{sid}" if norm_canonical_root else ""
            expected_target_key = canonical_lookup_key(expected_target) if expected_target else ""
            points_to_canonical = False
            reused_meta = None

            if is_link and link_target:
                abs_target = (
                    normalize_posix_path(link_target)
                    if link_target.startswith("/")
                    else normalize_posix_path(os.path.normpath(os.path.join(str(skills_dir), link_target)))
                )
                abs_target_key = canonical_lookup_key(abs_target)
                if expected_target and (abs_target == expected_target or abs_target_key == expected_target_key):
                    points_to_canonical = True

                # 快速路径：直接匹配宿主机已扫描并算好哈希的 ~/.agents/skills/<id>（或同父目录软链），
                # 彻底跳过经 WSL2 9P (/mnt/c) 递归读盘与重算 SHA-256 的 5 秒级瓶颈。
                if meta_index:
                    reused_meta = meta_index.get(abs_target_key)
                    if reused_meta is None:
                        parent_str, base_name = os.path.split(abs_target)
                        if parent_str and base_name:
                            parent_real = resolve_parent_cached(parent_str, parent_cache)
                            candidate = f"{parent_real}/{base_name}"
                            candidate_key = canonical_lookup_key(candidate)
                            if expected_target_key and candidate_key == expected_target_key:
                                points_to_canonical = True
                            reused_meta = meta_index.get(candidate_key)
                    if reused_meta is None:
                        try:
                            real_child = normalize_posix_path(os.path.realpath(str(child)))
                            real_child_key = canonical_lookup_key(real_child)
                            if expected_target_key and real_child_key == expected_target_key:
                                points_to_canonical = True
                            reused_meta = meta_index.get(real_child_key)
                        except OSError:
                            reused_meta = None

            # 直读宿主机或已收敛的 WSL Antigravity 中，指向源目录的软链与源目录直接合并标记。
            if is_antigravity and points_to_canonical and sid in entries and not entries[sid]["hasLocalCopy"]:
                entries[sid]["isLink"] = True
                entries[sid]["linkTarget"] = link_target
                continue

            if reused_meta is not None:
                display_name = reused_meta["name"] or sid
                desc = reused_meta["description"]
                content_hash = reused_meta["contentHash"]
                file_count = reused_meta["fileCount"]
                total = reused_meta["totalBytes"]
            else:
                try:
                    files, md_text, total = read_skill_dir_files(child, allow_root_symlink=True)
                except (SkillFileError, UnicodeError, OSError):
                    continue
                parsed_name, desc = parse_frontmatter(md_text)
                display_name = parsed_name or sid
                content_hash = compute_bundle_hash(files)
                file_count = len(files)
                if is_link and link_target and expected_target and not points_to_canonical:
                    try:
                        points_to_canonical = (
                            canonical_lookup_key(os.path.realpath(str(child)))
                            == canonical_lookup_key(os.path.realpath(expected_target))
                        )
                    except OSError:
                        points_to_canonical = False

            if is_antigravity:
                override_disabled = sid in excludes
            else:
                override_disabled = (
                    overrides.get(display_name) == "off"
                    or overrides.get(sid) == "off"
                )

            if is_antigravity and sid in entries:
                if points_to_canonical and entries[sid]["hasLocalCopy"]:
                    # 独立 WSL `~/.agents/skills/<id>` 尚未收敛时，保留其独立副本哈希以便冲突发现，仅同步软链与启停标记。
                    entries[sid].update({
                        "enabled": not override_disabled,
                        "overrideDisabled": override_disabled,
                        "isLink": is_link,
                        "linkTarget": link_target,
                        "pointsToCanonical": False,
                        "hasLocalCopy": True,
                    })
                else:
                    entries[sid].update({
                        "enabled": not override_disabled,
                        "overrideDisabled": override_disabled,
                        "isLink": is_link,
                        "linkTarget": link_target,
                        "pointsToCanonical": False,
                        "hasLocalCopy": True,
                        "contentHash": content_hash,
                        "fileCount": file_count,
                        "totalBytes": total,
                    })
                continue

            entries[sid] = {
                "enabled": not override_disabled,
                "name": display_name,
                "description": desc,
                "contentHash": content_hash,
                "fileCount": file_count,
                "totalBytes": total,
                "overrideDisabled": override_disabled,
                "isLink": is_link,
                "linkTarget": link_target,
                "pointsToCanonical": points_to_canonical,
                "hasLocalCopy": not (is_link and points_to_canonical),
            }
    return entries, compute_dir_revision(entries, cfg_tag), reads_agents


def handle_scan(target, claude_dir, canonical_wsl_root, canonical_meta_index=None):
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    entries, rev, reads_agents = scan_dir(
        skills_dir,
        settings_path,
        label,
        target,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
    )
    return {"ok": True, "revision": rev, "readsAgentsSkills": reads_agents, "skills": entries}


def handle_scan_batch(targets, canonical_wsl_root, canonical_meta_index=None):
    if not isinstance(targets, list):
        raise SkillFileError(400, "批量扫描目标列表无效")
    parent_cache = {}
    results = {}
    for item in targets:
        if not isinstance(item, dict):
            continue
        key = str(item.get("key") or "").strip()
        if not key:
            continue
        try:
            target_kind = item.get("target")
            skills_dir, settings_path, label = resolve_target(
                target_kind,
                item.get("claudeConfigDir"),
            )
            entries, rev, reads_agents = scan_dir(
                skills_dir,
                settings_path,
                label,
                target_kind,
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
                parent_realpath_cache=parent_cache,
            )
            results[key] = {
                "ok": True,
                "revision": rev,
                "readsAgentsSkills": reads_agents,
                "skills": entries,
            }
        except SkillFileError as err:
            results[key] = {"ok": False, "code": err.code, "message": err.message}
        except (OSError, ValueError):
            results[key] = {"ok": False, "code": 503, "message": "无法安全读取 WSL Skills 目录"}
    return {"ok": True, "results": results}


def handle_export(target, claude_dir, skill_id, canonical_wsl_root=""):
    validate_skill_id(skill_id)
    skills_dir, _, label = resolve_target(target, claude_dir)
    norm_root = normalize_posix_path(canonical_wsl_root)
    expected_canonical = f"{norm_root}/{skill_id}" if norm_root else ""
    files = None
    canonical_fallback_files = None
    try:
        root_st = skills_dir.lstat()
    except FileNotFoundError:
        root_st = None
    if root_st is not None:
        if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
            raise SkillFileError(403, f"{label} 根目录必须为普通目录")
        skill_path = skills_dir / skill_id
        is_canonical_link = (
            target == "antigravity"
            and expected_canonical
            and is_symlink_to_target(skill_path, expected_canonical)
        )
        try:
            read_files, _, _ = read_skill_dir_files(skill_path, allow_root_symlink=True)
            if is_canonical_link:
                canonical_fallback_files = read_files
            else:
                files = read_files
        except FileNotFoundError:
            pass
    if files is None and target == "antigravity":
        # 独立 WSL ~/.agents/skills/<id> 同样是扫描发现来源，导出时同步检查该目录（并优先于指向源目录的软链）。
        agents_dir = Path.home() / ".agents" / "skills"
        try:
            agents_st = agents_dir.stat()
        except OSError:
            agents_st = None
        if agents_st is not None and stat.S_ISDIR(agents_st.st_mode):
            try:
                files, _, _ = read_skill_dir_files(agents_dir / skill_id, allow_root_symlink=True)
            except FileNotFoundError:
                files = None
    if files is None:
        files = canonical_fallback_files
    if files is None:
        raise SkillFileError(404, f"{label} 中未找到「{skill_id}」")
    encoded = {
        rel: base64.b64encode(data).decode("ascii")
        for rel, data in sorted(files.items())
    }
    return {"ok": True, "id": skill_id, "files": encoded}


def handle_link(
    target,
    claude_dir,
    expected_rev,
    skill_id,
    target_path,
    canonical_wsl_root,
    skill_name,
    canonical_meta_index=None,
    converge_local_copy=False,
):
    validate_skill_id(skill_id)
    norm_root = normalize_posix_path(canonical_wsl_root)
    norm_target = normalize_posix_path(target_path)
    if not norm_root or not norm_root.startswith("/") or ".." in Path(norm_root).parts:
        raise SkillFileError(400, "宿主机 ~/.agents/skills 对应的 WSL 路径无效")
    expected_target = f"{norm_root}/{skill_id}"
    if norm_target != expected_target:
        raise SkillFileError(403, "软链接目标路径超出 ~/.agents/skills 源目录范围，已拒绝写入")

    source_dir = Path(norm_target)
    if not source_dir.is_dir() or not (source_dir / "SKILL.md").is_file():
        raise SkillFileError(404, f"WSL 中无法访问宿主机源目录 {norm_target} 或缺少 SKILL.md")

    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    parent_cache = {}
    _, current_rev, reads_agents = scan_dir(
        skills_dir,
        settings_path,
        label,
        target,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")

    if target == "antigravity":
        clear_antigravity_skill_excluded(settings_path, skill_id)
        if reads_agents:
            # WSL 已通过 `~/.agents/skills` 直接共享宿主机源目录：清理旧目录中的冗余软链（或导入收敛时的旧副本），无需新建重复软链。
            link_path = skills_dir / skill_id
            try:
                cur_st = link_path.lstat()
            except FileNotFoundError:
                cur_st = None
            if cur_st is not None:
                if stat.S_ISLNK(cur_st.st_mode):
                    try:
                        same = canonical_lookup_key(os.path.realpath(str(link_path))) == canonical_lookup_key(os.path.realpath(norm_target))
                    except OSError:
                        same = normalize_posix_path(os.readlink(link_path)) == norm_target
                    if same or converge_local_copy:
                        os.unlink(str(link_path))
                elif stat.S_ISDIR(cur_st.st_mode) and converge_local_copy:
                    if cur_st.st_uid != os.getuid():
                        raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
                    shutil.rmtree(link_path)
            entries_after, new_rev, reads_agents_after = scan_dir(
                skills_dir,
                settings_path,
                label,
                target,
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
                parent_realpath_cache=parent_cache,
            )
            return {
                "ok": True,
                "revision": new_rev,
                "readsAgentsSkills": reads_agents_after,
                "skills": entries_after,
            }

    skills_dir.mkdir(parents=True, exist_ok=True)
    root_st = skills_dir.lstat()
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SkillFileError(403, f"{label} 根目录必须为普通目录")
    if root_st.st_uid != os.getuid():
        raise SkillFileError(403, f"{label} 根目录必须归属当前 WSL 用户")

    link_path = skills_dir / skill_id
    replace_entry_with_symlink(link_path, norm_target, skill_id)

    if target == "antigravity" and not reads_agents and converge_local_copy:
        # 独立 WSL `~/.agents/skills/<id>` 在导入/编辑收敛时同步替换为指向宿主机源目录的软链，消除双源漂移。
        agents_dir, _ = detect_wsl_agents_skills(canonical_wsl_root)
        if agents_dir is not None:
            try:
                agents_lst = agents_dir.lstat()
                agent_entry = agents_dir / skill_id
                agent_exists = (
                    not stat.S_ISLNK(agents_lst.st_mode)
                    and stat.S_ISDIR(agents_lst.st_mode)
                    and agents_lst.st_uid == os.getuid()
                    and (agent_entry.is_symlink() or agent_entry.exists())
                )
            except OSError:
                agent_exists = False
            if agent_exists:
                replace_entry_with_symlink(agent_entry, norm_target, skill_id)

    if target == "claude":
        parsed_name = str(skill_name or "").strip()
        clear_claude_skill_override(settings_path, {skill_id, parsed_name} - {""})
    entries_after, new_rev, reads_agents_after = scan_dir(
        skills_dir,
        settings_path,
        label,
        target,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    return {
        "ok": True,
        "revision": new_rev,
        "readsAgentsSkills": reads_agents_after,
        "skills": entries_after,
    }


def handle_remove(
    target,
    claude_dir,
    expected_rev,
    skill_id,
    canonical_wsl_root,
    canonical_meta_index=None,
    write_disable_override=True,
):
    validate_skill_id(skill_id)
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    parent_cache = {}
    _, current_rev, reads_agents = scan_dir(
        skills_dir,
        settings_path,
        label,
        target,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")

    norm_root = normalize_posix_path(canonical_wsl_root)
    expected_canonical = f"{norm_root}/{skill_id}" if norm_root else ""
    agents_dir, _ = detect_wsl_agents_skills(canonical_wsl_root) if target == "antigravity" else (None, False)
    agents_has_skill = False
    if agents_dir is not None:
        agent_entry = agents_dir / skill_id
        agents_has_skill = agent_entry.is_symlink() or agent_entry.exists()

    target_dir = skills_dir / skill_id
    try:
        cur_st = target_dir.lstat()
    except FileNotFoundError:
        cur_st = None

    preserved_local_copy = False
    if cur_st is not None:
        if stat.S_ISLNK(cur_st.st_mode):
            # 仅删除软链接本身，绝不触碰宿主机 ~/.agents/skills 中的源目录；
            # 关闭开关时对非指向源目录的外部软链予以保留，并经 skills.json exclude 屏蔽。
            if (
                target == "antigravity"
                and write_disable_override
                and expected_canonical
                and not is_symlink_to_target(target_dir, expected_canonical, parent_cache)
            ):
                preserved_local_copy = True
            else:
                os.unlink(str(target_dir))
        elif stat.S_ISDIR(cur_st.st_mode):
            if target == "antigravity" and write_disable_override:
                # 关闭开关且目录为独立实体副本时，通过 `skills.json` 顶层 `exclude` 屏蔽，不误删独立副本。
                preserved_local_copy = True
            else:
                if cur_st.st_uid != os.getuid():
                    raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
                shutil.rmtree(target_dir)
        else:
            raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 不是目录或软链接，已拒绝删除")

    if target == "antigravity":
        if write_disable_override:
            if agents_has_skill or preserved_local_copy:
                set_antigravity_skill_excluded(settings_path, skill_id)
        else:
            if (
                not reads_agents
                and agents_dir is not None
                and expected_canonical
                and is_symlink_to_target(agents_dir / skill_id, expected_canonical, parent_cache)
            ):
                # 全局删除时一并清理独立 WSL `~/.agents/skills/<id>` 中已收敛的软链，防止残留断链。
                os.unlink(str(agents_dir / skill_id))
            clear_antigravity_skill_excluded(settings_path, skill_id)

    entries_after, new_rev, reads_agents_after = scan_dir(
        skills_dir,
        settings_path,
        label,
        target,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    return {
        "ok": True,
        "revision": new_rev,
        "readsAgentsSkills": reads_agents_after,
        "skills": entries_after,
    }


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
        canonical_wsl_root = req.get("canonicalWslRoot") or ""
        canonical_meta_index = build_canonical_meta_index(req.get("canonicalMetaByPath"))
        if op == "scan":
            result = handle_scan(
                target,
                claude_dir,
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
            )
        elif op == "scanBatch":
            result = handle_scan_batch(
                req.get("targets"),
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
            )
        elif op == "export":
            result = handle_export(
                target,
                claude_dir,
                req.get("skillId"),
                canonical_wsl_root=canonical_wsl_root,
            )
        elif op == "link":
            result = handle_link(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("skillId"),
                req.get("targetPath", ""),
                canonical_wsl_root,
                req.get("skillName", ""),
                canonical_meta_index=canonical_meta_index,
                converge_local_copy=bool(req.get("convergeLocalCopy", False)),
            )
        elif op == "remove":
            result = handle_remove(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("skillId"),
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
                write_disable_override=bool(req.get("writeDisableOverride", True)),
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
