"""WSL 内只读发现 Antigravity 原生顶层主会话（由 local_store.rs 的 discover_wsl_sessions 经 python3 执行）。

用户要求（AGY-002）：CLI、桌面 App、IDE 三个产品目录的会话都要被发现；归属与准入规则必须与本机 Rust 实现
`local_store::discover_local_sessions`（`main_session_filter.rs`）一致，两处共用夹具
`scripts/fixtures/agy-discovery/cases.json`，测试见 `scripts/agy-discovery.test.py`。
用户要求（2026-12-23）：只准入真实主会话，排除子智能体（invoke_subagent）、隐藏 run_workflow 工作会话、
/swarm 成员 worker、无头调用（agy -p / --input-format stream-json，支持后续交互式 resume 恢复可见）、
/btw 侧边提问、Battle 分支与跨库非主副本；仅拦截新扫描会话，不清理已进入 SavedStore 的既有会话。
只读：不启动 agy、不触碰凭据或网络；单个产品目录失败只记入 errors。
输出：{"sessions": [...], "errors": [...]}，同一主会话可能因跨库副本重复出现，由 Rust 端统一去重。
"""
from datetime import datetime, timezone
import json, os, pathlib, re, sqlite3, stat

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
MAX_EXCLUSION_ROWS = 20000
MAX_CANDIDATE_ROWS = 2000
PK_VERIFY_CHUNK = 400
MAX_BRAIN_SCAN = 8192
MAX_RAW_SUMMARY_BYTES = 8 * 1024 * 1024
MAX_SWARM_MEMBERS_BYTES = 256 * 1024
MAX_SUBAGENT_JSON_PER_ROOT = 4096
MAX_RAW_SUBAGENT_DIR_ENTRIES = 8192
MAX_STEP0_PREFIX_BYTES = 64 * 1024
SYSTEM_DISPATCH_PREFIX = "The following is a <SYSTEM_MESSAGE> not actually sent by the user."

RAW_PERMANENT_NON_MAIN = "permanent"
RAW_HIDDEN_UNTIL_RESUMED = "hidden"
RAW_VISIBLE_MAIN = "visible"
RAW_UNKNOWN = "unknown"

home = os.path.expanduser("~")
gemini_root = os.path.realpath(os.path.join(home, ".gemini"))

def valid_id(v):
    return isinstance(v, str) and v not in (".", "..") and ID_RE.match(v) is not None

def safe_descendant(base_real, parts):
    cur = base_real
    last_st = None
    for idx, part in enumerate(parts):
        if not part or part in (".", "..") or "/" in part or "\\" in part or "\x00" in part:
            return None, None
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except OSError:
            return None, None
        if stat.S_ISLNK(st.st_mode):
            return None, None
        if idx + 1 < len(parts) and not stat.S_ISDIR(st.st_mode):
            return None, None
        last_st = st
    real = os.path.realpath(cur)
    if not (real == base_real or real.startswith(base_real + os.sep)):
        return None, None
    return cur, last_st

def to_str(v):
    if v is None or isinstance(v, (bytes, bytearray, memoryview)):
        return ""
    return v if isinstance(v, str) else str(v)

def to_int(v):
    if isinstance(v, bool):
        return int(v)
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str):
        try:
            return int(v.strip())
        except ValueError:
            return 0
    return 0

def to_bool(v):
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v != 0
    if isinstance(v, str):
        s = v.strip().lower()
        if s == "true":
            return True
        try:
            return int(s) != 0
        except ValueError:
            return False
    return False

def parse_ts_ms(raw):
    s = to_str(raw).strip()
    if not s:
        return 0
    if s.isdigit():
        num = int(s)
        ms = num if num >= 100_000_000_000 else num * 1000
        return ms if ms > 0 else 0
    if len(s) > 10 and s[10] in (" ", "t", "T"):
        s = s[:10] + "T" + s[11:]
    if len(s) > 11 and s[10] == "T":
        parts = s[11:].split()
        core = parts[0] if parts else ""
        if len(parts) >= 2 and parts[1][:1] in ("+", "-"):
            s = s[:10] + "T" + core + parts[1]
        else:
            s = s[:10] + "T" + core
        tp = s[11:]
        if tp.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        else:
            pos = max(tp.rfind("+"), tp.rfind("-"))
            if pos >= 0:
                tz = tp[pos:]
                if len(tz) == 5 and tz[1:].isdigit():
                    s = s[: 11 + pos + 3] + ":" + s[11 + pos + 3 :]
                elif len(tz) == 3 and tz[1:].isdigit():
                    s = s + ":00"
            else:
                s = s + "+00:00"
    if s.startswith("0001-01-01"):
        return 0
    # Python fromisoformat 支持至多 6 位微秒；截断纳秒小数位至 6 位。
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$", s)
    if m:
        frac = (m.group(2) or "")[:6]
        s = m.group(1) + (("." + frac) if frac else "") + m.group(3)
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        ms = int(dt.timestamp() * 1000)
        return ms if dt.year > 1 and ms > 0 else 0
    except ValueError:
        return 0

