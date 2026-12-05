"""WSL 内只读发现 Antigravity 会话（由 local_store.rs 的 discover_wsl_sessions 经 python3 执行）。

用户要求（AGY-002）：CLI、桌面 App、IDE 三个产品目录的会话都要被发现；归属规则必须与本机 Rust 实现
`local_store::discover_local_sessions` 一致，两处共用夹具 `scripts/fixtures/agy-discovery/cases.json`，
测试见 `scripts/agy-discovery.test.py`。只读：不启动 agy、不触碰凭据或网络；单个产品目录失败只记入 errors。
输出：{"sessions": [...], "errors": [...]}，同一会话可能因跨库副本重复出现，由 Rust 端统一去重。
"""
import json, os, pathlib, re, sqlite3

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
home = os.path.expanduser("~")
gemini_root = os.path.realpath(os.path.join(home, ".gemini"))

def safe_inside(base, target):
    if os.path.islink(target):
        return False
    real = os.path.realpath(target)
    return real == base or real.startswith(base + os.sep)

def to_str(v):
    if v is None or isinstance(v, (bytes, bytearray)):
        return ""
    return v if isinstance(v, str) else str(v)

def to_int(v):
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str):
        try:
            return int(v.strip())
        except ValueError:
            return 0
    return 0

def read_product(product):
    prod_dir = os.path.join(gemini_root, product)
    db_path = os.path.join(prod_dir, "conversation_summaries.db")
    if not (safe_inside(gemini_root, prod_dir) and os.path.isdir(prod_dir)
            and safe_inside(gemini_root, db_path) and os.path.isfile(db_path)):
        return []
    has_active_wal_or_shm = False
    for side in ("conversation_summaries.db-wal", "conversation_summaries.db-shm"):
        sp = os.path.join(prod_dir, side)
        if os.path.lexists(sp):
            if not (safe_inside(gemini_root, sp) and os.path.isfile(sp)):
                return []
            if side.endswith("-shm") or os.path.getsize(sp) > 0:
                has_active_wal_or_shm = True
    uri = pathlib.Path(db_path).as_uri() + ("?mode=ro" if has_active_wal_or_shm else "?mode=ro&immutable=1")
    con = sqlite3.connect(uri, uri=True, timeout=0.5)
    try:
        con.execute("PRAGMA query_only = ON")
        exists = con.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'"
        ).fetchone()
        if not exists:
            return []
        cols = {r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall() if len(r) > 1}
        if "conversation_id" not in cols:
            return []
        col = lambda name, fb: name if name in cols else fb
        t_col = col("title", "''")
        p_col = col("preview", "''")
        s_col = col("step_count", "0")
        m_col = col("last_modified_time", "''")
        u_col = col("workspace_uris", "''")
        par_col = col("parent_conversation_id", "''")
        dep_col = col("nesting_depth", "0")
        app_col = col("app_data_dir", "''")
        sql = (
            f"SELECT conversation_id, {t_col}, {p_col}, {s_col}, {m_col}, {u_col}, {app_col} "
            f"FROM conversation_summaries "
            f"WHERE COALESCE({par_col}, '') = '' "
            f"  AND COALESCE({dep_col}, 0) = 0 "
            f"  AND (TRIM(COALESCE({t_col}, '')) != '' OR TRIM(COALESCE({p_col}, '')) != '' OR COALESCE({s_col}, 0) > 0) "
            f"ORDER BY {m_col} DESC LIMIT 2000"
        )
        rows = con.execute(sql).fetchall()
    finally:
        con.close()
    out = []
    for cid, title, preview, steps, lmt, uris, declared in rows:
        cid = to_str(cid)
        if not ID_RE.match(cid):
            continue
        declared = to_str(declared).strip()
        owner = product if not declared else (declared if declared in PRODUCTS else None)
        if owner is None:
            continue
        conv_dir = os.path.join(gemini_root, owner, "conversations")
        on_disk = False
        for ext in (".db", ".pb"):
            fp = os.path.join(conv_dir, cid + ext)
            if os.path.lexists(fp) and safe_inside(conv_dir, fp) and os.path.isfile(fp):
                on_disk = True
                break
        if not on_disk:
            continue
        t = to_str(title).strip() or to_str(preview).strip()
        if not t and to_int(steps) <= 0:
            continue
        out.append({
            "sessionId": cid,
            "workspaceUris": to_str(uris)[:4096],
            "title": t[:512],
            "lastModifiedTime": to_str(lmt)[:128],
        })
    return out

sessions, errors = [], []
for product in PRODUCTS:
    try:
        sessions.extend(read_product(product))
    except Exception as exc:
        errors.append(product + "：" + str(exc)[:200])
print(json.dumps({"sessions": sessions, "errors": errors}, ensure_ascii=False))
