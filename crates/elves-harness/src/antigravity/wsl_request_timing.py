"""WSL 内纯只读提取 Antigravity 单会话模型请求计时（由 request_timing.rs 经无窗口 python3 执行）。

背景（2026-12-09）：
- Windows 宿主机经 9P（`\\\\wsl.localhost\\...`）无法安全持有 WSL 内活跃 WAL SQLite 库的读锁；
- 本脚本在目标 WSL 发行版与用户内以原生 Linux 路径只读打开 `~/.gemini/<dir>/conversations/<id>.db`，
  仅解码 `steps` / `gen_metadata` 中用于计速与平均首字的计时与核对字段，不读取或输出任何正文、提示词、工具参数或凭据。

输入（stdin JSON）：
  {"dir": "antigravity-cli", "id": "<native_id>", "witnesses": [[step, output, at_ms], ...], "hints": [gen_idx, ...], "cached_fps": {"<step>": "<fp>", ...}}

输出（stdout JSON）：
  {"paired": [[step, output, total_us, first_us, gen_idx], ...], "ineligible": [[step, gen_idx], ...], "reused": [step, ...], "fingerprints": {"<step>": "<fp>", ...}, "truncated": false}
  或 null（不可读/一致性不满足）
"""
import hashlib, json, os, pathlib, re, sqlite3, stat, sys

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
PRODUCTS = ("antigravity-cli", "antigravity", "antigravity-ide")
MAX_U64 = (1 << 64) - 1
MAX_GEN_BYTES = 32 * 1024 * 1024


def fail():
    print("null")
    sys.exit(0)


def safe_inside(base, target):
    if os.path.islink(target):
        return False
    real = os.path.realpath(target)
    return real == base or real.startswith(base + os.sep)


def inspect_db(gemini_root, product, cid):
    prod_dir = os.path.join(gemini_root, product)
    conv_dir = os.path.join(prod_dir, "conversations")
    name = cid + ".db"
    db_path = os.path.join(conv_dir, name)
    for cur, want_dir in ((prod_dir, True), (conv_dir, True), (db_path, False)):
        try:
            st = os.lstat(cur)
        except OSError:
            return None
        if stat.S_ISLNK(st.st_mode) or not safe_inside(gemini_root, cur):
            return None
        if want_dir and not stat.S_ISDIR(st.st_mode):
            return None
        if not want_dir and not stat.S_ISREG(st.st_mode):
            return None
        if not want_dir:
            db_stat = st

    sidecars = [False, False, False]
    for i, suffix in enumerate(("-wal", "-shm", "-journal")):
        sp = os.path.join(conv_dir, name + suffix)
        try:
            st = os.lstat(sp)
        except FileNotFoundError:
            continue
        except OSError:
            return None
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or not safe_inside(gemini_root, sp):
            return None
        sidecars[i] = True

    wal, shm, journal = sidecars
    if wal != shm or (wal and journal):
        return None

    try:
        with open(db_path, "rb") as fh:
            header = fh.read(20)
    except OSError:
        return None
    if len(header) < 20 or header[:16] != b"SQLite format 3\0":
        return None

    ver = (header[18], header[19])
    if ver == (1, 1) and not wal and not journal:
        immutable = False
    elif ver == (2, 2) and wal and not journal:
        immutable = False
    elif ver == (2, 2) and not wal and not journal:
        immutable = True
    else:
        return None

    stamp = None if wal else (db_stat.st_size, db_stat.st_mtime_ns)
    return db_path, wal, immutable, stamp


def read_varint(buf, pos):
    shift = 0
    val = 0
    n = len(buf)
    while pos < n:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint overflow")
    raise ValueError("truncated varint")


def iter_fields(buf):
    pos = 0
    n = len(buf)
    while pos < n:
        key, pos = read_varint(buf, pos)
        tag = key >> 3
        wt = key & 7
        if tag == 0:
            raise ValueError("invalid tag")
        if wt == 0:
            val, pos = read_varint(buf, pos)
            yield tag, wt, val
        elif wt == 1:
            if pos + 8 > n:
                raise ValueError("truncated fixed64")
            yield tag, wt, buf[pos:pos + 8]
            pos += 8
        elif wt == 2:
            ln, pos = read_varint(buf, pos)
            if pos + ln > n:
                raise ValueError("truncated length-delimited")
            yield tag, wt, buf[pos:pos + ln]
            pos += ln
        elif wt == 5:
            if pos + 4 > n:
                raise ValueError("truncated fixed32")
            yield tag, wt, buf[pos:pos + 4]
            pos += 4
        else:
            raise ValueError("unsupported wire type")


