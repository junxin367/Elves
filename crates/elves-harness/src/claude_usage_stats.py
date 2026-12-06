"""按需统计当前 WSL 的 Claude 原生日志；只缓存消息身份及数字，不缓存正文或凭据。"""
import datetime
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

SAFE_INTEGER = 9007199254740991
MAX_LINE = 32 * 1024 * 1024


def number(value):
    return type(value) in (int, float) and 0 <= value <= SAFE_INTEGER and math.isfinite(value)


def timestamp(value):
    if number(value):
        return int(value * 1000 if value < 1e12 else value)
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    # 兼容 Python < 3.11（如 Ubuntu 20.04/22.04）：支持小写 z 与任意 1~9 位小数秒。
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    text = re.sub(
        r"\.(\d+)(?=(?:[+-]\d{2}:?\d{2})?$)",
        lambda m: "." + (m.group(1)[:6]).ljust(6, "0"),
        text,
    )
    try:
        parsed = datetime.datetime.fromisoformat(text)
        return int(parsed.timestamp() * 1000) if parsed.tzinfo else None
    except (ValueError, OverflowError):
        return None


def event(row):
    if (not isinstance(row, dict) or row.get("type") != "assistant"
            or row.get("isApiErrorMessage") is True or row.get("isUnmetered") is True):
        return None
    message = row.get("message")
    if not isinstance(message, dict) or message.get("model") == "<synthetic>":
        return None
    usage, model = message.get("usage"), message.get("model")
    at = timestamp(row.get("timestamp"))
    message_id = message.get("id")
    if isinstance(message_id, str) and not message_id:
        message_id = None
    request_id = row.get("requestId") or row.get("requestRef")
    if isinstance(request_id, str) and not request_id:
        request_id = None
    if isinstance(message_id, str) and message_id.startswith(("msg_", "resp_", "chatcmpl-")):
        identity = message_id
    elif isinstance(request_id, str) and (message_id is None or isinstance(message_id, str)):
        identity = json.dumps([message_id, request_id], separators=(",", ":"))
    elif isinstance(message_id, str):
        # 兼容网关/代理返回的非标准 message.id：同消息拆分多块共用 message.id，不退回行 uuid 导致翻倍计账。
        identity = message_id
    else:
        identity = row.get("uuid")
    if (not isinstance(usage, dict) or not isinstance(model, str) or not model
            or len(model) > 256 or not isinstance(identity, str) or not identity or at is None):
        return None
    iterations = usage.get("iterations")
    # 官方 iterations 含计费用量（包括压缩、fallback 与 advisor）；存在时不再累加顶层，避免漏算或重复计算。
    raw_parts = iterations if isinstance(iterations, list) and iterations else [usage]
    parts = []
    for part in raw_parts:
        if not isinstance(part, dict):
            return {"id": identity, "at": at, "invalid": True}
        ptype = part.get("type")
        if ptype is not None and not isinstance(ptype, str):
            return {"id": identity, "at": at, "invalid": True}
        if ptype is not None and ptype not in ("message", "fallback_message", "compaction", "advisor_message"):
            continue
        # 缺失的用量不能冒充真实 0；原生最终记录到达后会接替这条不完整记录。
        if "input_tokens" not in part or "output_tokens" not in part:
            return {"id": identity, "at": at, "invalid": True}
        inp, out = part.get("input_tokens"), part.get("output_tokens")
        read = part.get("cache_read_input_tokens")
        create_total = part.get("cache_creation_input_tokens")
        if read is None:
            read = 0
        if create_total is None:
            create_total = 0
        counts = [inp, out, read, create_total]
        if not all(type(value) is int and number(value) for value in counts):
            return {"id": identity, "at": at, "invalid": True}
        raw_creation = part.get("cache_creation")
        if raw_creation is None:
            creation = {}
        elif isinstance(raw_creation, dict):
            creation = raw_creation
        else:
            return {"id": identity, "at": at, "invalid": True}
        hour_raw = creation.get("ephemeral_1h_input_tokens")
        hour = 0 if hour_raw is None else hour_raw
        five_raw = creation.get("ephemeral_5m_input_tokens")
        if (type(hour) is not int or not number(hour) or hour > counts[3]
                or five_raw is not None
                and (type(five_raw) is not int or not number(five_raw) or five_raw != counts[3] - hour)):
            return {"id": identity, "at": at, "invalid": True}
        part_model = part.get("model") or model
        if not isinstance(part_model, str) or len(part_model) > 256 or sum(counts) > SAFE_INTEGER:
            return {"id": identity, "at": at, "invalid": True}
        parts.append({"model": part_model, "input": counts[0], "output": counts[1],
                      "read": counts[2], "write": counts[3] - hour, "hour": hour,
                      "context": counts[0] + counts[2] + counts[3], "tokens": sum(counts),
                      "tier": part.get("service_tier", usage.get("service_tier", "standard")),
                      "speed": part.get("speed", usage.get("speed")),
                      "geo": part.get("inference_geo", usage.get("inference_geo"))})
    if not parts:
        return None
    # thinkingTokens 已包含在 output_tokens，不能重复累计。
    return {"id": identity, "at": at, "parts": parts, "tokens": sum(part["tokens"] for part in parts)}


