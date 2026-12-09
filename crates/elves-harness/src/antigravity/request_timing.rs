//! 只读当前实例本地轨迹。只解码计时、用量及归属字段；不解析提示词、工具参数或响应头。
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use prost::Message;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::{local_store, transcript_metrics::Snapshot, turn_sync};
use crate::request_metrics::RequestTotals;

#[derive(Clone, Copy)]
pub(super) struct Witness {
    pub step: u64,
    pub output: u64,
    pub at: u64,
}

#[derive(Clone, PartialEq, Message)]
struct Time {
    #[prost(int64, tag = "1")]
    seconds: i64,
    #[prost(int32, tag = "2")]
    nanos: i32,
}
impl Time {
    fn micros(&self) -> Option<u64> {
        if !(0..1_000_000_000).contains(&self.nanos) {
            return None;
        }
        u64::try_from(self.seconds)
            .ok()?
            .checked_mul(1_000_000)?
            .checked_add(self.nanos as u64 / 1000)
    }
}
#[derive(Clone, PartialEq, Message)]
struct Usage {
    #[prost(uint64, optional, tag = "3")]
    output: Option<u64>,
    #[prost(string, tag = "7")]
    message: String,
    #[prost(string, tag = "11")]
    response: String,
}
#[derive(Clone, PartialEq, Message)]
struct Step {
    #[prost(message, optional, tag = "1")]
    created: Option<Time>,
    #[prost(message, optional, tag = "7")]
    finished: Option<Time>,
    #[prost(message, optional, tag = "9")]
    usage: Option<Usage>,
    #[prost(string, tag = "12")]
    execution: String,
}
#[derive(Clone, PartialEq, Message)]
struct Chat {
    #[prost(message, optional, tag = "4")]
    usage: Option<Usage>,
    #[prost(message, optional, tag = "11")]
    first: Option<Time>,
    #[prost(message, optional, tag = "12")]
    stream: Option<Time>,
    #[prost(uint32, tag = "14")]
    retries: u32,
    #[prost(message, repeated, tag = "17")]
    attempts: Vec<Attempt>,
}
#[derive(Clone, PartialEq, Message)]
struct Attempt {
    #[prost(string, tag = "3")]
    error: String,
    #[prost(int32, tag = "5")]
    reason: i32,
}
#[derive(Clone, PartialEq, Message)]
struct Generation {
    #[prost(message, optional, tag = "1")]
    chat: Option<Chat>,
    #[prost(uint32, repeated, tag = "2")]
    indices: Vec<u32>,
    #[prost(string, tag = "4")]
    execution: String,
    #[prost(string, tag = "5")]
    error: String,
    #[prost(bytes = "vec", optional, tag = "7")]
    injected: Option<Vec<u8>>,
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct Key {
    idx: u64,
    execution: String,
    message: String,
    response: String,
    output: u64,
    created: u64,
    finished: u64,
}
type Cache = HashMap<PathBuf, HashMap<Key, i64>>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn paired_generation<'a>(data: &[u8], keys: &'a BTreeMap<u64, Key>) -> Option<(&'a Key, u64, u64)> {
    let g = Generation::decode(data).ok()?;
    if !g.error.is_empty() || g.injected.is_some() {
        return None;
    }
    let mut candidates = g.indices.iter().filter_map(|i| keys.get(&u64::from(*i)));
    let (Some(k), None) = (candidates.next(), candidates.next()) else {
        return None;
    };
    let chat = g.chat?;
    let u = chat.usage?;
    if g.execution != k.execution
        || u.response != k.response
        || u.message != k.message
        || u.output != Some(k.output)
        || chat.retries != 0
        || chat.attempts.len() > 1
        || chat
            .attempts
            .iter()
            .any(|a| !a.error.is_empty() || a.reason != 0)
    {
        return None;
    }
    let first_us = chat.first?.micros()?;
    let micros = first_us.checked_add(chat.stream?.micros()?)?;
    (micros > 0).then_some((k, micros, first_us))
}

#[derive(Debug, PartialEq)]
struct DbState {
    path: PathBuf,
    wal: bool,
    immutable: bool,
    stamp: Option<(u64, SystemTime)>,
}

