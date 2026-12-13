//! 只用 Elves 所属 Codex 原生请求前后回调或精确匹配的代理记录，不用界面通知到达时间。
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, hash_map::Entry};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, params};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::request_metrics::{RequestTotals, SessionSpeedAverage};

pub const CODEX_TIMING_HOOK_ARG: &str = "--codex-request-timing-server";
const MARKER: &str = "Elves request timing";
const SERVER: &str = "elves_request_timing";
const TOOL: &str = "observe_request";
const STARTUP_SECS: u64 = 4;
const CALL_SECS: u64 = 1;
const TIMING_VERSION: u8 = 3;
const LIMIT: u64 = 65_536;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS completions(
 thread TEXT NOT NULL,turn TEXT NOT NULL,request TEXT NOT NULL,response TEXT NOT NULL,
 output INTEGER NOT NULL,micros INTEGER NOT NULL,
 PRIMARY KEY(thread,turn,request),UNIQUE(thread,turn,response)) WITHOUT ROWID;";

fn scope(home: &Path) -> String {
    elves_core::sha256_hex(
        home.canonicalize()
            .unwrap_or_else(|_| home.to_owned())
            .to_string_lossy()
            .as_ref(),
    )
}
fn db_file(dir: &Path, scope: &str) -> PathBuf {
    // v1 用 Harness 收帧时间，v2 未排除被 CLI 取消的回调；两者都不能恢复为已确认的请求时长。
    dir.join(format!(
        "codex-request-timings-v{TIMING_VERSION}-{scope}.sqlite"
    ))
}
fn toml_string(s: &str) -> String {
    toml::Value::String(s.into()).to_string()
}

fn hook_override(server: &str) -> String {
    let flags = if cfg!(windows) {
        r"C:\<session-flags>\config.toml"
    } else {
        "/<session-flags>/config.toml"
    };
    let mut groups = Vec::new();
    let mut states = Vec::new();
    for (event, key) in [
        ("PreModelRequest", "pre_model_request"),
        ("PostModelRequest", "post_model_request"),
    ] {
        // 首笔前置可能与 MCP 初始化并发：允许等一次冷启动再发 RPC；已连接后的工具调用仍只等 1 秒。
        let timeout = if event == "PreModelRequest" {
            STARTUP_SECS + CALL_SECS
        } else {
            CALL_SECS
        };
        let mut input = json!({});
        for name in [
            "hook_event_name",
            "thread_id",
            "turn_id",
            "request_id",
            "attempt_number",
            "kind",
        ] {
            input[name] = json!(format!("${{{name}}}"));
        }
        if event == "PostModelRequest" {
            input["status"] = json!("${status}");
            input["response_id"] = json!("${response_id}");
            input["output_tokens"] = json!("${token_usage.output_tokens}");
        }
        input.sort_all_objects();
        let fields = input
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| format!("{k}={}", toml_string(v.as_str().unwrap())))
            .collect::<Vec<_>>()
            .join(",");
        groups.push(format!("{event}=[{{hooks=[{{type='mcp_tool',server='{server}',tool='{TOOL}',input={{{fields}}},timeout={timeout},statusMessage='{MARKER}'}}]}}]"));
        let mut identity = json!({"event_name":key,"hooks":[{"type":"mcp_tool","server":server,"tool":TOOL,"input":input,"timeout":timeout,"statusMessage":MARKER}]});
        identity.sort_all_objects();
        let digest = elves_core::sha256_hex(&identity.to_string());
        states.push(format!(
            "{}={{trusted_hash='sha256:{digest}'}}",
            toml_string(&format!("{flags}:{key}:0:0"))
        ));
    }
    format!(
        "hooks={{{},state={{{}}}}}",
        groups.join(","),
        states.join(",")
    )
}

pub(crate) fn configure(
    cmd: &mut tokio::process::Command,
    home: &Path,
    version: Option<&crate::cli_wrapper::CodexCliVersion>,
) {
    let Some(min) = crate::cli_wrapper::parse_codex_cli_version("0.174.0") else {
        return;
    };
    if !version.is_some_and(|v| !crate::cli_wrapper::compare_codex_versions(v, &min).is_lt()) {
        return;
    }
    if let Some(exe) = crate::service::service_executable() {
        configure_at(cmd, home, &crate::paths::default_app_state_dir(), &exe);
    }
}