def _strip_bedrock_and_latest(name):
    cur = re.sub(r"^(?:(?:us|eu|apac|global)\.)?anthropic\.", "", name)
    cur = re.sub(r"-v\d+:\d+$", "", cur)
    # 仅限 Claude 模型剥离 -latest，避免误剥 chatgpt-4o-latest 等不同定价模型。
    if cur.startswith("claude-"):
        cur = re.sub(r"-latest$", "", cur)
    return cur


def _claude_canonical_variants(name):
    variants = []
    seen = set()

    def add(item):
        if item and item not in seen:
            seen.add(item)
            variants.append(item)

    add(name)
    cur = _strip_bedrock_and_latest(name)
    add(cur)
    # 兼容双向交换（claude-4-5-sonnet <-> claude-sonnet-4-5、claude-3-5-sonnet <-> claude-sonnet-3-5）、
    # 无连字符（claude-opus4-6 -> claude-opus-4-6）与主版本补零（claude-sonnet-4 <-> claude-sonnet-4-0），
    # 并支持 Kimi 短名（k3 -> kimi-k3），与 public_prices.rs::lookup 严格对齐。
    for base in list(variants):
        swapped_a = re.sub(r"^claude-(\d+(?:[.-]\d+)?)-(opus|sonnet|haiku)(.*)$", r"claude-\2-\1\3", base)
        swapped_b = re.sub(r"^claude-(opus|sonnet|haiku)-(\d+(?:[.-]\d+)?)(.*)$", r"claude-\2-\1\3", base)
        spaced = re.sub(r"^claude-(opus|sonnet|haiku)(\d)", r"claude-\1-\2", base)
        add(swapped_a)
        add(swapped_b)
        add(spaced)
    for item in list(variants):
        m = re.fullmatch(r"(claude-(?:opus|sonnet|haiku)-)(\d+)", item)
        if m:
            add(m.group(1) + m.group(2) + "-0")
        m0 = re.fullmatch(r"(claude-(?:opus|sonnet|haiku)-)(\d+)-0", item)
        if m0:
            add(m0.group(1) + m0.group(2))
        if re.match(r"^k\d", item):
            add("kimi-" + item)
    return variants


def _official_prefixed(variant):
    out = []
    if "/" in variant:
        return out
    if variant.startswith("claude-"):
        out.append("anthropic/" + variant)
    elif variant.startswith(("gpt-", "chatgpt-", "o1", "o3", "o4")):
        out.append("openai/" + variant)
    elif variant.startswith("gemini-"):
        out.extend(["google/" + variant, "gemini/" + variant])
    elif variant.startswith("deepseek-"):
        out.append("deepseek/" + variant)
    elif variant.startswith(("kimi-", "moonshot-")) or re.match(r"^k\d", variant):
        out.extend(["moonshot/" + variant, "moonshotai/" + variant])
    elif variant.startswith("glm-"):
        out.extend(["zai/" + variant, "zhipuai/" + variant])
    return out