def observe_visibility(vis_map, cid, raw_cls, ts_ms):
    if raw_cls not in (RAW_HIDDEN_UNTIL_RESUMED, RAW_VISIBLE_MAIN):
        return
    entry = vis_map.setdefault(cid, {"hidden": None, "visible": None})
    key = "hidden" if raw_cls == RAW_HIDDEN_UNTIL_RESUMED else "visible"
    prev = entry[key]
    entry[key] = ts_ms if prev is None else max(prev, ts_ms)

def is_currently_hidden(entry):
    h = entry.get("hidden")
    if h is None:
        return False
    v = entry.get("visible")
    return True if v is None else (v <= h)

def read_varint(buf, pos, end):
    result = 0
    shift = 0
    for _ in range(10):
        if pos >= end:
            return None, pos
        b = buf[pos]
        pos += 1
        if shift == 63 and b > 1:
            return None, pos
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7
    return None, pos

def iter_proto_fields(buf):
    pos = 0
    end = len(buf)
    while pos < end:
        tag, pos = read_varint(buf, pos, end)
        if tag is None:
            return
        field_no = tag >> 3
        wire_type = tag & 0x07
        if field_no == 0:
            return
        if wire_type == 0:
            val, pos = read_varint(buf, pos, end)
            if val is None:
                return
            yield field_no, 0, val
        elif wire_type == 1:
            if pos + 8 > end:
                return
            pos += 8
        elif wire_type == 2:
            ln, pos = read_varint(buf, pos, end)
            if ln is None or pos + ln > end:
                return
            chunk = buf[pos : pos + ln]
            pos += ln
            yield field_no, 2, chunk
        elif wire_type == 5:
            if pos + 4 > end:
                return
            pos += 4
        else:
            return

def agent_script_marks_non_main(buf):
    for field_no, wire, val in iter_proto_fields(buf):
        if field_no in (10, 12) and wire == 0 and val != 0:
            return True
    return False

def classify_source_metadata(buf):
    hide_list = False
    for field_no, wire, val in iter_proto_fields(buf):
        if field_no in (1, 2) and wire == 2:
            return RAW_PERMANENT_NON_MAIN
        if field_no == 9 and wire == 0 and val == 2:
            return RAW_PERMANENT_NON_MAIN
        if field_no == 3 and wire == 0 and val != 0:
            hide_list = True
    return RAW_HIDDEN_UNTIL_RESUMED if hide_list else RAW_VISIBLE_MAIN

def classify_trajectory_metadata(buf):
    hidden_until_resumed = False
    for field_no, wire, val in iter_proto_fields(buf):
        if field_no == 4 and wire == 2 and agent_script_marks_non_main(val):
            return RAW_PERMANENT_NON_MAIN
        if field_no == 5 and wire == 2:
            try:
                if val.decode("utf-8").strip():
                    return RAW_PERMANENT_NON_MAIN
            except UnicodeDecodeError:
                pass
        if field_no == 12 and wire == 2:
            cls = classify_source_metadata(val)
            if cls == RAW_PERMANENT_NON_MAIN:
                return RAW_PERMANENT_NON_MAIN
            if cls == RAW_HIDDEN_UNTIL_RESUMED:
                hidden_until_resumed = True
        if field_no == 16 and wire == 0 and val != 0:
            return RAW_PERMANENT_NON_MAIN
    return RAW_HIDDEN_UNTIL_RESUMED if hidden_until_resumed else RAW_VISIBLE_MAIN