fn configure_at(cmd: &mut tokio::process::Command, home: &Path, dir: &Path, exe: &Path) {
    let Some(program) = exe.to_str().filter(|_| exe.is_absolute() && exe.is_file()) else {
        return;
    };
    let key = scope(home);
    if std::fs::create_dir_all(dir).is_err()
        || Connection::open(db_file(dir, &key))
            .and_then(|db| {
                db.busy_timeout(Duration::from_millis(60))?;
                db.execute_batch(SCHEMA)
            })
            .is_err()
    {
        return;
    }
    // 只给本次 app-server 配置唯一的服务名，避免合并或覆盖用户同名 MCP 的命令、地址及环境。
    let name = format!(
        "{SERVER}_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    );
    // 官方 CLI 通过 stdio 复用同一原生进程；不改用户配置，不启动 shell，不发布任何模型可调用工具。
    let server = format!(
        "mcp_servers.{name}={{command={},args=['{CODEX_TIMING_HOOK_ARG}','{key}'],env_vars=['ELVES_STATE_DIR','ELVES_USER_PROFILE'],startup_timeout_sec={STARTUP_SECS},tool_timeout_sec={CALL_SECS},required=false}}",
        toml_string(program)
    );
    cmd.arg("-c")
        .arg(server)
        .arg("-c")
        .arg(hook_override(&name));
}

pub(crate) fn is_timing_notice(frame: &Value) -> bool {
    let run = &frame["params"]["run"];
    matches!(
        frame["method"].as_str(),
        Some("hook/started" | "hook/completed")
    ) && run["source"] == "sessionFlags"
        && run["handlerType"] == "mcpTool"
        && run["statusMessage"] == MARKER
}

#[derive(Deserialize)]
struct Input {
    hook_event_name: String,
    kind: String,
    thread_id: String,
    turn_id: String,
    request_id: String,
    attempt_number: u32,
    status: Option<String>,
    response_id: Option<String>,
    output_tokens: Option<i64>,
}
#[derive(Clone, Hash, PartialEq, Eq)]
struct Attempt(String, String, String, u32);
impl Input {
    fn attempt(&self) -> Option<Attempt> {
        (self.kind == "sampling"
            && self.attempt_number != 0
            && [&self.thread_id, &self.turn_id, &self.request_id]
                .into_iter()
                .all(|id| uuid::Uuid::parse_str(id).is_ok()))
        .then(|| {
            Attempt(
                self.thread_id.clone(),
                self.turn_id.clone(),
                self.request_id.clone(),
                self.attempt_number,
            )
        })
    }
}
struct Completion {
    key: Attempt,
    pre_rpc: Value,
    response: String,
    output: i64,
    micros: u64,
}

struct Start {
    at: Instant,
    rpc: Value,
    confirmed: bool,
}
#[derive(Default)]
struct Clock {
    active: HashMap<Attempt, Option<Start>>,
}
impl Clock {
    fn begin(&mut self, p: Input, at: Instant, rpc: &Value) -> Option<Attempt> {
        let key = p.attempt()?;
        if self.active.len() >= 1024 {
            self.active.clear();
        }
        match self.active.entry(key.clone()) {
            Entry::Vacant(e) => {
                e.insert(Some(Start {
                    at,
                    rpc: rpc.clone(),
                    confirmed: false,
                }));
                Some(key)
            }
            Entry::Occupied(mut e) => {
                e.insert(None);
                None
            }
        }
    }
    fn confirm(&mut self, key: &Attempt, rpc: &Value) {
        if let Some(Some(start)) = self.active.get_mut(key)
            && start.rpc == *rpc
        {
            start.confirmed = true;
        }
    }
    fn cancel(&mut self, rpc: &Value) {
        self.active
            .retain(|_, state| !state.as_ref().is_some_and(|s| s.rpc == *rpc));
    }
    fn finish(&mut self, p: Input, at: Instant) -> Option<Completion> {
        let key = p.attempt()?;
        let start = self.active.remove(&key)??;
        if !start.confirmed || p.status.as_deref() != Some("completed") {
            return None;
        }
        let output = p
            .output_tokens
            .filter(|x| (0..=9_007_199_254_740_991).contains(x))?;
        let response = p.response_id.filter(|s| !s.is_empty() && s.len() <= 512)?;
        let micros = at
            .checked_duration_since(start.at)?
            .as_micros()
            .try_into()
            .ok()?;
        (micros > 0).then_some(Completion {
            key,
            pre_rpc: start.rpc,
            response,
            output,
            micros,
        })
    }
    #[cfg(test)]
    fn observe(&mut self, p: Input, at: Instant) -> Option<Completion> {
        if p.hook_event_name == "PreModelRequest" {
            let key = self.begin(p, at, &Value::Null)?;
            self.confirm(&key, &Value::Null);
            None
        } else {
            self.finish(p, at)
        }
    }
}
enum Receipt {
    Pre(Attempt),
    Post(Completion),
}
fn store(db: &Connection, c: &Completion) -> rusqlite::Result<usize> {
    db.execute("INSERT OR IGNORE INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
        params![c.key.0,c.key.1,c.key.2,c.response,c.output,c.micros])
}
fn writer(path: PathBuf, rx: Receiver<Completion>) {
    let Ok(db) = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE) else {
        return;
    };
    if db.busy_timeout(Duration::from_millis(100)).is_err() {
        return;
    }
    for c in rx {
        let _ = store(&db, &c);
    }
}