def _price_candidates(model):
    raw = model.strip()
    if not raw:
        return []
    lower = raw.lower()
    ordered = []
    seen = set()

    def push(name):
        if name and name not in seen:
            seen.add(name)
            ordered.append(name)

    def push_with_forms(name):
        for base in (name, re.sub(r"-\d{8}$", "", name)):
            push(base)
            dotted = re.sub(r"(?<=\d)-(?=\d{1,2}(?:$|-))", ".", base, count=1)
            dashed = re.sub(r"(?<=\d)\.(?=\d)", "-", base, count=1)
            for variant in (base, dotted, dashed):
                push(variant)
                for prefixed in _official_prefixed(variant):
                    push(prefixed)

    # 第一轮：精确键与官方前缀互查（不剥变体后缀，避免 anthropic/claude-*-thinking 跳过精确变体价）。
    round1 = [raw, lower]
    for prefix in ("anthropic/", "openai/", "google/", "gemini/", "deepseek/", "moonshot/", "moonshotai/", "zai/", "zhipuai/"):
        if lower.startswith(prefix):
            round1.append(lower[len(prefix):])
    for item in round1:
        push_with_forms(item)

    # 第二轮：先剥离路由前缀、Bedrock、变体后缀（[1m]/思考深度）与 -YYYYMMDD 日期后缀，
    # 再对规范基础名执行 4 <-> 4-0 / 双向家族-版本交换与 Kimi 短名展开，对齐 public_prices.rs::lookup。
    round2_roots = list(round1)
    tail = lower
    while "/" in tail:
        tail = tail.split("/", 1)[1]
        if tail:
            round2_roots.append(tail)
    variant_re = re.compile(
        r"(?:\[1m\]|\((?:thinking|think|high|medium|low|minimal|xhigh|max|none|off|disabled|auto|adaptive|\d+)\)"
        r"|[-:](?:thinking|think|high|medium|low|minimal|xhigh|max|none))$"
    )
    for item in round2_roots:
        cur = _strip_bedrock_and_latest(item)
        while cur:
            for base in (cur, re.sub(r"-\d{8}$", "", cur)):
                for canonical in _claude_canonical_variants(base):
                    push_with_forms(canonical)
            stripped = variant_re.sub("", cur)
            # 剥离 [1m] / -thinking 后可能露出 Bedrock `-v1:0` 或 `-latest` 尾缀，须再次规范剥离。
            next_cur = _strip_bedrock_and_latest(stripped) if stripped else ""
            if not next_cur or next_cur == cur:
                break
            cur = next_cur
    return ordered


def price_row(models, model):
    for key in _price_candidates(model):
        row = models.get(key)
        if isinstance(row, dict):
            return row
    return None


def estimate_part(item, models):
    if item["tokens"] == 0:
        return 0.0
    row = price_row(models, item["model"])
    if row is None:
        return None
    tier = item.get("tier")
    if tier is not None and not isinstance(tier, str) or item.get("speed") not in (None, "standard", "fast"):
        return None
    tier_suffix = {"priority": "_priority", "fast": "_priority", "flex": "_flex",
                   "ultrafast": "_ultrafast", "batch": "_batches"}.get(tier, "")
    if tier not in (None, "standard", "default", "auto", "priority", "fast", "flex", "ultrafast", "batch"):
        return None
    thresholds = []
    for key in row:
        match = re.fullmatch(r"input_cost_per_token(_above_(\d+(?:\.\d+)?)([km]?)_tokens)(_priority|_flex|_ultrafast|_batches)?", key)
        if match and (not match[4] or match[4] == tier_suffix):
            limit = float(match[2]) * {"": 1, "k": 1000, "m": 1000000}[match[3]]
            if item["context"] > limit:
                thresholds.append((limit, match[1]))
    long_suffix = max(thresholds, default=(0, ""))[1]

    def rate(key):
        # 长上下文阈值和档位来自价格表；不把 priority/flex 误按普通价格估算。
        for candidate in dict.fromkeys([key + long_suffix + tier_suffix, key + tier_suffix + long_suffix, key + tier_suffix]):
            value = row.get(candidate)
            if number(value):
                return value
        return None

    cost = 0.0
    for field, key in [("input", "input_cost_per_token"), ("output", "output_cost_per_token"),
                       ("read", "cache_read_input_token_cost"), ("write", "cache_creation_input_token_cost"),
                       ("hour", "cache_creation_input_token_cost_above_1hr")]:
        if item[field]:
            value = rate(key)
            if value is None:
                return None
            cost += item[field] * value
    extra = row.get("provider_specific_entry") or {}
    if not isinstance(extra, dict):
        extra = {}
    if item.get("speed") == "fast" and not tier_suffix:
        multiplier = extra.get("fast")
        if not number(multiplier) or multiplier == 0:
            return None
        cost *= multiplier
    region = item.get("geo")
    if region is not None and not isinstance(region, str):
        return None
    if region and region != "global":
        # 对齐 session_metrics_cost.rs：先查 LiteLLM regional_processing_uplift_multiplier_{geo}，再回退 provider_specific_entry[geo]。
        geo = row.get("regional_processing_uplift_multiplier_" + region)
        if not number(geo) or geo == 0:
            geo = extra.get(region)
        if not number(geo) or geo == 0:
            return None
        cost *= geo
    return cost if number(cost) else None