def classify_raw_summary(raw):
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        return RAW_UNKNOWN
    buf = bytes(raw)
    if not buf or len(buf) > MAX_RAW_SUMMARY_BYTES:
        return RAW_UNKNOWN
    saw_meta = False
    hidden_until_resumed = False
    for field_no, wire, val in iter_proto_fields(buf):
        if field_no == 17 and wire == 2:
            saw_meta = True
            cls = classify_trajectory_metadata(val)
            if cls == RAW_PERMANENT_NON_MAIN:
                return RAW_PERMANENT_NON_MAIN
            if cls == RAW_HIDDEN_UNTIL_RESUMED:
                hidden_until_resumed = True
    if hidden_until_resumed:
        return RAW_HIDDEN_UNTIL_RESUMED
    return RAW_VISIBLE_MAIN if saw_meta else RAW_UNKNOWN

def killed_sql_pred(kil_col):
    return f"(CAST(COALESCE({kil_col}, 0) AS INTEGER) != 0 OR LOWER(TRIM(CAST(COALESCE({kil_col}, '') AS TEXT))) = 'true')"

def open_product_db(product):
    prod_dir, prod_st = safe_descendant(gemini_root, (product,))
    db_path, db_st = safe_descendant(gemini_root, (product, "conversation_summaries.db"))
    if prod_st is None or not stat.S_ISDIR(prod_st.st_mode) or db_st is None or not stat.S_ISREG(db_st.st_mode):
        return None
    has_active_wal_or_shm = False
    for side in ("conversation_summaries.db-wal", "conversation_summaries.db-shm"):
        sp = os.path.join(prod_dir, side)
        if os.path.lexists(sp):
            _, side_st = safe_descendant(gemini_root, (product, side))
            if side_st is None or not stat.S_ISREG(side_st.st_mode):
                return None
            if side.endswith("-shm") or side_st.st_size > 0:
                has_active_wal_or_shm = True
    uri = pathlib.Path(db_path).as_uri() + ("?mode=ro" if has_active_wal_or_shm else "?mode=ro&immutable=1")
    con = sqlite3.connect(uri, uri=True, timeout=0.5)
    try:
        con.execute("PRAGMA query_only = ON")
        exists = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'"
        ).fetchone()
        if not exists:
            con.close()
            return None
        cols = {r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall() if len(r) > 1}
        if "conversation_id" not in cols:
            con.close()
            return None
        return con, cols
    except Exception:
        con.close()
        raise

def scan_product_db(product, con, cols, excluded_ids, vis_map):
    col = lambda name, fb: name if name in cols else fb
    t_col = col("title", "''")
    p_col = col("preview", "''")
    s_col = col("step_count", "0")
    m_col = col("last_modified_time", "''")
    u_col = col("workspace_uris", "''")
    par_col = col("parent_conversation_id", "''")
    dep_col = col("nesting_depth", "0")
    kil_col = col("killed", "0")
    app_col = col("app_data_dir", "''")
    raw_col = col("raw_summary", "NULL")
    is_kil = killed_sql_pred(kil_col)
    if "parent_conversation_id" in cols or "nesting_depth" in cols or "killed" in cols:
        excl_sql = (
            f"SELECT conversation_id FROM conversation_summaries "
            f"WHERE TRIM(COALESCE({par_col}, '')) != '' "
            f"   OR CAST(COALESCE({dep_col}, 0) AS INTEGER) != 0 "
            f"   OR {is_kil} "
            f"ORDER BY {m_col} DESC LIMIT {MAX_EXCLUSION_ROWS}"
        )
        for (ecid,) in con.execute(excl_sql).fetchall():
            ecid_s = to_str(ecid)
            if valid_id(ecid_s):
                excluded_ids.add(ecid_s)
    sql = (
        f"SELECT conversation_id, {t_col}, {p_col}, {s_col}, {m_col}, {u_col}, {app_col}, {raw_col} "
        f"FROM conversation_summaries "
        f"WHERE TRIM(COALESCE({par_col}, '')) = '' "
        f"  AND CAST(COALESCE({dep_col}, 0) AS INTEGER) = 0 "
        f"  AND NOT {is_kil} "
        f"  AND (TRIM(COALESCE({t_col}, '')) != '' OR TRIM(COALESCE({p_col}, '')) != '' OR CAST(COALESCE({s_col}, 0) AS INTEGER) > 0) "
        f"ORDER BY {m_col} DESC LIMIT {MAX_CANDIDATE_ROWS}"
    )
    rows = con.execute(sql).fetchall()
    out = []
    for cid, title, preview, steps, lmt, uris, declared, raw_summary in rows:
        cid = to_str(cid)
        if not valid_id(cid):
            continue
        lmt_str = to_str(lmt)[:128]
        ts_ms = parse_ts_ms(lmt_str)
        raw_cls = classify_raw_summary(raw_summary)
        if raw_cls == RAW_PERMANENT_NON_MAIN:
            excluded_ids.add(cid)
            continue
        observe_visibility(vis_map, cid, raw_cls, ts_ms)
        if raw_cls == RAW_HIDDEN_UNTIL_RESUMED:
            continue
        declared = to_str(declared).strip()
        owner = product if not declared else (declared if declared in PRODUCTS else None)
        if owner is None:
            continue
        on_disk = False
        for ext in (".db", ".pb"):
            _, fst = safe_descendant(gemini_root, (owner, "conversations", cid + ext))
            if fst is not None and stat.S_ISREG(fst.st_mode):
                on_disk = True
                break
        if not on_disk:
            continue
        t = to_str(title).strip() or to_str(preview).strip()
        if not t and to_int(steps) <= 0:
            continue
        out.append((owner, {
            "sessionId": cid,
            "workspaceUris": to_str(uris)[:4096],
            "title": t[:512],
            "lastModifiedTime": lmt_str,
        }))
    return out