fn db_path(root: &Path, id: &str) -> Option<DbState> {
    let (transcript, _, _) = local_store::find_metrics_transcript_file(root, id)?;
    let dir = transcript
        .strip_prefix(root)
        .ok()?
        .components()
        .next()?
        .as_os_str()
        .to_str()?;
    if !local_store::valid_native_id(id) || !local_store::valid_app_data_dir(dir) {
        return None;
    }
    let name = format!("{id}.db");
    let (path, meta) =
        local_store::safe_descendant_path_checked(root, &[dir, "conversations", &name]).ok()??;
    if !meta.is_file() {
        return None;
    }
    let mut sidecars = [false; 3];
    for (present, suffix) in sidecars.iter_mut().zip(["-wal", "-shm", "-journal"]) {
        let side = format!("{name}{suffix}");
        match std::fs::symlink_metadata(path.with_file_name(&side)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Ok(_)
                if local_store::safe_descendant_path_checked(
                    root,
                    &[dir, "conversations", &side],
                )
                .ok()
                .flatten()
                .is_some_and(|(_, m)| m.is_file()) =>
            {
                *present = true;
            }
            _ => return None,
        }
    }
    let [wal, shm, journal] = sidecars;
    if wal != shm || wal && journal {
        // mode=ro 也可能创建缺失的 WAL 配套文件。官方 CLI 切换/回收文件期间不打开库，留给下一次统计。
        return None;
    }
    let mut header = [0u8; 20];
    std::fs::File::open(&path)
        .ok()?
        .read_exact(&mut header)
        .ok()?;
    if &header[..16] != b"SQLite format 3\0" {
        return None;
    }
    let immutable = match &header[18..] {
        [1, 1] if !wal && !journal => false,
        [2, 2] if wal && !journal => false,
        [2, 2] if !wal && !journal => true,
        _ => return None,
    };
    let stamp = if wal {
        None
    } else {
        Some((meta.len(), meta.modified().ok()?))
    };
    Some(DbState {
        path,
        wal,
        immutable,
        stamp,
    })
}

pub(super) fn witnesses(turns: &[Value], snapshot: &Snapshot) -> Vec<Witness> {
    let Some(last) = turns.last() else {
        return vec![];
    };
    if turn_sync::is_inherited_turn(last) {
        return vec![];
    }
    let user_step = |t: &Value| {
        t["id"]
            .as_str()?
            .strip_prefix("agy-local-turn-")?
            .parse::<u64>()
            .ok()
    };
    let owners = if let Some(i) = user_step(last) {
        vec![i]
    } else {
        turn_sync::match_usage_turns(turns, &snapshot.turns, false)
            .remove(&(turns.len() - 1))
            .unwrap_or_default()
            .into_iter()
            .filter_map(|i| user_step(&snapshot.turns[i]))
            .collect()
    };
    owners
        .iter()
        .filter_map(|i| snapshot.request_steps.get(i))
        .flatten()
        .copied()
        .collect()
}

pub(super) fn read(root: &Path, id: &str, witnesses: &[Witness]) -> Option<RequestTotals> {
    read_snapshot(root, id, witnesses, || {})
}