def estimate_cost(item, models):
    if item.get("invalid"):
        return None
    costs = [estimate_part(part, models) for part in item["parts"]]
    return sum(costs) if all(value is not None for value in costs) else None


def merge_event(old, new):
    if old is None:
        return dict(new)
    earliest = min(old["at"], new["at"])
    if not old.get("invalid") and not new.get("invalid"):
        old_parts = old.get("parts") or []
        new_parts = new.get("parts") or []
        if len(old_parts) == len(new_parts) and all(a.get("model") == b.get("model") for a, b in zip(old_parts, new_parts)):
            # 对齐 session_metrics.rs：同请求拆分流式行（先报 input 后报 output）按分项取大合并，不丢失任一分项。
            merged_parts = []
            for a, b in zip(old_parts, new_parts):
                inp = max(a.get("input", 0), b.get("input", 0))
                out = max(a.get("output", 0), b.get("output", 0))
                read = max(a.get("read", 0), b.get("read", 0))
                a_write_total = a.get("write", 0) + a.get("hour", 0)
                b_write_total = b.get("write", 0) + b.get("hour", 0)
                if b_write_total > a_write_total or (b_write_total == a_write_total and b.get("hour", 0) >= a.get("hour", 0)):
                    write, hour = b.get("write", 0), b.get("hour", 0)
                else:
                    write, hour = a.get("write", 0), a.get("hour", 0)
                context = inp + read + write + hour
                tokens = context + out
                if tokens > SAFE_INTEGER:
                    break
                tier = b.get("tier") if b.get("tier") not in (None, "standard") else a.get("tier", "standard")
                speed = "fast" if (a.get("speed") == "fast" or b.get("speed") == "fast") else (b.get("speed") or a.get("speed"))
                geo = b.get("geo") or a.get("geo")
                merged_parts.append({"model": b["model"], "input": inp, "output": out, "read": read,
                                     "write": write, "hour": hour, "context": context, "tokens": tokens,
                                     "tier": tier, "speed": speed, "geo": geo})
            if len(merged_parts) == len(new_parts):
                total_tokens = sum(p["tokens"] for p in merged_parts)
                if total_tokens <= SAFE_INTEGER:
                    return {"id": new["id"], "at": earliest, "parts": merged_parts, "tokens": total_tokens}

    def quality(item):
        parts = item.get("parts", [])
        return (not item.get("invalid"), item.get("tokens", 0), len(parts),
                any(part.get("speed") == "fast" for part in parts),
                sum(part.get("hour", 0) for part in parts))
    # 参考 ccusage：保留更完整的流式计数及档位/缓存 TTL；重放不能移动原消费时间。
    chosen = dict(new if quality(new) >= quality(old) else old)
    chosen["at"] = earliest
    return chosen