def verify_candidates_by_pk(con, cols, cids, excluded_ids, vis_map):
    if not cids:
        return
    col = lambda name, fb: name if name in cols else fb
    m_col = col("last_modified_time", "''")
    par_col = col("parent_conversation_id", "''")
    dep_col = col("nesting_depth", "0")
    kil_col = col("killed", "0")
    raw_col = col("raw_summary", "NULL")
    for i in range(0, len(cids), PK_VERIFY_CHUNK):
        chunk = cids[i : i + PK_VERIFY_CHUNK]
        ph = ",".join("?" for _ in chunk)
        sql = (
            f"SELECT conversation_id, {m_col}, {par_col}, {dep_col}, {kil_col}, {raw_col} "
            f"FROM conversation_summaries WHERE conversation_id IN ({ph})"
        )
        try:
            rows = con.execute(sql, chunk).fetchall()
        except Exception:
            continue
        for cid, lmt, par, dep, kil, raw_summary in rows:
            cid_s = to_str(cid)
            if not valid_id(cid_s):
                continue
            if to_str(par).strip() or to_int(dep) != 0 or to_bool(kil):
                excluded_ids.add(cid_s)
                continue
            raw_cls = classify_raw_summary(raw_summary)
            if raw_cls == RAW_PERMANENT_NON_MAIN:
                excluded_ids.add(cid_s)
                continue
            observe_visibility(vis_map, cid_s, raw_cls, parse_ts_ms(lmt))

def inspect_brain_root_children(product, root_id, excluded_ids):
    sub_dir, sub_st = safe_descendant(gemini_root, (product, "brain", root_id, ".system_generated", "subagents"))
    if sub_st is not None and stat.S_ISDIR(sub_st.st_mode):
        try:
            names = os.listdir(sub_dir)
        except OSError:
            names = []
        accepted = 0
        for name in names[:MAX_RAW_SUBAGENT_DIR_ENTRIES]:
            if accepted >= MAX_SUBAGENT_JSON_PER_ROOT:
                break
            if not name.endswith(".json"):
                continue
            child_id = name[:-5]
            if not valid_id(child_id) or child_id == root_id:
                continue
            _, cst = safe_descendant(gemini_root, (product, "brain", root_id, ".system_generated", "subagents", name))
            if cst is not None and stat.S_ISREG(cst.st_mode):
                accepted += 1
                excluded_ids.add(child_id)
    mem_path, mem_st = safe_descendant(gemini_root, (product, "brain", root_id, ".system_generated", "swarm", "members.json"))
    if mem_st is not None and stat.S_ISREG(mem_st.st_mode) and 0 < mem_st.st_size <= MAX_SWARM_MEMBERS_BYTES:
        try:
            with open(mem_path, "r", encoding="utf-8") as f:
                parsed = json.load(f)
        except Exception:
            parsed = None
        members = parsed.get("members") if isinstance(parsed, dict) else None
        if isinstance(members, dict):
            for m_name, m_val in members.items():
                if not isinstance(m_val, dict):
                    continue
                role = to_str(m_val.get("role")).strip().lower()
                if to_str(m_name).strip().lower() == "coordinator" or role == "coordinator":
                    continue
                wid = to_str(m_val.get("conversation_id")).strip()
                if valid_id(wid) and wid != root_id:
                    excluded_ids.add(wid)