fn serve(
    input: impl BufRead,
    mut out: impl Write,
    tx: &SyncSender<Completion>,
) -> std::io::Result<()> {
    let mut input = input;
    let mut buf = Vec::new();
    let mut clock = Clock::default();
    let mut receipts: HashMap<String, (Value, Receipt)> = HashMap::new();
    let mut sequence = 0u64;
    loop {
        buf.clear();
        if input.by_ref().take(LIMIT + 1).read_until(b'\n', &mut buf)? == 0
            || buf.len() as u64 > LIMIT
        {
            return Ok(());
        }
        let received = Instant::now();
        let Ok(frame) = serde_json::from_slice::<Value>(&buf) else {
            return Ok(());
        };
        if frame["method"] == "notifications/cancelled" {
            if let Some(rpc) = frame["params"].get("requestId") {
                clock.cancel(rpc);
                receipts.retain(|_, (id, receipt)| {
                    id != rpc && !matches!(receipt, Receipt::Post(c) if c.pre_rpc == *rpc)
                });
            }
            continue;
        }
        let Some(id) = frame
            .get("id")
            .filter(|id| id.is_number() || id.as_str().is_some_and(|s| s.len() <= 256))
        else {
            continue;
        };
        if frame.get("method").is_none() {
            if let Some((rpc, receipt)) = id.as_str().and_then(|id| receipts.remove(id))
                && frame["result"].is_object()
                && frame["error"].is_null()
            {
                match receipt {
                    Receipt::Pre(key) => clock.confirm(&key, &rpc),
                    Receipt::Post(c) => {
                        let _ = tx.try_send(c);
                    }
                }
            }
            continue;
        }
        let mut receipt = None;
        let result = match frame["method"].as_str() {
            Some("initialize") => Some(
                json!({"protocolVersion":match frame["params"]["protocolVersion"].as_str(){
                Some("2024-11-05")=>"2024-11-05",Some("2025-03-26")=>"2025-03-26",Some("2025-06-18")=>"2025-06-18",_=>"2025-11-25"},
                "capabilities":{"tools":{}},"serverInfo":{"name":SERVER,"version":env!("CARGO_PKG_VERSION")}}),
            ),
            Some("ping") => Some(json!({})),
            Some("tools/list") => Some(json!({"tools":[]})),
            Some("tools/call") if frame["params"]["name"] == TOOL => {
                if let Ok(p) = serde_json::from_value::<Input>(frame["params"]["arguments"].clone())
                {
                    if p.hook_event_name == "PreModelRequest" {
                        receipt = clock.begin(p, Instant::now(), id).map(Receipt::Pre);
                    } else if p.hook_event_name == "PostModelRequest" {
                        receipt = clock.finish(p, received).map(Receipt::Post);
                    }
                }
                Some(json!({"content":[]}))
            }
            _ => None,
        };
        let reply = match result {
            Some(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            None => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unknown RPC method"}})
            }
        };
        serde_json::to_writer(&mut out, &reply)?;
        out.write_all(b"\n")?;
        // 先回工具调用，再异步 ping 确认同一条 stdio 的往返顺序。积压时 pre/post 可连续到达，
        // 但已取消或未在 post 前确认的 pre 绝不配对；post 也须确认后才入库，两个 ping 都不计时。
        if let Some(receipt) = receipt {
            if receipts.len() >= 1024 {
                receipts.clear();
            }
            sequence = sequence.wrapping_add(1);
            let token = format!("elves-timing-{sequence}");
            serde_json::to_writer(
                &mut out,
                &json!({"jsonrpc":"2.0","id":token,"method":"ping","params":{}}),
            )?;
            out.write_all(b"\n")?;
            receipts.insert(token, (id.clone(), receipt));
        }
        out.flush()?;
    }
}
pub fn run_codex_timing_hook(key: &str) {
    if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return;
    }
    let path = db_file(&crate::paths::default_app_state_dir(), key);
    let (tx, rx) = sync_channel(128);
    let Ok(worker) = std::thread::Builder::new()
        .name("elves-request-timing".into())
        .spawn(move || writer(path, rx))
    else {
        return;
    };
    let _ = serve(
        std::io::stdin().lock(),
        std::io::BufWriter::new(std::io::stdout().lock()),
        &tx,
    );
    drop(tx);
    let _ = worker.join();
}

pub(crate) struct CodexTotals {
    totals: RequestTotals,
    source: &'static str,
}
impl CodexTotals {
    pub(crate) fn apply(&self, metrics: &mut Value) {
        if metrics.is_object() {
            self.totals.apply(metrics);
            metrics["requestTimingSource"] = json!(self.source);
            metrics["requestTimingVersion"] = json!(TIMING_VERSION);
        }
    }
}
pub(crate) struct CodexSessionTiming {
    pub(crate) current: Option<CodexTotals>,
    /// 当 `current_turn` 尚无请求计时（例如临时侧边发起新轮尚未产出首笔完成请求）时，
    /// 同步返回 `fallback_turn`（上一轮）的计时，避免覆盖上一轮快照导致底栏速度闪失。
    pub(crate) fallback: Option<CodexTotals>,
    pub(crate) session_avg: SessionSpeedAverage,
}

