//! Codex 主会话的计费记录：只还原同一原生会话明确继承的历史前缀，不扫描聊天正文找相似会话。
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{CACHE_CAPACITY, MAX_READ_BYTES, billing, count};
use billing::SessionBill;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Base {
    thread_id: String,
    end_byte_offset: u64,
    end_ordinal_exclusive: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    id: (u64, u64, u64),
    len: u64,
    modified: SystemTime,
}

impl Stamp {
    fn new(file: &File) -> Option<Self> {
        let meta = file.metadata().ok()?;
        Some(Self {
            id: super::file_identity(file).ok()?,
            len: meta.len(),
            modified: meta.modified().ok()?,
        })
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Totals {
    model: String,
    tier: Value,
    cumulative: u64,
    last: Option<[Option<u64>; 5]>,
    bill: SessionBill,
}

impl Totals {
    fn consume(&mut self, line: &[u8]) -> Option<()> {
        // 正文与工具输出不构造 JSON 树；若正文恰含这些关键词，仍须核对顶层事件类型。
        if ![b"\"turn_context\"".as_slice(), b"\"token_count\""]
            .iter()
            .any(|s| line.windows(s.len()).any(|v| v == *s))
        {
            return Some(());
        }
        let r: Value = serde_json::from_slice(line).ok()?;
        let p = &r["payload"];
        if r["type"] == "turn_context" {
            self.model = p["model"].as_str().unwrap_or("").to_owned();
            self.tier = p
                .get("service_tier")
                .or_else(|| p.get("serviceTier"))
                .cloned()
                .unwrap_or_default();
        } else if r["type"] == "event_msg" && p["type"] == "token_count" {
            let info = &p["info"];
            let last = &info["last_token_usage"];
            let Some(cum) = count(&info["total_token_usage"]["total_tokens"]) else {
                return Some(());
            };
            let (Some(i), Some(o), Some(n)) = (
                count(&last["input_tokens"]),
                count(&last["output_tokens"]),
                count(&last["total_tokens"]),
            ) else {
                return Some(());
            };
            if n == 0 || (i == 0 && o == 0) {
                return Some(());
            }
            let numbers = [
                Some(i),
                Some(o),
                Some(n),
                count(&last["cached_input_tokens"]),
                count(&last["reasoning_output_tokens"]),
            ];
            if cum == self.cumulative {
                return (self.last == Some(numbers)).then_some(());
            }
            // 当前有效路径必须逐次连续，不能用恰好相等的末值掩盖中间漏读、回退或父快照重复。
            if i.checked_add(o) != Some(n) || self.cumulative.checked_add(n) != Some(cum) {
                return None;
            }
            self.bill.add(&billing::responses_part(
                &self.model,
                last,
                false,
                &self.tier,
            ));
            self.cumulative = cum;
            self.last = Some(numbers);
        }
        Some(())
    }
}

#[derive(Serialize, Deserialize)]
struct Mark {
    path: PathBuf,
    stamp: Stamp,
    base: Option<Base>,
    bound: Option<(u64, u64)>,
    offset: u64,
    lines: u64,
    anchor: String,
    skipping_non_usage: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct Checkpoint {
    version: u8,
    marks: Vec<Mark>,
    totals: Totals,
    failed: bool,
}

#[derive(Default)]
struct Slot {
    progress: Option<Checkpoint>,
    headers: HashMap<PathBuf, (Stamp, Option<Base>)>,
    parents: HashMap<String, PathBuf>,
}

fn safe(home: &Path, path: &Path) -> Option<PathBuf> {
    if !path.is_file() || crate::claude::local::is_reparse_or_symlink(path) {
        return None;
    }
    let path = fs::canonicalize(path).ok()?;
    if !["sessions", "archived_sessions"]
        .iter()
        .any(|dir| path.starts_with(home.join(dir)))
    {
        return None;
    }
    Some(path)
}

fn physical(path: &Path, owner: &str) -> Option<String> {
    let stem = path.file_stem()?.to_str()?.strip_prefix("rollout-")?;
    if path.extension()?.to_str()? != "jsonl" {
        return None;
    }
    let (_, ids) = stem.split_at_checked(19)?; // YYYY-MM-DDTHH-MM-SS
    let ids = ids.strip_prefix('-')?;
    if ids == owner {
        return Some(owner.into());
    }
    let seg = ids.strip_prefix(owner)?.strip_prefix('_')?;
    (uuid::Uuid::parse_str(seg).ok()?.to_string() == seg).then(|| seg.to_owned())
}

fn header(file: &File, owner: &str) -> Option<Option<Base>> {
    let mut line = Vec::new();
    BufReader::new(file.take(2 * 1024 * 1024))
        .read_until(b'\n', &mut line)
        .ok()?;
    let r: Value = serde_json::from_slice(&line).ok()?;
    let p = &r["payload"];
    if r["type"] != "session_meta"
        || p["id"] != owner
        || p["session_id"].as_str().is_some_and(|s| s != owner)
    {
        return None;
    }
    if p["history_base"].is_null() {
        return Some(None);
    }
    if p["history_mode"] != "paginated" {
        return None;
    }
    let base: Base = serde_json::from_value(p["history_base"].clone()).ok()?;
    if uuid::Uuid::parse_str(&base.thread_id).ok()?.to_string() != base.thread_id {
        return None;
    }
    Some(Some(base))
}

fn locate(home: &Path, near: &Path, owner: &str, id: &str) -> Option<PathBuf> {
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    let mut dirs = vec![near.parent()?.to_owned(), home.join("archived_sessions")];
    // 原生 v7 ID 含文件创建时间；只查其日期及本地时区可能跨到的相邻日期，不遍历所有会话。
    if uuid.get_version_num() == 7 {
        let ms = uuid.as_bytes()[..6]
            .iter()
            .fold(0i64, |n, &b| (n << 8) + i64::from(b));
        for delta in [-86_400_000, 0, 86_400_000] {
            let date = chrono::DateTime::from_timestamp_millis(ms + delta)?
                .format("%Y/%m/%d")
                .to_string();
            for dir in ["sessions", "archived_sessions"] {
                dirs.push(home.join(dir).join(&date));
            }
        }
    }
    dirs.sort();
    dirs.dedup();
    let mut found = None;
    for dir in dirs {
        let Ok(dir) = fs::canonicalize(dir) else {
            continue;
        };
        if !["sessions", "archived_sessions"]
            .iter()
            .any(|r| dir.starts_with(home.join(r)))
        {
            continue;
        }
        for e in fs::read_dir(dir).ok()? {
            let path = e.ok()?.path();
            if physical(&path, owner).as_deref() != Some(id) {
                continue;
            }
            let path = safe(home, &path)?;
            if found.as_ref().is_some_and(|prev| prev != &path) {
                return None;
            }
            found = Some(path);
        }
    }
    found
}

struct Source {
    path: PathBuf,
    stamp: Stamp,
    base: Option<Base>,
    bound: Option<(u64, u64)>,
}

fn chain(slot: &mut Slot, home: &Path, owner: &str, leaf: &Path) -> Option<Vec<Source>> {
    let mut chain = Vec::new();
    let mut path = safe(home, leaf)?;
    let mut bound = None;
    let mut seen = HashSet::new();
    loop {
        let id = physical(&path, owner)?;
        if !seen.insert(id) || seen.len() > 64 {
            return None;
        }
        let file = File::open(&path).ok()?;
        let stamp = Stamp::new(&file)?;
        let base = if let Some((_, base)) = slot.headers.get(&path).filter(|(s, _)| *s == stamp) {
            base.clone()
        } else {
            let base = header(&file, owner)?;
            slot.headers
                .insert(path.clone(), (stamp.clone(), base.clone()));
            base
        };
        if bound.is_some_and(|(n, _)| n > stamp.len) {
            return None;
        }
        chain.push(Source {
            path: path.clone(),
            stamp,
            bound,
            base: base.clone(),
        });
        let Some(b) = base else { break };
        let cached = slot.parents.get(&b.thread_id).and_then(|p| safe(home, p));
        path = if let Some(p) = cached {
            p
        } else {
            let p = locate(home, &path, owner, &b.thread_id)?;
            slot.parents.insert(b.thread_id.clone(), p.clone());
            p
        };
        bound = Some((b.end_byte_offset, b.end_ordinal_exclusive));
    }
    chain.reverse();
    Some(chain)
}

fn anchor(file: &mut File, offset: u64) -> Option<String> {
    let size = offset.min(128) as usize;
    file.seek(SeekFrom::Start(offset - size as u64)).ok()?;
    let mut buf = [0; 128];
    file.read_exact(&mut buf[..size]).ok()?;
    Some(format!("{:x}", Sha256::digest(&buf[..size])))
}

fn valid(c: &Checkpoint, sources: &[Source]) -> bool {
    c.version == 1
        && c.marks.len() == sources.len()
        && c.marks.iter().zip(sources).all(|(m, s)| {
            m.path == s.path
                && m.base == s.base
                && m.bound == s.bound
                && m.stamp.id == s.stamp.id
                && m.offset <= s.bound.map_or(s.stamp.len, |b| b.0)
                && (m.stamp == s.stamp
                    || (s.bound.is_none()
                        && s.stamp.len > m.stamp.len
                        && File::open(&s.path)
                            .ok()
                            .and_then(|mut f| anchor(&mut f, m.offset))
                            == Some(m.anchor.clone())))
        })
}

fn non_usage_line(bytes: &[u8]) -> bool {
    // 大图片和工具结果可能单行超过 8 MiB。只接受合法的原生顶层头，不能由正文里碰巧出现的 type 判定。
    let prefix = &bytes[..bytes.len().min(1024)];
    let delimiter = b",\"payload\":";
    let Some(end) = prefix.windows(delimiter.len()).position(|s| s == delimiter) else {
        return false;
    };
    let mut head = prefix[..end].to_vec();
    head.push(b'}');
    serde_json::from_slice::<Value>(&head)
        .ok()
        .is_some_and(|r| {
            matches!(
                r["type"].as_str(),
                Some("response_item" | "world_state" | "compacted" | "token_usage_record")
            )
        })
}

fn advance(
    c: &mut Checkpoint,
    sources: &[Source],
    expected: u64,
    state: &Path,
) -> Option<SessionBill> {
    let mut dirty = false;
    if !valid(c, sources) {
        *c = Checkpoint {
            version: 1,
            marks: sources
                .iter()
                .map(|s| Mark {
                    path: s.path.clone(),
                    stamp: s.stamp.clone(),
                    base: s.base.clone(),
                    bound: s.bound,
                    offset: 0,
                    lines: 0,
                    anchor: format!("{:x}", Sha256::digest([])),
                    skipping_non_usage: false,
                })
                .collect(),
            ..Default::default()
        };
        dirty = true;
    }
    if c.failed {
        return None;
    }
    // 任何中途读取或身份复查失败，都不能在下一次轮询复用半更新的内存进度。
    c.version = 0;
    let mut budget = MAX_READ_BYTES;
    let mut ordinal = 0u64;
    let mut complete = true;
    for (m, s) in c.marks.iter_mut().zip(sources) {
        let bound = s.bound.map_or(s.stamp.len, |b| b.0);
        let wanted = bound - m.offset;
        if wanted > 0 {
            if budget == 0 {
                complete = false;
                break;
            }
            let mut file = File::open(&s.path).ok()?;
            if Stamp::new(&file)? != s.stamp {
                c.version = 0;
                return None;
            }
            file.seek(SeekFrom::Start(m.offset)).ok()?;
            let mut bytes = vec![0; wanted.min(budget) as usize];
            file.read_exact(&mut bytes).ok()?;
            let mut start = 0;
            if m.skipping_non_usage {
                if let Some(n) = bytes.iter().position(|&b| b == b'\n') {
                    m.lines += 1;
                    m.skipping_non_usage = false;
                    start = n + 1;
                } else {
                    start = bytes.len();
                }
            }
            let mut end = bytes[start..]
                .iter()
                .rposition(|&b| b == b'\n')
                .map_or(start, |i| start + i + 1);
            for line in bytes[start..end].split_inclusive(|&b| b == b'\n') {
                if c.totals.consume(line).is_none() {
                    c.failed = true;
                    break;
                }
                m.lines += 1;
            }
            if end == 0 && bytes.len() as u64 == MAX_READ_BYTES && non_usage_line(&bytes) {
                end = bytes.len();
                m.skipping_non_usage = true;
            }
            m.offset += end as u64;
            budget -= bytes.len() as u64;
            m.anchor = anchor(&mut file, m.offset)?;
            m.stamp = s.stamp.clone();
            dirty |= end > 0;
            if Stamp::new(&file)? != s.stamp {
                c.version = 0;
                return None;
            }
            if c.failed {
                break;
            }
            if m.offset < bound {
                // 未写完的当前末行留给下次；父段边界必须是完整行。
                if wanted > bytes.len() as u64 {
                    complete = false;
                    if end == 0 && bytes.len() as u64 == MAX_READ_BYTES {
                        c.failed = true;
                    }
                } else if s.bound.is_some() {
                    c.failed = true;
                }
                break;
            }
        }
        ordinal = ordinal.checked_add(m.lines)?;
        if s.bound
            .is_some_and(|(_, n)| n != ordinal || m.skipping_non_usage)
        {
            c.failed = true;
            break;
        }
    }
    // 文件句柄可在路径被替换后继续指向旧文件；发布整条链前再次核对路径身份。
    if sources.iter().any(|s| {
        File::open(&s.path)
            .ok()
            .and_then(|f| Stamp::new(&f))
            .as_ref()
            != Some(&s.stamp)
    }) {
        c.version = 0;
        return None;
    }
    c.version = 1;
    if dirty || c.failed {
        // 进度与用量原子更新，缓存写失败不阻止本次内存核算，也绝不写入原生历史。
        if let Ok(bytes) = serde_json::to_vec(c) {
            let _ = crate::settings::atomic_write(state, &bytes);
        }
    }
    (complete
        && !c.failed
        && c.totals.cumulative == expected
        && c.totals.bill.tokens() == Some(expected))
    .then(|| c.totals.bill.clone())
}

pub(super) fn read(
    directory: &Path,
    home: &Path,
    thread: &str,
    leaf: &Path,
    expected: u64,
) -> Option<SessionBill> {
    let home = fs::canonicalize(home).ok()?;
    let state = directory.join("codex-session-fees").join(format!(
        "{}.json",
        elves_core::sha256_hex(&format!("{}\0{thread}", home.display()))
    ));
    type Slots = Mutex<HashMap<PathBuf, Arc<Mutex<Slot>>>>;
    static SLOTS: OnceLock<Slots> = OnceLock::new();
    let slot = {
        let mut map = SLOTS.get_or_init(Default::default).lock().ok()?;
        if map.len() >= CACHE_CAPACITY
            && !map.contains_key(&state)
            && let Some(k) = map
                .iter()
                .find(|(_, s)| Arc::strong_count(s) == 1)
                .map(|(k, _)| k.clone())
        {
            map.remove(&k);
        }
        map.entry(state.clone()).or_default().clone()
    };
    let mut slot = slot.lock().ok()?;
    let sources = chain(&mut slot, &home, thread, leaf)?;
    let c = slot.progress.get_or_insert_with(|| {
        fs::read(&state)
            .ok()
            .and_then(|b| serde_json::from_slice::<Checkpoint>(&b).ok())
            .filter(|c| c.failed || c.totals.bill.tokens() == Some(c.totals.cumulative))
            .unwrap_or_default()
    });
    advance(c, &sources, expected, &state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn append(path: &Path, rows: &[Value]) -> u64 {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for r in rows {
            serde_json::to_writer(&mut f, r).unwrap();
            f.write_all(b"\n").unwrap();
        }
        f.metadata().unwrap().len()
    }

    fn event(cumulative: u64, input: u64) -> Value {
        json!({"type":"event_msg","payload":{"type":"token_count","info":{
            "total_token_usage":{"total_tokens":cumulative},
            "last_token_usage":{"input_tokens":input,"cached_input_tokens":2,"output_tokens":1,"total_tokens":input+1}}}})
    }

    #[test]
    fn session_fee_codex_reads_only_parent_prefix_and_resumes_after_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let records = home.join("sessions/2026/12/09");
        fs::create_dir_all(&records).unwrap();
        let owner = "00000000-0000-4000-8000-000000000001";
        let id = "00000000-0000-4000-8000-000000000002";
        let p = records.join(format!("rollout-2026-12-09T07-52-19-{owner}.jsonl"));
        let child = records.join(format!("rollout-2026-12-09T08-49-01-{owner}_{id}.jsonl"));
        let start =
            json!({"type":"session_meta","payload":{"id":owner,"history_mode":"paginated"}});
        let ctx = json!({"type":"turn_context","payload":{"model":"x"}});
        let end = append(&p, &[start.clone(), ctx.clone(), event(11, 10)]);
        append(&p, &[event(62, 50)]);
        let mut meta = start;
        meta["payload"]["history_base"] =
            json!({"thread_id":owner,"end_byte_offset":end,"end_ordinal_exclusive":3});
        append(
            &child,
            &[
                meta,
                json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"t"}}),
                ctx,
                event(17, 5),
            ],
        );
        let home = fs::canonicalize(home).unwrap();
        let src = chain(&mut Slot::default(), &home, owner, &child).unwrap();
        let state = dir.path().join("fees.json");
        let mut c = Checkpoint::default();
        let first = advance(&mut c, &src, 17, &state).unwrap();
        assert_eq!(first.tokens(), Some(17));
        assert_eq!(c.marks[0].offset, end);
        let mut restored = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
        append(&child, &[event(24, 6)]);
        let src = chain(&mut Slot::default(), &home, owner, &child).unwrap();
        assert_eq!(
            advance(&mut restored, &src, 24, &state).unwrap().tokens(),
            Some(24)
        );
        assert_eq!(restored.marks[0].offset, end);
        let prices = json!({"x":{"input_cost_per_token":1,"cache_read_input_token_cost":1,"output_cost_per_token":1}});
        let source = Some((dir.path(), home.as_path(), owner));
        let main = super::super::read_codex_kind(&child, None, false, None, source).unwrap();
        assert_eq!(
            billing::with_prices(main, &prices)["billing"]["sessionTotalCostUsd"],
            24.0
        );
        let side = super::super::read_codex_kind(&child, None, true, None, source).unwrap();
        assert_eq!(
            billing::with_prices(side, &prices)["billing"]["sessionTotalCostUsd"],
            13.0,
            "侧边仅计自身两笔，不借父前缀"
        );
        // 指向同一文件但错误的逻辑行数，不能碰巧靠末次 token 对齐放行。
        let mut wrong = src;
        wrong[0].bound = Some((end, 4));
        assert!(advance(&mut restored, &wrong, 24, &state).is_none());
    }