def collect_brain_exclusions(candidates, excluded_ids):
    if not candidates:
        return
    visited = set()
    for _, item in candidates:
        cid = item["sessionId"]
        if cid in excluded_ids:
            continue
        for prod in PRODUCTS:
            key = (prod, cid)
            if key not in visited:
                visited.add(key)
                inspect_brain_root_children(prod, cid, excluded_ids)
    scanned = 0
    for prod in PRODUCTS:
        brain_dir, brain_st = safe_descendant(gemini_root, (prod, "brain"))
        if brain_st is None or not stat.S_ISDIR(brain_st.st_mode):
            continue
        try:
            entries = os.scandir(brain_dir)
        except OSError:
            continue
        with entries:
            for entry in entries:
                scanned += 1
                if scanned > MAX_BRAIN_SCAN:
                    return
                try:
                    if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                        continue
                except OSError:
                    continue
                root_id = entry.name
                key = (prod, root_id)
                if not valid_id(root_id) or key in visited:
                    continue
                visited.add(key)
                inspect_brain_root_children(prod, root_id, excluded_ids)

def unwrap_optional_json_str(val):
    if not isinstance(val, str):
        return ""
    s = val.strip()
    if len(s) >= 2 and s.startswith('"') and s.endswith('"'):
        try:
            dec = json.loads(s)
            if isinstance(dec, str):
                return dec
        except Exception:
            pass
    return s

def decode_json_string_prefix(s, idx, max_chars):
    n = len(s)
    out = []
    count = 0
    esc_map = {'"': '"', "\\": "\\", "/": "/", "n": "\n", "r": "\r", "t": "\t", "b": "\b", "f": "\f"}
    while idx < n:
        ch = s[idx]
        idx += 1
        if ch == '"':
            return "".join(out), idx
        if ch == "\\":
            if idx >= n:
                return "".join(out), None
            esc = s[idx]
            idx += 1
            if esc == "u":
                if idx + 4 > n:
                    return "".join(out), None
                try:
                    decoded = chr(int(s[idx : idx + 4], 16))
                except ValueError:
                    decoded = "\ufffd"
                idx += 4
            else:
                decoded = esc_map.get(esc, esc)
        else:
            decoded = ch
        if count < max_chars:
            out.append(decoded)
            count += 1
    return "".join(out), None

def scan_truncated_top_level_step0(line):
    s = line.lstrip()
    if not s.startswith("{"):
        return None
    n = len(s)
    idx = 1
    depth = 1
    expecting_key = True
    step_index = None
    step_type = None
    source = None
    content_prefix = None
    while idx < n:
        ch = s[idx]
        if ch in " \t\r\n":
            idx += 1
            continue
        if depth == 1 and expecting_key:
            if ch == "}":
                break
            if ch == ",":
                idx += 1
                continue
            if ch != '"':
                return None
            key, after_key = decode_json_string_prefix(s, idx + 1, 64)
            if after_key is None:
                break
            idx = after_key
            while idx < n and s[idx] in " \t\r\n":
                idx += 1
            if idx >= n or s[idx] != ":":
                return None
            idx += 1
            while idx < n and s[idx] in " \t\r\n":
                idx += 1
            if idx >= n:
                break
            if key == "step_index":
                start = idx
                while idx < n and (s[idx].isdigit() or s[idx] == "-"):
                    idx += 1
                try:
                    parsed_step = int(s[start:idx])
                except ValueError:
                    return False
                if parsed_step != 0:
                    return False
                step_index = 0
                expecting_key = True
                continue
            if key in ("type", "source", "content") and s[idx] == '"':
                val_prefix, closed_at = decode_json_string_prefix(s, idx + 1, 160)
                if key == "content" and val_prefix.startswith('"'):
                    unwrapped, _ = decode_json_string_prefix(val_prefix, 1, 160)
                    if unwrapped:
                        val_prefix = unwrapped
                if key == "type":
                    step_type = val_prefix
                elif key == "source":
                    source = val_prefix
                else:
                    content_prefix = val_prefix
                if closed_at is None:
                    break
                idx = closed_at
                expecting_key = True
                continue
            expecting_key = False
            continue
        if ch == '"':
            _, closed_at = decode_json_string_prefix(s, idx + 1, 0)
            if closed_at is None:
                break
            idx = closed_at
        elif ch in "{[":
            depth += 1
            idx += 1
        elif ch in "}]":
            depth = max(0, depth - 1)
            idx += 1
            if depth == 0:
                break
        elif ch == "," and depth == 1:
            expecting_key = True
            idx += 1
        else:
            idx += 1
    if (0 if step_index is None else step_index) != 0:
        return False
    is_sys = (
        step_type == "SYSTEM_MESSAGE"
        or source == "SYSTEM"
        or (content_prefix is not None and content_prefix.lstrip().startswith(SYSTEM_DISPATCH_PREFIX))
    )
    if is_sys:
        return True
    if step_type is not None or source is not None or content_prefix is not None:
        return False
    return None