def to_i64(v):
    v &= MAX_U64
    return v - (1 << 64) if v >= (1 << 63) else v


def to_i32(v):
    v &= 0xFFFFFFFF
    return v - (1 << 32) if v >= (1 << 31) else v


def decode_time(buf, prev=None):
    sec, nanos = prev if prev is not None else (0, 0)
    for tag, wt, val in iter_fields(buf):
        if tag == 1 and wt == 0:
            sec = to_i64(val)
        elif tag == 2 and wt == 0:
            nanos = to_i32(val)
    return sec, nanos


def time_micros(t):
    if t is None:
        return None
    sec, nanos = t
    if sec < 0 or not (0 <= nanos < 1_000_000_000):
        return None
    us = sec * 1_000_000 + nanos // 1000
    return us if us <= MAX_U64 else None


def decode_usage(buf, prev=None):
    out, msg, resp = prev if prev is not None else (None, "", "")
    for tag, wt, val in iter_fields(buf):
        if tag == 3 and wt == 0:
            out = val & MAX_U64
        elif tag == 7 and wt == 2:
            msg = val.decode("utf-8")
        elif tag == 11 and wt == 2:
            resp = val.decode("utf-8")
    return out, msg, resp


def decode_step(buf):
    created = finished = usage = None
    execution = ""
    for tag, wt, val in iter_fields(buf):
        if tag == 1 and wt == 2:
            created = decode_time(val, created)
        elif tag == 7 and wt == 2:
            finished = decode_time(val, finished)
        elif tag == 9 and wt == 2:
            usage = decode_usage(val, usage)
        elif tag == 12 and wt == 2:
            execution = val.decode("utf-8")
    return created, finished, usage, execution


def decode_attempt(buf):
    err = ""
    reason = 0
    for tag, wt, val in iter_fields(buf):
        if tag == 3 and wt == 2:
            err = val.decode("utf-8")
        elif tag == 5 and wt == 0:
            reason = to_i32(val)
    return err, reason


def decode_chat(buf, prev=None):
    usage, first, stream, retries, attempts = prev if prev is not None else (None, None, None, 0, [])
    for tag, wt, val in iter_fields(buf):
        if tag == 4 and wt == 2:
            usage = decode_usage(val, usage)
        elif tag == 11 and wt == 2:
            first = decode_time(val, first)
        elif tag == 12 and wt == 2:
            stream = decode_time(val, stream)
        elif tag == 14 and wt == 0:
            retries = val & 0xFFFFFFFF
        elif tag == 17 and wt == 2:
            attempts.append(decode_attempt(val))
    return usage, first, stream, retries, attempts


def decode_generation(buf):
    chat = None
    indices = []
    execution = ""
    error = ""
    injected = False
    for tag, wt, val in iter_fields(buf):
        if tag == 1 and wt == 2:
            chat = decode_chat(val, chat)
        elif tag == 2 and wt == 0:
            indices.append(val & 0xFFFFFFFF)
        elif tag == 2 and wt == 2:
            p = 0
            while p < len(val):
                v, p = read_varint(val, p)
                indices.append(v & 0xFFFFFFFF)
        elif tag == 4 and wt == 2:
            execution = val.decode("utf-8")
        elif tag == 5 and wt == 2:
            error = val.decode("utf-8")
        elif tag == 7 and wt == 2:
            injected = True
    return chat, indices, execution, error, injected