    #[test]
    fn session_fee_codex_large_record_keeps_bound_and_continues_without_append() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("sessions/2026/12/09");
        fs::create_dir_all(&home).unwrap();
        let id = "00000000-0000-4000-8000-000000000003";
        let p = home.join(format!("rollout-2026-12-09T07-52-19-{id}.jsonl"));
        let header = json!({"type":"session_meta","payload":{"id":id}});
        append(
            &p,
            &[
                header,
                json!({"type":"turn_context","payload":{"model":"x"}}),
                event(4, 3),
            ],
        );
        append(
            &p,
            &[
                json!({"type":"response_item","payload":{"data":"x".repeat(MAX_READ_BYTES as usize+1000)}}),
                event(11, 6),
            ],
        );
        let src = chain(
            &mut Slot::default(),
            &fs::canonicalize(dir.path()).unwrap(),
            id,
            &p,
        )
        .unwrap();
        let state = dir.path().join("state");
        let mut c = Checkpoint::default();
        assert!(advance(&mut c, &src, 11, &state).is_none());
        assert!(advance(&mut c, &src, 11, &state).is_none());
        assert_eq!(
            advance(&mut c, &src, 11, &state).unwrap().tokens(),
            Some(11)
        );
    }

    #[test]
    #[ignore = "只读指定 Codex 历史分段，在临时目录持久化读取进度"]
    fn replay_session_fee_codex() {
        let home = fs::canonicalize(std::env::var_os("ELVES_REPLAY_HOME").unwrap()).unwrap();
        let leaf = PathBuf::from(std::env::var_os("ELVES_REPLAY_ROLLOUT").unwrap());
        let thread = std::env::var("ELVES_REPLAY_THREAD").unwrap();
        let number = |key| std::env::var(key).unwrap().parse::<u64>().unwrap();
        let expected = number("ELVES_REPLAY_TOTAL");
        let mut src = chain(&mut Slot::default(), &home, &thread, &leaf).unwrap();
        src.last_mut().unwrap().bound =
            Some((number("ELVES_REPLAY_BYTES"), number("ELVES_REPLAY_ORDINAL")));
        let state = tempfile::tempdir().unwrap();
        let state = state.path().join("cursor.json");
        let mut c = Checkpoint::default();
        let rounds = src
            .iter()
            .map(|s| s.bound.unwrap().0.div_ceil(MAX_READ_BYTES))
            .sum::<u64>()
            + src.len() as u64;
        for i in 1..=rounds {
            if let Some(book) = advance(&mut c, &src, expected, &state) {
                let prices: Value = serde_json::from_reader(
                    File::open(std::env::var_os("ELVES_REPLAY_PRICES").unwrap()).unwrap(),
                )
                .unwrap();
                let mut metrics = json!({"source":"codex-rollout","totalTokens":expected});
                book.attach(&mut metrics, true);
                let billed = billing::with_prices(metrics, &prices["models"]);
                let usd = billed["billing"]["sessionTotalCostUsd"].as_f64().unwrap();
                assert!(
                    (usd - std::env::var("ELVES_REPLAY_USD")
                        .unwrap()
                        .parse::<f64>()
                        .unwrap())
                    .abs()
                        < 0.000001
                );
                println!(
                    "Codex segments={} passes={} total={} usd={usd}",
                    src.len(),
                    i,
                    expected
                );
                return;
            }
            assert!(!c.failed);
        }
        panic!("未完成所有有效分段的计费核对");
    }
}