#[cfg(test)]
fn client_rows(
    dir: &Path,
    home: &Path,
    thread: &str,
    turn: &str,
) -> rusqlite::Result<BTreeMap<String, (u64, u64)>> {
    let db =
        Connection::open_with_flags(db_file(dir, &scope(home)), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::ZERO)?;
    let mut stmt =
        db.prepare("SELECT response,output,micros FROM completions WHERE thread=?1 AND turn=?2")?;
    stmt.query_map([thread, turn], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?
        .collect()
}
fn client_thread_rows(
    dir: &Path,
    home: &Path,
    thread: &str,
) -> rusqlite::Result<BTreeMap<String, BTreeMap<String, (u64, u64)>>> {
    let db =
        Connection::open_with_flags(db_file(dir, &scope(home)), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::ZERO)?;
    let mut stmt =
        db.prepare("SELECT turn,response,output,micros FROM completions WHERE thread=?1")?;
    let mut by_turn: BTreeMap<String, BTreeMap<String, (u64, u64)>> = BTreeMap::new();
    let rows = stmt.query_map([thread], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)?,
        ))
    })?;
    for row in rows {
        // 按行容错：跳过字段异常的脏行，避免单行损坏导致整线程历史计时全部失效。
        let Ok((turn, response, output, micros)) = row else {
            continue;
        };
        if let (Ok(output), Ok(micros)) = (u64::try_from(output), u64::try_from(micros)) {
            by_turn
                .entry(turn)
                .or_default()
                .insert(response, (output, micros));
        }
    }
    Ok(by_turn)
}
fn combine(
    mut client: BTreeMap<String, (u64, u64)>,
    proxy: BTreeMap<String, (u64, u64, Option<u64>)>,
) -> Option<CodexTotals> {
    let mut totals = RequestTotals::default();
    let has_proxy = !proxy.is_empty();
    for (id, (out, ms, first_ms)) in proxy {
        client.remove(&id);
        let first_us = first_ms.and_then(|v| v.checked_mul(1000));
        totals.add_with_first_token(out, ms.checked_mul(1000)?, first_us, 1)?;
    }
    let source = match (has_proxy, client.is_empty()) {
        (true, true) => "proxy",
        (true, false) => "mixed",
        (false, false) => "client",
        _ => return None,
    };
    for (out, us) in client.into_values() {
        totals.add(out, us, 1)?;
    }
    Some(CodexTotals { totals, source })
}
#[cfg(test)]
pub(crate) fn read(
    dir: &Path,
    home: &Path,
    thread: &str,
    turn: &str,
    witnesses: Option<&BTreeMap<String, Option<u64>>>,
) -> Option<CodexTotals> {
    let mut expected = witnesses.cloned().unwrap_or_default();
    let mut client = client_rows(dir, home, thread, turn).unwrap_or_default();
    client.retain(|id, (out, _)| {
        let known = expected.entry(id.clone()).or_insert(Some(*out));
        if *known == Some(*out) {
            true
        } else {
            *known = None;
            false
        }
    });
    let proxy = crate::proxy_log::matched_request_timing_rows(
        &crate::paths::proxy_log_path_in(dir),
        thread,
        turn,
        &expected,
    )
    .unwrap_or_default();
    combine(client, proxy)
}