def step_fingerprint(execution, msg, resp, out, c_us, f_us):
    raw = f"{execution}\0{msg}\0{resp}\0{out}\0{c_us}\0{f_us}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def paired_generation(data, keys):
    try:
        chat, indices, execution, error, injected = decode_generation(data)
    except Exception:
        return None
    matched = None
    for idx in indices:
        if idx in keys:
            if matched is not None:
                return None
            matched = idx
    if matched is None:
        return None
    k_exec, k_msg, k_resp, k_out = keys[matched]
    if execution != k_exec:
        return None
    if error or injected:
        return ("ineligible", matched)
    if chat is None:
        return None
    usage, first, stream, retries, attempts = chat
    if usage is None:
        return None
    u_out, u_msg, u_resp = usage
    if u_resp != k_resp or u_msg != k_msg or u_out != k_out:
        return None
    if retries != 0 or len(attempts) > 1 or any(a_err or a_reason != 0 for a_err, a_reason in attempts):
        return ("ineligible", matched)
    first_us = time_micros(first)
    stream_us = time_micros(stream)
    if first_us is None or stream_us is None:
        return ("ineligible", matched)
    total_us = first_us + stream_us
    if total_us <= 0 or total_us > MAX_U64:
        return ("ineligible", matched)
    return ("paired", matched, k_out, total_us, first_us, k_resp)