def read_events(path, cutoff, offset, deadline, file_mtime_ms=0):
    records, complete = {}, True
    bad_pending = False
    max_bad_at = 0
    with path.open("rb") as source:
        source.seek(offset)
        while True:
            if time.monotonic() >= deadline:
                break
            before = source.tell()
            line = source.readline(MAX_LINE + 1)
            if not line:
                break
            if len(line) > MAX_LINE:
                # 大图片正文无需解析；异常超大 assistant 行保持统计未知，不阻断会话。
                assistant = b'"assistant"' in line[:4096]
                drained_newline = line.endswith(b"\n")
                while not drained_newline and time.monotonic() < deadline:
                    chunk = source.readline(MAX_LINE + 1)
                    if not chunk:
                        break
                    if chunk.endswith(b"\n"):
                        drained_newline = True
                        break
                if not drained_newline:
                    if bad_pending:
                        max_bad_at = max(max_bad_at, file_mtime_ms or int(time.time() * 1000))
                    # 保留已有 complete 状态（不强行写 valid=0, bad_at=0 触发 legacy_bad 循环全量重扫），
                    # 仅依赖 offset=before != st_size 令本次 io_complete=False 并在下次续读。
                    return list(records.values()), complete, before, max_bad_at
                if assistant:
                    complete = False
                    bad_pending = True
                offset = source.tell()
                continue
            if not line.endswith(b"\n"):
                offset = before
                break  # 原生日志仍在追加，下一次按新指纹重新读取完整行。
            offset = source.tell()
            if b'"assistant"' not in line:
                if bad_pending and b'"timestamp"' in line:
                    try:
                        parsed_row = json.loads(line)
                        if isinstance(parsed_row, dict):
                            ts = timestamp(parsed_row.get("timestamp"))
                            if ts is not None and ts > 0:
                                max_bad_at = max(max_bad_at, ts)
                                bad_pending = False
                    except (ValueError, TypeError):
                        pass
                continue
            try:
                parsed_row = json.loads(line)
                if bad_pending and isinstance(parsed_row, dict):
                    ts = timestamp(parsed_row.get("timestamp"))
                    if ts is not None and ts > 0:
                        max_bad_at = max(max_bad_at, ts)
                        bad_pending = False
                value = event(parsed_row)
            except (ValueError, TypeError):
                complete = False
                bad_pending = True
                continue
            if value and value["at"] >= cutoff:
                records[value["id"]] = merge_event(records.get(value["id"]), value)
    if bad_pending:
        max_bad_at = max(max_bad_at, file_mtime_ms or int(time.time() * 1000))
    return list(records.values()), complete, offset, max_bad_at


def anchor(path, offset):
    with path.open("rb") as source:
        source.seek(max(0, offset - 512))
        return hashlib.sha256(source.read(min(offset, 512))).hexdigest()


def collect(request, root=None, cache_path=None):
    now = request["nowMs"]
    windows = {}
    for window in request.get("windows", []):
        end, duration = timestamp(window.get("resetsAt")), window.get("durationMs")
        if end is not None and number(duration) and duration > 0 and end - duration < now < end:
            windows[window["key"]] = (int(end - duration), end)
    if not windows:
        return {}
    # 保留至少七天的数字账本；暂缺周额度时，也不能提前丢掉已经发生的消耗。
    cutoff = min(now - 7 * 86400000, min(window[0] for window in windows.values()))
    config = Path(os.environ.get("CLAUDE_CONFIG_DIR", "~/.claude")).expanduser()
    root = Path(root) if root is not None else config / "projects"
    if cache_path is None:
        scope = hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:16]
        cache_path = Path.home() / ".cache" / "codex-elves" / ("usage-ledger-v1-" + scope + ".sqlite")
    cache_path = Path(cache_path)
    cache_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    database = sqlite3.connect(cache_path, timeout=0.5)
    try:
        os.chmod(cache_path, 0o600)
        return collect_database(request, database, root, windows, cutoff, now)
    finally:
        database.close()