fn read_snapshot(
    root: &Path,
    id: &str,
    witnesses: &[Witness],
    after_steps: impl FnOnce(),
) -> Option<RequestTotals> {
    if witnesses.is_empty() {
        return None;
    }
    let state = db_path(root, id)?;
    let path = &state.path;
    #[cfg(windows)]
    if !state.immutable
        && path.components().any(|c| {
            matches!(c,
        std::path::Component::Prefix(p) if matches!(p.kind(),
        std::path::Prefix::UNC(..) | std::path::Prefix::VerbatimUNC(..)))
        })
    {
        // 活跃 WSL 库不能从 Windows 经 9P 取 SQLite 锁；没有可安全读取的本地快照时不报速度。
        return None;
    }
    let uri = local_store::sqlite_discovery_uri(path, state.immutable).ok()?;
    let db = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    db.busy_timeout(Duration::ZERO).ok()?;
    // WAL 快照不挡写方提交。回滚日志不持跨查询的事务：每次取出一块数据即释放语句，再解码或拿缓存锁。
    let tx = if state.wal {
        Some(db.unchecked_transaction().ok()?)
    } else {
        None
    };
    let conn: &Connection = tx.as_deref().unwrap_or(&db);
    let version = || {
        conn.query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
            .ok()
    };
    let before = version()?;
    let cascade: String = conn
        .query_row("SELECT cascade_id FROM trajectory_meta", [], |r| r.get(0))
        .ok()?;
    if cascade != id {
        return None;
    }
    let wanted: BTreeMap<_, _> = witnesses.iter().map(|w| (w.step, w)).collect();
    let mut keys = BTreeMap::new();
    {
        let mut stmt = conn.prepare("SELECT metadata FROM steps WHERE idx=?1 AND step_type=15 AND status=3 AND length(metadata)<=65536").ok()?;
        for (&idx, w) in &wanted {
            use rusqlite::OptionalExtension;
            let Some(bytes) = stmt
                .query_row([idx], |r| r.get::<_, Vec<u8>>(0))
                .optional()
                .ok()?
            else {
                continue;
            };
            let Ok(s) = Step::decode(&bytes[..]) else {
                continue;
            };
            let (Some(usage), Some(created), Some(finished)) = (
                s.usage,
                s.created.and_then(|t| t.micros()),
                s.finished.and_then(|t| t.micros()),
            ) else {
                continue;
            };
            if usage.output != Some(w.output)
                || created / 1_000_000 != w.at / 1000
                || finished <= created
                || [&usage.response, &usage.message, &s.execution]
                    .iter()
                    .any(|v| v.is_empty() || v.len() > 512)
            {
                continue;
            }
            keys.insert(
                idx,
                Key {
                    idx,
                    execution: s.execution,
                    message: usage.message,
                    response: usage.response,
                    output: w.output,
                    created,
                    finished,
                },
            );
        }
    }
    after_steps();
    let cache = CACHE.get_or_init(Default::default);
    let hints: Vec<i64> = {
        let all = cache.lock().ok()?;
        keys.values()
            .filter_map(|k| all.get(path)?.get(k).copied())
            .collect()
    };
    let mut paired = HashMap::new();
    let mut locations = HashMap::new();
    let mut checked = HashSet::new();
    // 只缓存查找位置。即使同一 idx 被回退/更正，本次读取也必须重新核对身份，不能沿用缓存耗时。
    let mut by_idx = conn
        .prepare("SELECT data FROM gen_metadata WHERE idx=?1 AND length(data)<=8388608")
        .ok()?;
    for index in hints {
        if !checked.insert(index) {
            continue;
        }
        use rusqlite::OptionalExtension;
        if let Some(data) = by_idx
            .query_row([index], |r| r.get::<_, Vec<u8>>(0))
            .optional()
            .ok()?
            && let Some((k, us, first_us)) = paired_generation(&data, &keys)
        {
            paired.insert(k, (us, first_us));
            locations.insert(k.clone(), index);
        }
    }
    // 其余只查实际 gen.step_indices；冷读有界，不能用数组位置或下一步的开始时间补缺。
    if paired.len() < keys.len() {
        let mut stmt = conn.prepare("SELECT idx FROM gen_metadata WHERE length(data)<=8388608 ORDER BY idx DESC LIMIT 8192").ok()?;
        let indexes = stmt
            .query_map([], |r| r.get::<_, i64>(0))
            .ok()?
            .collect::<rusqlite::Result<Vec<_>>>()
            .ok()?;
        let mut bytes = 0;
        for index in indexes {
            if checked.contains(&index) {
                continue;
            }
            use rusqlite::OptionalExtension;
            let Some(data) = by_idx
                .query_row([index], |r| r.get::<_, Vec<u8>>(0))
                .optional()
                .ok()?
            else {
                continue;
            };
            bytes += data.len();
            if bytes > 32 * 1024 * 1024 {
                break;
            }
            if let Some((k, us, first_us)) = paired_generation(&data, &keys) {
                paired.insert(k, (us, first_us));
                locations.insert(k.clone(), index);
            }
            if paired.len() == keys.len() {
                break;
            }
        }
    }
    let mut totals = RequestTotals::default();
    let mut ids = HashSet::new();
    for (k, &(us, first_us)) in &paired {
        if !ids.insert(&k.response) {
            return None;
        }
        totals.add_with_first_token(k.output, us, Some(first_us), 1)?;
    }
    if !state.wal && (version()? != before || db_path(root, id)? != state) {
        // 任一外部提交、主文件替换或 WAL/日志模式切换都不能拼成半旧半新的请求样本。
        return None;
    }
    drop(by_idx);
    drop(tx);
    let mut all = cache.lock().ok()?;
    if all.len() >= 64 && !all.contains_key(path) {
        all.clear();
    }
    all.insert(path.clone(), locations);
    Some(totals)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_generation_time_joins_explicit_steps_and_admits_new_settlements() {
        let dir = tempfile::tempdir().unwrap();
        let product = dir.path().join("antigravity-cli");
        let logs = product.join("brain/test/.system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        std::fs::write(logs.join("transcript_full.jsonl"), "{}\n").unwrap();
        std::fs::create_dir_all(product.join("conversations")).unwrap();
        let db = Connection::open(product.join("conversations/test.db")).unwrap();
        db.execute_batch("CREATE TABLE trajectory_meta(cascade_id TEXT); INSERT INTO trajectory_meta VALUES('test');
            CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type,status,metadata BLOB);
            CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);").unwrap();
        let w = [
            Witness {
                step: 10,
                output: 70,
                at: 100_000,
            },
            Witness {
                step: 20,
                output: 130,
                at: 200_000,
            },
        ];
        let make = |idx: u32, o: u64, sec: i64, ms: i32| {
            let usage = Usage {
                output: Some(o),
                message: format!("msg-{idx}"),
                response: format!("resp-{idx}"),
            };
            let step = Step {
                created: Some(Time {
                    seconds: sec,
                    nanos: 0,
                }),
                finished: Some(Time {
                    seconds: sec + 1,
                    nanos: ms * 1_000_000,
                }),
                execution: "exec".into(),
                usage: Some(usage.clone()),
            };
            let generation = Generation {
                indices: vec![idx, idx + 1],
                execution: "exec".into(),
                chat: Some(Chat {
                    usage: Some(usage),
                    first: Some(Time {
                        seconds: 0,
                        nanos: ms * 1_000_000,
                    }),
                    stream: Some(Time {
                        seconds: 1,
                        nanos: 0,
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            };
            (step, generation)
        };
        let (a, ga) = make(10, 70, 100, 750);
        let (b, gb) = make(20, 130, 200, 250);
        db.execute("INSERT INTO steps VALUES(10,15,3,?1)", [a.encode_to_vec()])
            .unwrap();
        db.execute(
            "INSERT INTO gen_metadata VALUES(1,?1)",
            [ga.encode_to_vec()],
        )
        .unwrap();
        let mut v = json!({});
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["tokensPerSecond"], 40.0);
        db.execute("INSERT INTO steps VALUES(20,15,3,?1)", [b.encode_to_vec()])
            .unwrap();
        let mut wrong = gb.clone();
        wrong
            .chat
            .as_mut()
            .unwrap()
            .usage
            .as_mut()
            .unwrap()
            .response = "wrong".into();
        db.execute(
            "INSERT INTO gen_metadata VALUES(2,?1)",
            [wrong.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 1);
        db.execute(
            "INSERT INTO gen_metadata VALUES(3,?1)",
            [gb.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 2);
        assert_eq!(v["requestDurationMs"], 3000.0);
        assert_eq!(v["tokensPerSecond"], 200.0 / 3.0);
        db.busy_timeout(Duration::ZERO).unwrap();
        let mode: String = db
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "delete");
        let changing = read_snapshot(dir.path(), "test", &w, || {
            // 在两段读取之间从另一个连接立即提交；若统计仍持读事务，这里会直接得到 SQLITE_BUSY。
            db.execute(
                "UPDATE gen_metadata SET data=?1 WHERE idx=3",
                [wrong.encode_to_vec()],
            )
            .unwrap();
        });
        assert!(changing.is_none(), "不能采用跨过一次外部提交的混合快照");
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(
            v["timedRequests"], 1,
            "原生记录被改写后缓存位置不能恢复旧速度"
        );
        db.execute("DELETE FROM gen_metadata WHERE idx=1", [])
            .unwrap();
        v["outputTokens"] = json!(200);
        v["steps"] = json!(2);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert!(v.get("tokensPerSecond").is_none() && v.get("requestDurationMs").is_none());
        assert_eq!(
            (v["outputTokens"].as_u64(), v["steps"].as_u64()),
            (Some(200), Some(2))
        );
        db.execute(
            "INSERT INTO gen_metadata VALUES(1,?1)",
            [ga.encode_to_vec()],
        )
        .unwrap();
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(
            v["tokensPerSecond"], 40.0,
            "证据重现时由原生数据恢复，不用旧速度"
        );
        db.execute_batch("PRAGMA journal_mode=WAL; UPDATE trajectory_meta SET cascade_id='test';")
            .unwrap();
        let file = product.join("conversations/test.db");
        assert!(file.with_extension("db-wal").exists() && file.with_extension("db-shm").exists());
        assert!(db_path(dir.path(), "test").unwrap().wal);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        assert_eq!(v["timedRequests"], 1);
        drop(db);
        assert!(db_path(dir.path(), "test").unwrap().immutable);
        read(dir.path(), "test", &w).unwrap().apply(&mut v);
        let (wal, shm) = (file.with_extension("db-wal"), file.with_extension("db-shm"));
        assert!(
            !wal.exists() && !shm.exists(),
            "只读已关闭的库不能创建配套文件"
        );
        std::fs::write(wal, []).unwrap();
        assert!(read(dir.path(), "test", &w).is_none());
        assert!(!shm.exists(), "配套文件不全时不打开原生库");
    }

    #[test]
    #[ignore = "显式指定本机原生会话、输入步骤与可选的末步水位，离线回放，不请求模型"]
    fn replay_native_request_metrics() {
        let root = PathBuf::from(std::env::var_os("ELVES_REPLAY_GEMINI_ROOT").unwrap());
        let id = std::env::var("ELVES_REPLAY_AGY_ID").unwrap();
        let start: u64 = std::env::var("ELVES_REPLAY_USER_STEP")
            .unwrap()
            .parse()
            .unwrap();
        let end = std::env::var("ELVES_REPLAY_LAST_STEP")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(u64::MAX);
        let snap = super::super::transcript_metrics::read(&root, &id)
            .unwrap()
            .unwrap();
        let steps: Vec<_> = snap.request_steps[&start]
            .iter()
            .copied()
            .filter(|w| w.step <= end)
            .collect();
        let mut metrics = json!({});
        read(&root, &id, &steps).unwrap().apply(&mut metrics);
        assert!(
            metrics["timedRequests"]
                .as_u64()
                .is_some_and(|n| n > 0 && n <= steps.len() as u64)
        );
        println!("witnesses={} final={metrics}", steps.len());
        if std::env::var_os("ELVES_REPLAY_TRACE").is_some() {
            let (mut previous, mut clears, mut drops, mut above90) = (0, 0, 0, 0);
            let (mut peak, mut peak_step) = (0.0, 0);
            for (i, w) in steps.iter().enumerate() {
                let mut point = json!({});
                if let Some(totals) = read(&root, &id, &steps[..=i]) {
                    totals.apply(&mut point);
                }
                let count = point["timedRequests"].as_u64().unwrap_or(0);
                let rate = point["tokensPerSecond"].as_f64();
                clears += u64::from(previous > 0 && rate.is_none());
                drops += u64::from(count < previous);
                above90 += u64::from(rate.is_some_and(|v| v >= 90.0));
                if let Some(r) = rate.filter(|r| *r > peak) {
                    (peak, peak_step) = (r, w.step);
                }
                if i == 0 {
                    println!("first={point}");
                }
                previous = count;
            }
            println!(
                "prefixes={} becameUnknown={clears} coverageDrops={drops} cumulativeAtLeast90={above90} peakStep={peak_step} peak={peak:.4}",
                steps.len()
            );
        }
    }
}