/// 读取同一会话当前轮（及可选回退轮）与所有有效历史轮次的请求计时，按用户要求（2026-12-10）计算多轮输出速度算术平均：
/// - `allowed_turns`：存在完整轮次白名单时用于过滤已回退旧轮（始终放行 `current_turn` 与 `fallback_turn`）；
/// - `excluded_turns`：明确无效轮次（如响应归属歧义、纯压缩轮），既不产出单轮也不计入均值；
/// - `excluded_from_avg`：失败/中断/取消轮次，与 Claude/Antigravity 统一口径不计入多轮平均速度。
#[allow(clippy::too_many_arguments)]
pub(crate) fn read_session(
    dir: &Path,
    home: &Path,
    thread: &str,
    current_turn: &str,
    fallback_turn: Option<&str>,
    turn_witnesses: Option<&BTreeMap<String, BTreeMap<String, Option<u64>>>>,
    allowed_turns: Option<&HashSet<String>>,
    excluded_turns: Option<&HashSet<String>>,
    excluded_from_avg: Option<&HashSet<String>>,
) -> CodexSessionTiming {
    let fallback_turn = fallback_turn.filter(|t| !t.is_empty() && *t != current_turn);
    let mut client_by_turn = client_thread_rows(dir, home, thread).unwrap_or_default();
    let mut candidates: BTreeSet<String> = client_by_turn.keys().cloned().collect();
    if let Some(witnesses) = turn_witnesses {
        candidates.extend(witnesses.keys().cloned());
    }
    if !current_turn.is_empty() {
        candidates.insert(current_turn.to_owned());
    }
    if let Some(fb) = fallback_turn {
        candidates.insert(fb.to_owned());
    }
    if let Some(allowed) = allowed_turns {
        candidates.retain(|turn| {
            turn == current_turn || fallback_turn == Some(turn.as_str()) || allowed.contains(turn)
        });
    }
    if let Some(excluded) = excluded_turns {
        candidates.retain(|turn| !excluded.contains(turn));
    }
    let mut per_turn_client: BTreeMap<String, BTreeMap<String, (u64, u64)>> = BTreeMap::new();
    let mut per_turn_expected: BTreeMap<String, BTreeMap<String, Option<u64>>> = BTreeMap::new();
    for turn in &candidates {
        let mut expected = turn_witnesses
            .and_then(|map| map.get(turn))
            .cloned()
            .unwrap_or_default();
        let mut client = client_by_turn.remove(turn).unwrap_or_default();
        client.retain(|id, (out, _)| {
            let known = expected.entry(id.clone()).or_insert(Some(*out));
            if *known == Some(*out) {
                true
            } else {
                *known = None;
                false
            }
        });
        if !expected.is_empty() {
            per_turn_expected.insert(turn.clone(), expected);
        }
        if !client.is_empty() {
            per_turn_client.insert(turn.clone(), client);
        }
    }
    let mut proxy_by_turn = crate::proxy_log::matched_thread_request_timing_rows(
        &crate::paths::proxy_log_path_in(dir),
        thread,
        &per_turn_expected,
    )
    .unwrap_or_default();
    let mut current = None;
    let mut fallback = None;
    let mut session_avg = SessionSpeedAverage::default();
    for turn in candidates {
        let client = per_turn_client.remove(&turn).unwrap_or_default();
        let proxy = proxy_by_turn.remove(&turn).unwrap_or_default();
        if let Some(totals) = combine(client, proxy) {
            if !excluded_from_avg.is_some_and(|set| set.contains(&turn)) {
                session_avg.add_turn(totals.totals);
            }
            if !current_turn.is_empty() && turn == current_turn {
                current = Some(totals);
            } else if fallback_turn == Some(turn.as_str()) {
                fallback = Some(totals);
            }
        }
    }
    CodexSessionTiming {
        current,
        fallback,
        session_avg,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: &str = "30000000-0000-4000-8000-000000000001";
    const U: &str = "30000000-0000-4000-8000-000000000002";
    const R: &str = "30000000-0000-4000-8000-000000000003";
    fn event(pre: bool, attempt: u32, status: &str) -> Input {
        serde_json::from_value(json!({"hook_event_name":if pre{"PreModelRequest"}else{"PostModelRequest"},"kind":"sampling",
            "thread_id":T,"turn_id":U,"request_id":R,"attempt_number":attempt,"response_id":"resp-1","output_tokens":473,"status":status})).unwrap()
    }
    #[test]
    fn first_pre_hook_can_wait_for_startup_without_extending_hot_tool_calls() {
        let dir = tempfile::tempdir().unwrap();
        let mut cmd = crate::process::hidden_tokio_command("fixture");
        configure_at(
            &mut cmd,
            dir.path(),
            dir.path(),
            &std::env::current_exe().unwrap(),
        );
        let flags: Vec<_> = cmd
            .as_std()
            .get_args()
            .filter_map(|v| v.to_str())
            .filter(|v| *v != "-c")
            .map(|v| v.parse::<toml::Table>().unwrap())
            .collect();
        let server = flags[0]["mcp_servers"]
            .as_table()
            .unwrap()
            .values()
            .next()
            .unwrap();
        let hooks = &flags[1]["hooks"];
        assert_eq!(server["startup_timeout_sec"].as_integer(), Some(4));
        assert_eq!(server["tool_timeout_sec"].as_integer(), Some(1));
        assert_eq!(
            hooks["PreModelRequest"][0]["hooks"][0]["timeout"].as_integer(),
            Some(5)
        );
        assert_eq!(
            hooks["PostModelRequest"][0]["hooks"][0]["timeout"].as_integer(),
            Some(1)
        );
    }
    #[test]
    fn pairs_attempt_identity_including_first_wait_and_deduplicates_success() {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(db_file(dir.path(), &scope(dir.path()))).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let mut clock = Clock::default();
        let start = Instant::now();
        let end = start + Duration::from_millis(11524);
        assert!(clock.observe(event(true, 1, ""), start).is_none());
        assert!(clock.observe(event(false, 1, "failed"), end).is_none());
        assert!(clock.observe(event(false, 2, "completed"), end).is_none());
        clock.observe(event(true, 2, ""), start);
        let c = clock.observe(event(false, 2, "completed"), end).unwrap();
        assert_eq!(store(&db, &c).unwrap(), 1);
        assert_eq!(store(&db, &c).unwrap(), 0);
        assert!(clock.observe(event(false, 2, "completed"), end).is_none());
        let mut v = json!({});
        read(dir.path(), dir.path(), T, U, None)
            .unwrap()
            .apply(&mut v);
        assert_eq!(v["requestDurationMs"], 11524.0);
        assert_eq!(v["requestTimingSource"], "client");
        assert_eq!(v["timedRequests"], 1);
        assert_eq!(v["timedOutputTokens"], 473);
        assert!(read(dir.path(), dir.path(), T, "other", None).is_none());
        clock.observe(event(true, 3, ""), start);
        clock.observe(event(true, 3, ""), start);
        assert!(clock.observe(event(false, 3, "completed"), end).is_none());
        assert!(
            read(
                dir.path(),
                dir.path(),
                T,
                U,
                Some(&BTreeMap::from([("resp-1".into(), Some(474))]))
            )
            .is_none()
        );
        let witnesses = BTreeMap::from([("resp-1".into(), Some(473))]);
        db.execute("DELETE FROM completions", []).unwrap();
        assert!(read(dir.path(), dir.path(), T, U, Some(&witnesses)).is_none());
        assert_eq!(
            witnesses["resp-1"],
            Some(473),
            "计时账本清空不删除转录的输出证据"
        );
        store(&db, &c).unwrap();
        let mut restored = json!({});
        read(dir.path(), dir.path(), T, U, Some(&witnesses))
            .unwrap()
            .apply(&mut restored);
        assert_eq!(restored, v, "恢复同一证据时应得到相同速度");
    }
    #[test]
    fn exact_proxy_durations_replace_only_the_same_client_responses() {
        let client = BTreeMap::from([
            ("a".into(), (40, 4_000_000)),
            ("b".into(), (100, 2_600_000)),
        ]);
        let mut m = json!({});
        combine(
            client.clone(),
            BTreeMap::from([("a".into(), (40, 1500, Some(300)))]),
        )
        .unwrap()
        .apply(&mut m);
        assert_eq!(m["timedRequests"], 2);
        assert_eq!(m["requestDurationMs"], 4100.0);
        assert_eq!(m["timedOutputTokens"], 140);
        assert_eq!(m["requestTimingSource"], "mixed");
        assert!(
            m.get("avgFirstTokenMs").is_none(),
            "混合来源缺客户端首字时不冒充整批平均首字"
        );
        combine(
            client,
            BTreeMap::from([
                ("a".into(), (40, 1500, Some(300))),
                ("b".into(), (100, 2490, Some(500))),
            ]),
        )
        .unwrap()
        .apply(&mut m);
        assert_eq!(m["requestTimingSource"], "proxy");
        assert_eq!(m["requestDurationMs"], 3990.0);
        assert_eq!(m["avgFirstTokenMs"], 400);
    }
    #[test]
    fn session_average_speed_computes_arithmetic_mean_across_allowed_turns() {
        let dir = tempfile::tempdir().unwrap();
        let db = Connection::open(db_file(dir.path(), &scope(dir.path()))).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        // turn-1：两步合计 300tk / 3s = 100 tk/s
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-1", "req-1", "resp-1", 100i64, 1_000_000i64],
        ).unwrap();
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-1", "req-2", "resp-2", 200i64, 2_000_000i64],
        ).unwrap();
        // 单轮有效时同样输出平均速度
        let single = read_session(
            dir.path(),
            dir.path(),
            T,
            "turn-1",
            None,
            None,
            None,
            None,
            None,
        );
        let mut single_val = json!({});
        single.current.as_ref().unwrap().apply(&mut single_val);
        single.session_avg.apply(&mut single_val);
        assert_eq!(single_val["tokensPerSecond"], 100.0);
        assert_eq!(single_val["avgTokensPerSecond"], 100.0);
        assert_eq!(single_val["avgSpeedTurns"], 1);

        // turn-2：40tk / 1s = 40 tk/s；算术平均 = (100 + 40) / 2 = 70 tk/s（加权则是 340/4 = 85 tk/s）
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-2", "req-3", "resp-3", 40i64, 1_000_000i64],
        ).unwrap();
        // 0 输出轮次不参与平均速度
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-zero", "req-z", "resp-z", 0i64, 1_000_000i64],
        ).unwrap();
        // 已中止轮次 turn-aborted 不进平均速度；冲突/压缩轮 turn-excluded 彻底排除
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-aborted", "req-a", "resp-a", 500i64, 1_000_000i64],
        ).unwrap();
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-excluded", "req-e", "resp-e", 600i64, 1_000_000i64],
        ).unwrap();
        // 已回退的旧轮 turn-stale：900tk / 1s = 900 tk/s，经 allowed_turns 过滤后不得计入
        db.execute(
            "INSERT INTO completions(thread,turn,request,response,output,micros) VALUES(?1,?2,?3,?4,?5,?6)",
            params![T, "turn-stale", "req-4", "resp-4", 900i64, 1_000_000i64],
        ).unwrap();
        let allowed = HashSet::from([
            "turn-1".to_owned(),
            "turn-2".to_owned(),
            "turn-zero".to_owned(),
            "turn-aborted".to_owned(),
            "turn-excluded".to_owned(),
        ]);
        let excluded = HashSet::from(["turn-excluded".to_owned()]);
        let excluded_avg = HashSet::from(["turn-aborted".to_owned()]);
        let multi = read_session(
            dir.path(),
            dir.path(),
            T,
            "turn-2",
            None,
            None,
            Some(&allowed),
            Some(&excluded),
            Some(&excluded_avg),
        );
        let mut multi_val = json!({});
        multi.current.as_ref().unwrap().apply(&mut multi_val);
        multi.session_avg.apply(&mut multi_val);
        assert_eq!(multi_val["tokensPerSecond"], 40.0);
        assert_eq!(multi_val["avgTokensPerSecond"], 70.0);
        assert_eq!(multi_val["avgSpeedTurns"], 2);

        // 新轮 turn-new 尚无请求计时时，通过 fallback_turn 同步取回上一轮 turn-2 的速度，防止底栏速度闪失。
        let pending_new = read_session(
            dir.path(),
            dir.path(),
            T,
            "turn-new",
            Some("turn-2"),
            None,
            Some(&allowed),
            Some(&excluded),
            Some(&excluded_avg),
        );
        assert!(pending_new.current.is_none());
        let mut fb_val = json!({});
        pending_new.fallback.as_ref().unwrap().apply(&mut fb_val);
        pending_new.session_avg.apply(&mut fb_val);
        assert_eq!(fb_val["tokensPerSecond"], 40.0);
        assert_eq!(fb_val["avgTokensPerSecond"], 70.0);
        assert_eq!(fb_val["avgSpeedTurns"], 2);
    }
    fn wire_frames(events: &[&str]) -> String {
        let args =
            json!({"thread_id":T,"turn_id":U,"request_id":R,"attempt_number":1,"kind":"sampling"});
        let mut pre = args.clone();
        pre["hook_event_name"] = json!("PreModelRequest");
        let mut post = args;
        post["hook_event_name"] = json!("PostModelRequest");
        post["output_tokens"] = json!(473);
        post["response_id"] = json!("resp-1");
        post["status"] = json!("completed");
        events.iter().map(|e| {
            let row = match *e {
                "list" => json!({"id":1,"method":"tools/list","params":{}}),
                "pre" => json!({"id":2,"method":"tools/call","params":{"name":TOOL,"arguments":pre}}),
                "post" => json!({"id":3,"method":"tools/call","params":{"name":TOOL,"arguments":post}}),
                "cancel-pre" | "cancel-post" => json!({"method":"notifications/cancelled","params":{"requestId":if *e=="cancel-pre"{2}else{3}}}),
                "ack-pre" | "ack-post" => json!({"id":if *e=="ack-pre"{"elves-timing-1"}else{"elves-timing-2"},"result":{}}),
                _ => panic!("unknown fixture event"),
            };
            format!("{row}\n")
        }).collect()
    }
    #[test]
    fn receipts_do_not_publish_tools_or_wait_for_storage() {
        let frames = wire_frames(&["list", "pre", "ack-pre", "post", "ack-post"]);
        let (tx, _reader) = sync_channel(0);
        let mut out = Vec::new();
        serve(frames.as_bytes(), &mut out, &tx).unwrap();
        let rows: Vec<Value> = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(rows[0]["result"]["tools"], json!([]));
        assert_eq!(rows[3]["result"]["content"], json!([]));
        assert_eq!(rows[4]["method"], "ping");
    }
    #[test]
    fn queued_cancelled_or_unconfirmed_calls_never_report_compressed_intervals() {
        let replay = |events: &[&str]| {
            let (tx, rx) = sync_channel(4);
            serve(wire_frames(events).as_bytes(), Vec::new(), &tx).unwrap();
            rx.try_iter().map(|c| c.output).collect::<Vec<_>>()
        };
        assert!(
            replay(&[
                "pre",
                "cancel-pre",
                "post",
                "cancel-post",
                "ack-pre",
                "ack-post"
            ])
            .is_empty()
        );
        assert!(
            replay(&["pre", "post", "ack-pre", "ack-post"]).is_empty(),
            "即使没有取消回执，成批到达的前后钩子也不是有效边界"
        );
        assert!(replay(&["pre", "ack-pre", "post", "cancel-post", "ack-post"]).is_empty());
        assert!(replay(&["pre", "ack-pre", "post", "cancel-pre", "ack-post"]).is_empty());
        assert!(replay(&["pre", "ack-pre", "post"]).is_empty());
        assert_eq!(
            replay(&["pre", "ack-pre", "post", "ack-post", "ack-post"]),
            [473]
        );
        assert_eq!(
            replay(&[
                "pre",
                "ack-pre",
                "post",
                "ack-post",
                "pre",
                "cancel-pre",
                "post",
                "cancel-post"
            ]),
            [473],
            "后一笔被取消不能清掉此前已确认的输出"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "显式指定本机 CLI、调试客户端；仅访问测试内的回环上游"]
    async fn native_codex_loopback_settles_before_the_turn_finishes() {
        use axum::{Router, routing::post};
        use std::sync::{
            Arc, Mutex,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir(&home).unwrap();
        std::fs::write(home.join("config.toml"), "[hooks]\nPreModelRequest=[{hooks=[{type='command',command='echo fixture',statusMessage='existing-fixture-marker'}]}]\n").unwrap();
        let ids = Arc::new(Mutex::new((String::new(), String::new())));
        let observed = Arc::new(Mutex::new(Vec::new()));
        let count = Arc::new(AtomicUsize::new(0));
        let state = dir.path().to_owned();
        let handler = {
            let home = home.clone();
            let ids = ids.clone();
            let observed = observed.clone();
            move || {
                let n = count.fetch_add(1, Ordering::SeqCst) + 1;
                let state = state.clone();
                let home = home.clone();
                let ids = ids.clone();
                let observed = observed.clone();
                async move {
                    let received = Instant::now();
                    let (t, u) = ids.lock().unwrap().clone();
                    tokio::time::sleep(Duration::from_millis(if n == 1 { 900 } else { 1400 }))
                        .await;
                    let before = client_rows(&state, &home, &t, &u).unwrap_or_default().len();
                    let response = format!("resp_fixture_{n}");
                    let item = if n == 1 {
                        json!({"type":"function_call","id":"fc_a","call_id":"call_a","name":"fixture_noop","arguments":"{}"})
                    } else {
                        json!({"type":"message","id":"msg_b","role":"assistant","content":[{"type":"output_text","text":"ok"}]})
                    };
                    let output = if n == 1 { 40 } else { 100 };
                    let frames = [
                        json!({"type":"response.created","response":{"id":response}}),
                        json!({"type":"response.output_item.done","output_index":0,"item":item}),
                        json!({"type":"response.completed","response":{"id":response,"model":"gpt-5.4","status":"completed","output":[item],
                            "usage":{"input_tokens":20,"output_tokens":output,"total_tokens":20+output}}}),
                    ];
                    let sse = frames
                        .iter()
                        .map(|f| format!("event: {}\ndata: {f}\n\n", f["type"].as_str().unwrap()))
                        .collect::<String>();
                    observed
                        .lock()
                        .unwrap()
                        .push((before, received.elapsed().as_micros() as u64));
                    (
                        [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                        sse,
                    )
                }
            }
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route("/v1/responses", post(handler)),
            )
            .await
            .unwrap()
        });
        let mut cmd =
            crate::process::hidden_tokio_command(std::env::var_os("ELVES_REPLAY_CODEX").unwrap());
        cmd.env_clear();
        for key in [
            "SystemRoot",
            "PATH",
            "PATHEXT",
            "COMSPEC",
            "TEMP",
            "TMP",
            "ProgramFiles",
        ] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        cmd.env("CODEX_HOME",&home).env("USERPROFILE",dir.path()).env("ELVES_STATE_DIR",dir.path()).current_dir(dir.path())
            .args(["app-server","-c","model_provider='fixture'","-c",&format!("model_providers.fixture={{name='fixture',base_url='http://127.0.0.1:{port}/v1',wire_api='responses',requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}}")]);
        configure_at(
            &mut cmd,
            &home,
            dir.path(),
            Path::new(&std::env::var_os("ELVES_REPLAY_CLIENT").unwrap()),
        );
        let mut child = cmd
            .kill_on_drop(true)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut notices = Vec::new();
        let mut next = Some(
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"elves-harness-probe","version":"1"},"capabilities":{"experimentalApi":true}}}),
        );
        tokio::time::timeout(Duration::from_secs(40),async {
            loop {
                if let Some(req)=next.take(){input.write_all(format!("{req}\n").as_bytes()).await.unwrap();}
                let f:Value=serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();assert!(f["error"].is_null());
                match f["id"].as_u64() {
                    Some(1)=>{input.write_all(b"{\"method\":\"initialized\",\"params\":{}}\n").await.unwrap();
                        next=Some(json!({"id":4,"method":"hooks/list","params":{"cwds":[dir.path()]}}));}
                    Some(4)=>{
                        let listing = &f["result"];
                        assert!(listing.to_string().contains("existing-fixture-marker"),"已有用户钩子必须保留：{listing}");
                        assert_eq!(listing["data"][0]["hooks"].as_array().unwrap().iter().filter(|h|
                            h["source"]=="sessionFlags" && h["statusMessage"]==MARKER && h["trustStatus"]=="trusted").count(),2,"前后钩子都应受信：{listing}");
                        next=Some(json!({"id":2,"method":"thread/start","params":{"model":"gpt-5.4","modelProvider":"fixture","cwd":dir.path(),"approvalPolicy":"never","sandbox":"read-only","ephemeral":true}}));}
                    Some(2)=>next=Some(json!({"id":3,"method":"turn/start","params":{"threadId":f["result"]["thread"]["id"],"input":[{"type":"text","text":"test"}]}})),
                    _=>()
                }
                if f["method"]=="turn/started" {
                    *ids.lock().unwrap()=(f["params"]["threadId"].as_str().unwrap().into(),f["params"]["turn"]["id"].as_str().unwrap().into());
                }
                // 仅收集测试失败诊断，不向计时器投递任何 Harness 通知。
                if f["method"]=="hook/completed" && is_timing_notice(&f) {
                    let r=&f["params"]["run"];
                    notices.push(json!([r["eventName"],r["status"],r["durationMs"],r["entries"]]));
                }
                if f["method"]=="mcpServer/startupStatus/updated" && f["params"]["error"].is_string() {
                    notices.push(json!([f["method"],f["params"]["error"]]));
                }
                if f["method"]=="turn/completed"{break}
            }
        }).await.unwrap();
        let (t, u) = ids.lock().unwrap().clone();
        let rows = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let rows = client_rows(dir.path(), &home, &t, &u).unwrap_or_default();
                if rows.len() == 2 {
                    break rows;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("完整配对的两笔请求未写入独立计时库，钩子诊断：{notices:?}"));
        drop(input);
        let _ = child.kill().await;
        server.abort();
        let _ = server.await;
        let actual = observed.lock().unwrap();
        assert_eq!(actual.len(), 2);
        assert_eq!(
            actual[1].0, 1,
            "第二笔尚未响应、本轮未结束时，第一笔已经可以读取"
        );
        let mut index = String::from("{\"format\":\"elves-proxy-index\",\"version\":1}\n");
        for (i, &(_, us)) in actual.iter().enumerate() {
            let rid = format!("resp_fixture_{}", i + 1);
            let (out, client) = rows[&rid];
            assert!(client >= us, "客户端完整边界不得短于模拟服务实际处理时间");
            index += &format!(
                "{}\n",
                json!({"id":format!("index-{i}"),"threadId":t,"turnId":u,"confirmedResponseModel":[rid,"gpt-5.4"],"state":"completed","outcome":"succeeded","timestampMs":1+i,"method":"POST","path":"/v1/responses","stream":true,"requestBytes":1,"statusCode":200,"compactionRequested":false,"fallbackCount":0,"outputTokens":out,"durationMs":(us+500)/1000})
            );
        }
        let mut client = json!({});
        read(dir.path(), &home, &t, &u, None)
            .unwrap()
            .apply(&mut client);
        std::fs::write(crate::paths::proxy_log_path_in(dir.path()), index).unwrap();
        let mut proxy = json!({});
        read(dir.path(), &home, &t, &u, None)
            .unwrap()
            .apply(&mut proxy);
        assert_eq!(client["requestTimingSource"], "client");
        assert_eq!(proxy["requestTimingSource"], "proxy");
        for v in [&client, &proxy] {
            assert_eq!(v["timedRequests"], 2);
            assert_eq!(v["timedOutputTokens"], 140);
        }
        let expected = actual.iter().map(|&(_, us)| us).sum::<u64>() as f64 / 1000.0;
        assert!((proxy["requestDurationMs"].as_f64().unwrap() - expected).abs() <= 1.0);
        std::fs::write(
            crate::paths::proxy_log_path_in(dir.path()),
            "{\"format\":\"elves-proxy-index\",\"version\":1}\n",
        )
        .unwrap();
        let mut trimmed = json!({});
        read(dir.path(), &home, &t, &u, None)
            .unwrap()
            .apply(&mut trimmed);
        assert_eq!(
            trimmed, client,
            "仅代理索引清空时回到原来的客户端两笔，不清空输出或重复结算"
        );
        println!("upstreamMs={expected:.2} client={client} proxy={proxy}");
    }
}