def main():
    try:
        req = json.loads(sys.stdin.read(512 * 1024))
    except Exception:
        fail()
    if not isinstance(req, dict):
        fail()
    product = req.get("dir")
    cid = req.get("id")
    raw_witnesses = req.get("witnesses")
    raw_hints = req.get("hints") or []
    if (
        product not in PRODUCTS
        or not isinstance(cid, str)
        or not ID_RE.match(cid)
        or not isinstance(raw_witnesses, list)
        or not raw_witnesses
        or len(raw_witnesses) > 4096
    ):
        fail()

    wanted = {}
    for item in raw_witnesses:
        if (
            not isinstance(item, list)
            or len(item) != 3
            or not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in item)
        ):
            fail()
        wanted[item[0]] = (item[1], item[2])

    hints = []
    if isinstance(raw_hints, list):
        for h in raw_hints[:4096]:
            if isinstance(h, int) and not isinstance(h, bool):
                hints.append(h)

    raw_cached_fps = req.get("cached_fps")
    cached_fps = {}
    if isinstance(raw_cached_fps, dict) and len(raw_cached_fps) <= 4096:
        for k, v in raw_cached_fps.items():
            if isinstance(k, str) and k.isdigit() and isinstance(v, str) and len(v) == 16:
                cached_fps[int(k)] = v

    raw_cached_ineligible = req.get("cached_ineligible")
    cached_ineligible = set()
    if isinstance(raw_cached_ineligible, list):
        for s in raw_cached_ineligible[:4096]:
            if isinstance(s, int) and not isinstance(s, bool) and s >= 0:
                cached_ineligible.add(s)

    home = os.path.expanduser("~")
    gemini_root = os.path.realpath(os.path.join(home, ".gemini"))
    state = inspect_db(gemini_root, product, cid)
    if state is None:
        fail()
    db_path, wal, immutable, stamp = state
    uri = pathlib.Path(db_path).as_uri() + ("?mode=ro&immutable=1" if immutable else "?mode=ro")

    con = None
    try:
        con = sqlite3.connect(uri, uri=True, timeout=0.0, isolation_level=None)
        # 活跃 WAL 只读快照允许短暂等待 100ms 跨过 agy 检查点表头锁，避免瞬时 SQLITE_BUSY 误闪隐速度；非 WAL 维持 0ms 不阻塞。
        con.execute("PRAGMA busy_timeout = 100" if wal else "PRAGMA busy_timeout = 0")
        con.execute("PRAGMA query_only = ON")
        if wal:
            con.execute("BEGIN DEFERRED")
        ver_row = con.execute("PRAGMA data_version").fetchone()
        if not ver_row:
            fail()
        before_ver = ver_row[0]
        meta_row = con.execute("SELECT cascade_id FROM trajectory_meta").fetchone()
        if not meta_row or meta_row[0] != cid:
            fail()

        keys = {}
        reused_steps = []
        seen_resp = set()
        fingerprints = {}
        for idx, (w_out, w_at) in sorted(wanted.items()):
            # agy 会对超出活跃窗口的早期步骤做滑动归档（status 3 -> 5），metadata 与 gen_metadata 均完整保留；
            # witnesses 已在转录层过滤为 DONE，此处纳入 status IN (3, 5) 避免长会话历史轮持续漏算，仍排除取消(6)/错误(7)。
            row = con.execute(
                "SELECT metadata FROM steps WHERE idx=? AND step_type=15 AND status IN (3, 5) AND length(metadata)<=65536",
                (idx,),
            ).fetchone()
            if not row or not isinstance(row[0], (bytes, bytearray)):
                continue
            try:
                created, finished, usage, execution = decode_step(bytes(row[0]))
            except Exception:
                continue
            if usage is None:
                continue
            c_us = time_micros(created)
            f_us = time_micros(finished)
            u_out, u_msg, u_resp = usage
            if (
                c_us is None
                or f_us is None
                or u_out != w_out
                or c_us // 1_000_000 != w_at // 1000
                or f_us <= c_us
            ):
                continue
            if any((not v or len(v.encode("utf-8")) > 512) for v in (u_resp, u_msg, execution)):
                continue
            fp = step_fingerprint(execution, u_msg, u_resp, w_out, c_us, f_us)
            fingerprints[str(idx)] = fp
            # 历史已解析步的 steps 元数据指纹未变化时直接复用上次 gen_metadata 结论，
            # 避免每 2 秒用 Python 重解码全部历史大 BLOB 引发 4 秒超时。
            if cached_fps.get(idx) == fp:
                # 与 Rust 侧 read_paired_with_state 保持一致：仅对已配对（paired）复用步检查 response 唯一性，
                # 跳过历史已确认不合资格（ineligible）的重试/错误步，避免冷热轮询判重口径不一致。
                if idx not in cached_ineligible:
                    if u_resp in seen_resp:
                        fail()
                    seen_resp.add(u_resp)
                reused_steps.append(idx)
                continue
            keys[idx] = (execution, u_msg, u_resp, w_out)

        paired = {}
        ineligible = {}
        checked = set()
        for gidx in hints:
            if not keys or len(paired) + len(ineligible) == len(keys):
                break
            if gidx in checked:
                continue
            checked.add(gidx)
            row = con.execute(
                "SELECT data FROM gen_metadata WHERE idx=? AND length(data)<=8388608",
                (gidx,),
            ).fetchone()
            if row and isinstance(row[0], (bytes, bytearray)):
                hit = paired_generation(bytes(row[0]), keys)
                if hit is not None:
                    if hit[0] == "paired":
                        _, matched, out, total_us, first_us, resp = hit
                        ineligible.pop(matched, None)
                        paired[matched] = (out, total_us, first_us, gidx, resp)
                    elif hit[1] not in paired:
                        ineligible[hit[1]] = gidx

        truncated = False
        if len(paired) + len(ineligible) < len(keys):
            rows = con.execute(
                "SELECT idx FROM gen_metadata WHERE length(data)<=8388608 ORDER BY idx DESC LIMIT 8192"
            ).fetchall()
            total_bytes = 0
            for (gidx,) in rows:
                if gidx in checked:
                    continue
                row = con.execute(
                    "SELECT data FROM gen_metadata WHERE idx=? AND length(data)<=8388608",
                    (gidx,),
                ).fetchone()
                if not row or not isinstance(row[0], (bytes, bytearray)):
                    continue
                blob = bytes(row[0])
                total_bytes += len(blob)
                if total_bytes > MAX_GEN_BYTES:
                    truncated = True
                    break
                hit = paired_generation(blob, keys)
                if hit is not None:
                    if hit[0] == "paired":
                        _, matched, out, total_us, first_us, resp = hit
                        ineligible.pop(matched, None)
                        paired[matched] = (out, total_us, first_us, gidx, resp)
                    elif hit[1] not in paired:
                        ineligible[hit[1]] = gidx
                if len(paired) + len(ineligible) == len(keys):
                    break

        if not wal:
            after_row = con.execute("PRAGMA data_version").fetchone()
            after_state = inspect_db(gemini_root, product, cid)
            if not after_row or after_row[0] != before_ver or after_state != state:
                fail()

        out_list = []
        for idx in sorted(paired):
            out, total_us, first_us, gidx, resp = paired[idx]
            if resp in seen_resp:
                fail()
            seen_resp.add(resp)
            out_list.append([idx, out, total_us, first_us, gidx])

        ineligible_list = [[idx, ineligible[idx]] for idx in sorted(ineligible)]

        print(json.dumps({
            "paired": out_list,
            "ineligible": ineligible_list,
            "reused": reused_steps,
            "fingerprints": fingerprints,
            "truncated": truncated,
        }, separators=(",", ":")))
    except Exception:
        fail()
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
