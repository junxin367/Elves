"""在所选 WSL 用户内安全扫描、导出与软链接管理用户级 Skills 目录（Claude 与 Antigravity）。

安全与一致性边界：
- 用户要求唯一实体数据保存在宿主机 `~/.agents/skills/<id>`，WSL 实例目录通过 Linux 软链接指向
  `/mnt/<drive>/.../.agents/skills/<id>`，真正做到跨 Windows 与 WSL 全局只有一份数据；
- 严格白名单目标根目录（Claude: `<claude_home>/skills` + `<claude_home>/settings.json`；
  Antigravity: `~/.gemini/config/skills`），拒绝 `..` 跳转与非当前 WSL 用户拥有的目录；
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
        h.update(item["contentHash"].encode("ascii"))
        h.update(b"\n")
    h.update(b"\0cfg:")
    h.update(cfg_tag.encode("ascii"))
    return h.hexdigest()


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
    text = raw_bytes.decode("utf-8").lstrip("\ufeff")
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


def scan_dir(
    skills_dir: Path,
    settings_path,
    label: str,
    canonical_wsl_root: str = "",
    canonical_meta_index=None,
    parent_realpath_cache=None,
):
    overrides, cfg_tag = read_claude_skill_overrides(settings_path)
    norm_canonical_root = normalize_posix_path(canonical_wsl_root)
    norm_canonical_root_key = canonical_lookup_key(norm_canonical_root) if norm_canonical_root else ""
    meta_index = canonical_meta_index or {}
    parent_cache = parent_realpath_cache if parent_realpath_cache is not None else {}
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
            child_st = child.lstat()
            is_link = stat.S_ISLNK(child_st.st_mode)
            link_target = os.readlink(child) if is_link else None
        except (SkillFileError, UnicodeError, OSError):
            continue

        expected_target = f"{norm_canonical_root}/{sid}" if norm_canonical_root else ""
        expected_target_key = f"{norm_canonical_root_key}/{sid.lower()}" if norm_canonical_root_key else ""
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

        override_disabled = (
            overrides.get(display_name) == "off"
            or overrides.get(sid) == "off"
        )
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
        }
    return entries, compute_dir_revision(entries, cfg_tag)


def handle_scan(target, claude_dir, canonical_wsl_root, canonical_meta_index=None):
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    entries, rev = scan_dir(
        skills_dir,
        settings_path,
        label,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
    )
    return {"ok": True, "revision": rev, "skills": entries}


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
            skills_dir, settings_path, label = resolve_target(
                item.get("target"),
                item.get("claudeConfigDir"),
            )
            entries, rev = scan_dir(
                skills_dir,
                settings_path,
                label,
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
                parent_realpath_cache=parent_cache,
            )
            results[key] = {"ok": True, "revision": rev, "skills": entries}
        except SkillFileError as err:
            results[key] = {"ok": False, "code": err.code, "message": err.message}
        except (OSError, ValueError):
            results[key] = {"ok": False, "code": 503, "message": "无法安全读取 WSL Skills 目录"}
    return {"ok": True, "results": results}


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
        files, _, _ = read_skill_dir_files(skill_path, allow_root_symlink=True)
    except FileNotFoundError:
        raise SkillFileError(404, f"{label} 中未找到「{skill_id}」") from None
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
    _, current_rev = scan_dir(
        skills_dir,
        settings_path,
        label,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")

    skills_dir.mkdir(parents=True, exist_ok=True)
    root_st = skills_dir.lstat()
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SkillFileError(403, f"{label} 根目录必须为普通目录")
    if root_st.st_uid != os.getuid():
        raise SkillFileError(403, f"{label} 根目录必须归属当前 WSL 用户")

    link_path = skills_dir / skill_id
    try:
        cur_st = link_path.lstat()
    except FileNotFoundError:
        cur_st = None

    already_linked = False
    if cur_st is not None:
        if stat.S_ISLNK(cur_st.st_mode):
            if normalize_posix_path(os.readlink(link_path)) == norm_target:
                already_linked = True
        elif stat.S_ISDIR(cur_st.st_mode):
            if cur_st.st_uid != os.getuid():
                raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
        else:
            raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 为普通文件，已拒绝覆盖")

    if not already_linked:
        tmp_link = skills_dir / f".elves-skill-link-{uuid.uuid4().hex}.tmp"
        backup = skills_dir / f".elves-skill-old-{uuid.uuid4().hex}.tmp"
        try:
            os.symlink(norm_target, str(tmp_link))
            if cur_st is None or stat.S_ISLNK(cur_st.st_mode):
                os.replace(str(tmp_link), str(link_path))
            else:
                # 历史副本实体目录：先移至备份，再切换软链，替换成功后清理旧副本。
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

    parsed_name = str(skill_name or "").strip()
    clear_claude_skill_override(settings_path, {skill_id, parsed_name} - {""})
    _, new_rev = scan_dir(
        skills_dir,
        settings_path,
        label,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    return {"ok": True, "revision": new_rev}


def handle_remove(
    target,
    claude_dir,
    expected_rev,
    skill_id,
    canonical_wsl_root,
    canonical_meta_index=None,
):
    validate_skill_id(skill_id)
    skills_dir, settings_path, label = resolve_target(target, claude_dir)
    parent_cache = {}
    _, current_rev = scan_dir(
        skills_dir,
        settings_path,
        label,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
    if current_rev != expected_rev:
        raise SkillFileError(409, f"{label} 目录已在外部变化，请重新读取核对后再修改", "revisionConflict")
    target_dir = skills_dir / skill_id
    try:
        cur_st = target_dir.lstat()
    except FileNotFoundError:
        return {"ok": True, "revision": current_rev}
    if stat.S_ISLNK(cur_st.st_mode):
        # 仅删除软链接本身，绝不触碰宿主机 ~/.agents/skills 中的源目录。
        os.unlink(str(target_dir))
    elif stat.S_ISDIR(cur_st.st_mode):
        if cur_st.st_uid != os.getuid():
            raise SkillFileError(403, f"目标 Skill 目录 {skill_id} 必须归属当前 WSL 用户")
        shutil.rmtree(target_dir)
    else:
        raise SkillFileError(403, f"目标 Skill 路径 {skill_id} 不是目录或软链接，已拒绝删除")
    _, new_rev = scan_dir(
        skills_dir,
        settings_path,
        label,
        canonical_wsl_root,
        canonical_meta_index=canonical_meta_index,
        parent_realpath_cache=parent_cache,
    )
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
            result = handle_export(target, claude_dir, req.get("skillId"))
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
            )
        elif op == "remove":
            result = handle_remove(
                target,
                claude_dir,
                req.get("expectedRevision", ""),
                req.get("skillId"),
                canonical_wsl_root,
                canonical_meta_index=canonical_meta_index,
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