def collect_database(request, database, root, windows, cutoff, now):
    database.execute("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER NOT NULL, data TEXT NOT NULL)")
    database.execute("CREATE INDEX IF NOT EXISTS event_time ON events(at)")
    database.execute("CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER, modified INTEGER, "
                     "inode INTEGER, offset INTEGER, anchor TEXT, valid INTEGER, checked INTEGER, bad_at INTEGER DEFAULT 0)")
    columns = {row[1] for row in database.execute("PRAGMA table_info(files)")}
    if "bad_at" not in columns:
        database.execute("ALTER TABLE files ADD COLUMN bad_at INTEGER DEFAULT 0")
    # SQLite 事务避免两个客户端同时更新数字账本时覆盖彼此；原生日志始终只读。
    database.execute("BEGIN IMMEDIATE")
    database.execute("DELETE FROM events WHERE at < ?", (cutoff,))
    database.execute("DELETE FROM files WHERE checked < ?", (cutoff,))
    io_complete = True
    max_bad_at_all = 0
    deadline = time.monotonic() + 12

    def walk_error(failure):
        nonlocal io_complete
        # 文件夹删除后继续使用已记录账本；权限/读取失败不能把未扫描部分当成零消费。
        if not isinstance(failure, FileNotFoundError):
            io_complete = False

    for folder, _, names in os.walk(root, followlinks=False, onerror=walk_error):
        for name in names:
            if not name.endswith(".jsonl"):
                continue
            path = Path(folder) / name
            try:
                info = path.stat()
                mtime_ms = int(info.st_mtime * 1000)
                if path.is_symlink() or mtime_ms < cutoff:
                    continue
                key = str(path.relative_to(root))
                saved = database.execute("SELECT size,modified,inode,offset,anchor,valid,bad_at,checked FROM files WHERE path=?",
                                         (key,)).fetchone()
                # 旧库升级兼容：若 valid=0 且 bad_at=0（旧 schema 未记录行级坏行时间），跳过快速路径重扫一次获取精确 bad_at。
                legacy_bad = saved is not None and (not bool(saved[5])) and not (saved[6] or 0)
                if (not legacy_bad and saved and saved[:2] == (info.st_size, info.st_mtime_ns) and saved[3] == info.st_size):
                    saved_bad = saved[6] or (mtime_ms if not bool(saved[5]) else 0)
                    max_bad_at_all = max(max_bad_at_all, saved_bad)
                    continue
                if time.monotonic() >= deadline:
                    io_complete = False
                    continue
                offset = saved[3] if (not legacy_bad and saved and saved[2] == info.st_ino and saved[3] <= info.st_size
                                      and anchor(path, saved[3]) == saved[4]) else 0
                continued = offset > 0
                result_tuple = read_events(path, cutoff, offset, deadline, mtime_ms)
                if len(result_tuple) == 4:
                    records, valid, offset, file_bad_at = result_tuple
                else:
                    records, valid, offset = result_tuple
                    file_bad_at = 0 if valid else mtime_ms
                prev_bad = (saved[6] or (mtime_ms if not bool(saved[5]) else 0)) if continued and saved else 0
                file_bad_at = max(file_bad_at, prev_bad)
                valid = valid and (bool(saved[5]) if continued else True)
                if offset != info.st_size:
                    io_complete = False
                max_bad_at_all = max(max_bad_at_all, file_bad_at)
                for item in records:
                    old = database.execute("SELECT data FROM events WHERE id=?", (item["id"],)).fetchone()
                    item = merge_event(json.loads(old[0]) if old else None, item)
                    database.execute("INSERT OR REPLACE INTO events VALUES (?,?,?)",
                                     (item["id"], item["at"], json.dumps(item, separators=(",", ":"))))
                database.execute("INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?,?)",
                                 (key, info.st_size, info.st_mtime_ns, info.st_ino, offset,
                                  anchor(path, offset), int(valid), now, file_bad_at))
            except (OSError, ValueError, TypeError, KeyError):
                io_complete = False
    # 会话删除、日志重写和压缩均不删除 events；同样保留保留窗口内已删除坏文件的 bad_at 避免窗口伪“痊愈”。
    stored_bad_row = database.execute("SELECT COALESCE(MAX(bad_at), 0) FROM files WHERE valid = 0 AND bad_at > 0").fetchone()
    if stored_bad_row and stored_bad_row[0]:
        max_bad_at_all = max(max_bad_at_all, int(stored_bad_row[0]))
    database.commit()
    models = request.get("prices") or {}
    result = {}
    for key, (start, end) in windows.items():
        items = [json.loads(row[0]) for row in database.execute("SELECT data FROM events WHERE at>=? AND at<=?",
                                                               (start, now))]
        # 仅当坏行/超长行时间上界落在本窗口内（>= start）或发生 I/O/超时缺口时，才将本窗口判不完整；
        # 较早历史中的旧坏行不再永久毒化今天活跃的 5h/7d 统计。
        window_complete = io_complete and (max_bad_at_all < start)
        valid = window_complete and not any(item.get("invalid") for item in items)
        tokens = sum(item.get("tokens", 0) for item in items) if valid else None
        costs = [estimate_cost(item, models) for item in items] if valid else [None]
        cost = sum(costs) if all(value is not None for value in costs) else None
        # 用户要求预估总额度改为已消耗 ÷ 原生已用比例；本地账本只导出实耗，由网页结合账号比例计算。
        result[key] = {"source": "claude-wsl-local-journal", "observedAtMs": now,
                       "windowStartMs": start, "windowEndMs": end,
                       "usedCostUsd": cost if number(cost) else None,
                       "usedTokens": tokens if number(tokens) else None}
    return result


if __name__ == "__main__":
    try:
        print("\n__CODEX_ELVES_CLAUDE_USAGE_STATS__" + json.dumps(collect(json.load(sys.stdin)), separators=(",", ":"), allow_nan=False))
    except (OSError, ValueError, TypeError, KeyError, sqlite3.Error):
        print("\n__CODEX_ELVES_CLAUDE_USAGE_STATS__{}")