def classify_first_transcript_line(path):
    try:
        with open(path, "rb") as f:
            buf = f.read(MAX_STEP0_PREFIX_BYTES)
    except OSError:
        return None
    if not buf:
        return None
    text = buf.decode("utf-8", errors="replace")
    first_line = ""
    for raw_line in text.splitlines():
        stripped = raw_line.lstrip("\ufeff").strip()
        if stripped:
            first_line = stripped
            break
    if not first_line:
        return None
    try:
        rec = json.loads(first_line)
    except Exception:
        rec = None
    if isinstance(rec, dict):
        step_idx = rec.get("step_index", 0)
        if step_idx is None:
            step_idx = 0
        if isinstance(step_idx, bool) or not isinstance(step_idx, int):
            return False
        if step_idx != 0:
            return False
        if rec.get("type") == "SYSTEM_MESSAGE" or rec.get("source") == "SYSTEM":
            return True
        content = unwrap_optional_json_str(rec.get("content"))
        return content.lstrip().startswith(SYSTEM_DISPATCH_PREFIX)
    elif rec is not None:
        return None
    return scan_truncated_top_level_step0(first_line)

def transcript_starts_with_system_dispatch(owner, cid):
    ordered = (owner,) + tuple(p for p in PRODUCTS if p != owner)
    for prod in ordered:
        for fname in ("transcript_full.jsonl", "transcript.jsonl"):
            path, fst = safe_descendant(gemini_root, (prod, "brain", cid, ".system_generated", "logs", fname))
            if fst is not None and stat.S_ISREG(fst.st_mode) and fst.st_size > 0:
                res = classify_first_transcript_line(path)
                if res is not None:
                    return res
    return False

excluded_ids = set()
vis_map = {}
candidates, errors, opened_dbs = [], [], []
try:
    for product in PRODUCTS:
        try:
            opened = open_product_db(product)
            if opened is None:
                continue
            con, cols = opened
            try:
                found = scan_product_db(product, con, cols, excluded_ids, vis_map)
            except Exception:
                con.close()
                raise
            candidates.extend(found)
            opened_dbs.append((con, cols))
        except Exception as exc:
            errors.append(product + "：" + str(exc)[:200])
    if len(opened_dbs) > 1 and candidates:
        unique_cids = sorted({item["sessionId"] for _, item in candidates if item["sessionId"] not in excluded_ids})
        for con, cols in opened_dbs:
            verify_candidates_by_pk(con, cols, unique_cids, excluded_ids, vis_map)
finally:
    for con, _ in opened_dbs:
        try:
            con.close()
        except Exception:
            pass

for cid, timeline in vis_map.items():
    if is_currently_hidden(timeline):
        excluded_ids.add(cid)

collect_brain_exclusions(candidates, excluded_ids)
step0_cache = {}
sessions = []
for owner, item in candidates:
    cid = item["sessionId"]
    if cid in excluded_ids:
        continue
    cache_key = (owner, cid)
    if cache_key not in step0_cache:
        step0_cache[cache_key] = transcript_starts_with_system_dispatch(owner, cid)
    if step0_cache[cache_key]:
        excluded_ids.add(cid)
        continue
    sessions.append(item)

print(json.dumps({"sessions": sessions, "errors": errors}, ensure_ascii=False))
