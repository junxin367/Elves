//! 本机 Windows Claude 原生会话只读发现与快通道读取器（1:1 对应 `claude_shared.py::NativeDiscovery`）。
//!
//! 承载慢通道 `discover` 与快通道 `read_history` / `holders` / `release_holders` / `read_subagents` / `read_subagent`，
//! 通过 `tokio::io::duplex` 复用 `claude.rs` 现有 `Process` JSON 控制信道，上层同步与发现逻辑零改动。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, BufReader as AsyncBufReader, DuplexStream};
use tokio::sync::mpsc as tokio_mpsc;

use super::history::{
    NativeSubagents, is_elves_internal_title, is_valid_agent_id, native_history_updated_at,
    native_status_projection, native_time, parse_native_xml_command, real_user, truncate_chars,
};
use super::holders::{
    native_session_holders, native_session_holders_by_id, release_native_holders,
};
use super::reader::LocalSdkReader;
use super::{
    FileIdentity, NativeError, default_claude_root, file_stat, find_session_jsonl,
    is_valid_local_cwd, is_within_root, join_content_text_parts, list_all_project_jsonl,
    open_shared_read, spawn_duplex_write_pump,
};

const READER_LRU_CAP: usize = 16;

struct ScannedLog {
    identity: FileIdentity,
    offset: u64,
    mtime: u128,
    real: bool,
    native_id: String,
    title: String,
    custom_title: String,
    cwd: String,
    created_at: i64,
    updated_at: i64,
    model: String,
    effort: String,
}

pub(super) struct LocalNativeDiscovery {
    root: PathBuf,
    cli: String,
    logs: HashMap<PathBuf, ScannedLog>,
    rows: HashMap<String, Value>,
    readers: VecDeque<(String, LocalSdkReader)>,
    scanned_at: Option<Instant>,
}

impl LocalNativeDiscovery {
    pub(super) fn new(cli: impl Into<String>, root: Option<PathBuf>) -> Self {
        Self {
            root: root.unwrap_or_else(default_claude_root),
            cli: cli.into(),
            logs: HashMap::new(),
            rows: HashMap::new(),
            readers: VecDeque::new(),
            scanned_at: None,
        }
    }

    fn scan_path(&mut self, projects: &Path, path: &Path, native: &str) -> (bool, Option<Value>) {
        if !is_within_root(path, projects) {
            return (false, None);
        }
        let Ok(stat) = file_stat(path) else {
            return (false, None);
        };
        let reset = self.logs.get(path).is_none_or(|c| {
            c.identity != stat.identity
                || stat.size < c.offset
                || (stat.size == c.offset && stat.mtime_ns != c.mtime)
        });
        if reset {
            self.logs.insert(
                path.to_path_buf(),
                ScannedLog {
                    identity: stat.identity,
                    offset: 0,
                    mtime: 0,
                    real: false,
                    native_id: native.to_owned(),
                    title: String::new(),
                    custom_title: String::new(),
                    cwd: String::new(),
                    created_at: 0,
                    updated_at: 0,
                    model: String::new(),
                    effort: String::new(),
                },
            );
        }
        let cached = self.logs.get_mut(path).unwrap();
        if stat.size > cached.offset {
            let Ok(file) = open_shared_read(path) else {
                return (false, None);
            };
            let mut reader = BufReader::new(file);
            if reader.seek(SeekFrom::Start(cached.offset)).is_err() {
                return (false, None);
            }
            let mut buf = Vec::new();
            loop {
                buf.clear();
                let position = reader.stream_position().unwrap_or(cached.offset);
                let Ok(read) = reader.read_until(b'\n', &mut buf) else {
                    break;
                };
                if read == 0 {
                    break;
                }
                if !buf.ends_with(b"\n") {
                    cached.offset = position;
                    break;
                }
                cached.offset = position + read as u64;
                let Ok(row) = serde_json::from_slice::<Value>(&buf) else {
                    continue;
                };
                if !row.is_object() {
                    continue;
                }
                let kind = row.get("type").and_then(Value::as_str);
                if matches!(kind, Some("user" | "assistant"))
                    && !row.get("message").is_some_and(Value::is_object)
                {
                    continue;
                }
                if row.get("isSidechain") == Some(&Value::Bool(true))
                    || row
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or(native)
                        != native
                {
                    continue;
                }
                if kind == Some("custom-title")
                    && let Some(ct) = row.get("customTitle").and_then(Value::as_str)
                {
                    cached.custom_title =
                        truncate_chars(&elves_session_store::collapse_whitespace_text(ct), 120);
                }
                let is_real = real_user(&row);
                if is_real {
                    if row.get("parentUuid").is_some_and(Value::is_null) {
                        cached.title.clear();
                    }
                    cached.real = true;
                    if cached.title.is_empty() {
                        let content = row
                            .get("message")
                            .and_then(|m| m.get("content"))
                            .or_else(|| row.get("attachment").and_then(|a| a.get("prompt")));
                        let text = if let Some(ctrl) =
                            parse_native_xml_command(&row, &["goal", "compact"], false)
                        {
                            ctrl.get("value")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned()
                        } else if let Some(s) = content.and_then(Value::as_str) {
                            s.to_owned()
                        } else if let Some(arr) = content.and_then(Value::as_array) {
                            join_content_text_parts(arr, " ")
                        } else {
                            String::new()
                        };
                        let compact = truncate_chars(
                            &elves_session_store::collapse_whitespace_text(&text),
                            60,
                        );
                        cached.title = if compact.is_empty() {
                            "图片会话".to_owned()
                        } else {
                            compact
                        };
                    }
                    if cached.cwd.is_empty()
                        && let Some(cwd) = row.get("cwd").and_then(Value::as_str)
                        && is_valid_local_cwd(cwd)
                    {
                        cached.cwd = cwd.to_owned();
                    }
                }
                let meaningful = is_real
                    || (kind == Some("assistant")
                        && row.get("isApiErrorMessage") != Some(&Value::Bool(true)))
                    || row.get("subtype").and_then(Value::as_str) == Some("turn_duration");
                if meaningful {
                    let at = native_time(row.get("timestamp"));
                    if at > 0 {
                        cached.created_at = if cached.created_at == 0 {
                            at
                        } else {
                            cached.created_at.min(at)
                        };
                        cached.updated_at = cached.updated_at.max(at);
                    }
                    let model = if kind == Some("assistant") {
                        row.get("message")
                            .and_then(|m| m.get("model"))
                            .and_then(Value::as_str)
                    } else {
                        row.get("requestedModel").and_then(Value::as_str)
                    };
                    if let Some(m) = model
                        && !m.is_empty()
                        && m != "<synthetic>"
                    {
                        cached.model = m.to_owned();
                    }
                    if let Some(eff) = row.get("effort").and_then(Value::as_str) {
                        cached.effort = eff.to_owned();
                    }
                }
            }
        }
        cached.mtime = stat.mtime_ns;
        if !cached.real || !is_valid_local_cwd(&cached.cwd) {
            return (true, None);
        }
        let title =
            if !cached.custom_title.is_empty() && !is_elves_internal_title(&cached.custom_title) {
                cached.custom_title.clone()
            } else {
                cached.title.clone()
            };
        let row = json!({
            "nativeId": cached.native_id,
            "cwd": cached.cwd,
            "createdAt": cached.created_at,
            "updatedAt": cached.updated_at,
            "model": cached.model,
            "effort": cached.effort,
            "title": title,
            "nativeStatus": native_status_projection(&json!({}), None),
        });
        (true, Some(row))
    }

    pub(super) fn scan(&mut self, force: bool) -> Vec<Value> {
        if !force
            && self
                .scanned_at
                .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return self.rows.values().cloned().collect();
        }
        let projects = self.root.join("projects");
        let mut rows = HashMap::new();
        let mut alive = HashSet::new();
        for (path, native) in list_all_project_jsonl(&projects) {
            let (ok, row) = self.scan_path(&projects, &path, &native);
            if ok {
                alive.insert(path);
                if let Some(r) = row {
                    rows.insert(native, r);
                }
            }
        }
        self.logs.retain(|path, _| alive.contains(path));
        self.rows = rows;
        self.scanned_at = Some(Instant::now());
        self.rows.values().cloned().collect()
    }

    fn refresh_native(&mut self, native: &str) -> Result<Value, NativeError> {
        let projects = self.root.join("projects");
        let matched = find_session_jsonl(&projects, native);
        let mut latest = None;
        for path in &matched {
            let (ok, row) = self.scan_path(&projects, path, native);
            if ok && row.is_some() {
                latest = row;
            }
        }
        if let Some(row) = latest {
            self.rows.insert(native.to_owned(), row.clone());
            return Ok(row);
        }
        self.rows.remove(native);
        if matched.is_empty() {
            self.scan(true);
            if let Some(row) = self.rows.get(native) {
                return Ok(row.clone());
            }
        }
        // 与 WSL `claude_shared.py::NativeDiscovery.refresh_native` 及 `claude.rs::clear_missing_history_unread` 强联动：
        // 此处必须返回无错误码的运行时错误（映射为 HTTP 503）并使用精确文案，确保失效会话能正确消除未读而不误判为 404 已删。
        Err(NativeError::runtime(
            "本机 Claude 内没有该原生会话的有效历史",
        ))
    }

    fn get_or_create_reader(&mut self, native: &str) -> &mut LocalSdkReader {
        if let Some(pos) = self.readers.iter().position(|(id, _)| id == native)
            && let Some(entry) = self.readers.remove(pos)
        {
            self.readers.push_back(entry);
        } else {
            let reader = LocalSdkReader::new("unused", native, Some(self.root.clone()), None);
            self.readers.push_back((native.to_owned(), reader));
            while self.readers.len() > READER_LRU_CAP {
                self.readers.pop_front();
            }
        }
        &mut self.readers.back_mut().unwrap().1
    }

    pub(super) fn control(&mut self, request: &Value) -> Result<Value, NativeError> {
        let subtype = request.get("subtype").and_then(Value::as_str).unwrap_or("");
        if subtype == "initialize" {
            return Ok(json!({}));
        }
        if subtype == "discover" {
            return Ok(json!({"sessions": self.scan(true)}));
        }
        if subtype == "project_trust" {
            let Some(managed) = request.get("managed").map_or(Some(false), Value::as_bool) else {
                return Ok(json!({
                    "ok": false,
                    "code": 409,
                    "message": "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
                }));
            };
            let cwd = request.get("cwd").and_then(Value::as_str).unwrap_or("");
            let confirmed = if request.get("confirm") == Some(&Value::Bool(true)) {
                Some(
                    request
                        .get("expectedPath")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                )
            } else {
                None
            };
            return Ok(super::trust::inspect_or_confirm(cwd, managed, confirmed));
        }
        if subtype == "holders" {
            let own = parse_own_markers(request)?;
            if let Some(ids_val) = request.get("native_ids") {
                let ids_arr = ids_val
                    .as_array()
                    .filter(|a| a.len() <= 4096)
                    .ok_or_else(|| NativeError::new("EINVAL", "会话占用查询范围无效"))?;
                let mut ids = HashSet::with_capacity(ids_arr.len());
                for item in ids_arr {
                    let s = item
                        .as_str()
                        .ok_or_else(|| NativeError::new("EINVAL", "会话占用查询范围无效"))?;
                    let parsed = uuid::Uuid::parse_str(s)
                        .map_err(|_| NativeError::new("EINVAL", "会话占用查询范围无效"))?;
                    ids.insert(parsed.to_string());
                }
                let by_id = native_session_holders_by_id(&self.root, &ids, &own);
                let mut out = Map::new();
                for (id, list) in by_id {
                    out.insert(id, Value::Bool(!list.is_empty()));
                }
                return Ok(json!({"externalWriters": Value::Object(out)}));
            }
            let native = parse_native_id(request)?;
            let list = native_session_holders(&self.root, &native, &own);
            return Ok(json!({"holders": list}));
        }
        if subtype == "release_holders" {
            let native = parse_native_id(request)?;
            let own = parse_own_markers(request)?;
            let cli = (!self.cli.is_empty()).then_some(self.cli.as_str());
            return Ok(release_native_holders(&self.root, &native, &own, cli));
        }
        if !matches!(subtype, "read_history" | "read_subagents" | "read_subagent") {
            return Err(NativeError::new(
                "EUNSUPPORTED",
                "只读发现连接不接受执行操作",
            ));
        }

        let native = parse_native_id(request)?;
        let row = self.refresh_native(&native)?;
        let root = self.root.clone();
        let reader = self.get_or_create_reader(&native);

        if matches!(subtype, "read_subagents" | "read_subagent") {
            if reader.session.subagents.is_none() {
                reader.session.subagents = Some(NativeSubagents::new(&root, &native)?);
            }
            let subagents = reader.session.subagents.as_mut().unwrap();
            if subtype == "read_subagents" {
                return Ok(json!({"agents": subagents.collect(None, false)?}));
            }
            let identity = request
                .get("agent_id")
                .and_then(Value::as_str)
                .filter(|id| is_valid_agent_id(id))
                .ok_or_else(|| NativeError::new("EINVAL", "原生子代理 ID 无效"))?;
            let include_messages = request.get("include_messages") == Some(&Value::Bool(true));
            let mut list = subagents.collect(Some(identity), include_messages)?;
            let first = list
                .drain(..)
                .next()
                .ok_or_else(|| NativeError::new("ENOENT", "当前主会话没有该原生子代理记录"))?;
            return Ok(json!({"agent": first}));
        }

        // read_history
        if let Some(clients_obj) = request.get("clients").and_then(Value::as_object) {
            for (k, v) in clients_obj {
                if let Some(s) = v.as_str() {
                    reader.session.clients.insert(k.clone(), s.to_owned());
                }
            }
        }
        reader.session.pending = request
            .get("pending")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let native_control = request
            .get("native_control")
            .cloned()
            .unwrap_or_else(|| json!({}));
        reader.session.native_commands = native_control
            .get("commands")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(prev_comp) = native_control.get("compaction").and_then(Value::as_object)
            && matches!(
                prev_comp.get("state").and_then(Value::as_str),
                Some("pending" | "running" | "unknown")
            )
        {
            reader.session.compaction = prev_comp.clone();
            reader
                .session
                .compaction
                .insert("state".to_owned(), json!("unknown"));
        }
        reader.session.restore_compaction_events(&native_control);
        reader.session.model = request
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        reader.session.restore_settings(&native_control);
        reader.read_messages();

        let history_updated = if reader.session.all_messages.is_empty() {
            native_history_updated_at(&reader.session.messages)
        } else {
            native_history_updated_at(&reader.session.all_messages)
        };
        let row_updated = row["updatedAt"].as_i64().unwrap_or(0);
        let updated_at = row_updated.max(history_updated);
        let clients_json: Map<String, Value> = reader
            .session
            .clients
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        let context_cfg = reader.session.context_configuration();
        let control_proj = reader.session.control_projection();

        Ok(json!({
            "type": "shared_snapshot",
            "native_id": native,
            "job_id": "",
            "native_status": native_status_projection(&row["nativeStatus"], Some(&reader.session.messages)),
            "messages": reader.session.messages,
            "compaction_anchor": reader.session.compaction_anchor(None),
            "history_head": reader.session.history.current_head(),
            "retired_usage": reader.session.retired_usage,
            "clients": Value::Object(clients_json),
            "pending": reader.session.pending,
            "requests": {},
            "context_configuration": context_cfg,
            "updated_at": updated_at,
            "native_control": control_proj,
        }))
    }
}

fn parse_native_id(request: &Value) -> Result<String, NativeError> {
    let raw = request
        .get("native_id")
        .and_then(Value::as_str)
        .ok_or_else(|| NativeError::new("EINVAL", "缺少原生会话 ID"))?;
    let parsed =
        uuid::Uuid::parse_str(raw).map_err(|_| NativeError::new("EINVAL", "原生会话 ID 无效"))?;
    Ok(parsed.to_string())
}

fn parse_own_markers(request: &Value) -> Result<Vec<String>, NativeError> {
    let Some(val) = request.get("own") else {
        return Ok(Vec::new());
    };
    let arr = val
        .as_array()
        .filter(|a| a.len() <= 8)
        .ok_or_else(|| NativeError::new("EINVAL", "本程序脚本标记无效"))?;
    Ok(arr
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect())
}

/// 启动进程内本机发现读取器，返回 `(writer, reader)` 双工通道，供 `claude.rs::launch_io` 直接挂载。
pub(crate) fn spawn_local_discovery_in(
    cli: String,
    root: Option<PathBuf>,
) -> anyhow::Result<(DuplexStream, DuplexStream)> {
    let (host_writer, disc_rx_pipe) = tokio::io::duplex(1 << 20);
    let (disc_tx_pipe, host_reader) = tokio::io::duplex(1 << 20);

    let (in_tx, in_rx) = std_mpsc::channel::<Option<Vec<u8>>>();
    let (out_tx, out_rx) = tokio_mpsc::unbounded_channel::<Vec<u8>>();

    tokio::spawn(async move {
        let mut reader = AsyncBufReader::new(disc_rx_pipe);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if in_tx.send(Some(line.clone())).is_err() {
                        break;
                    }
                }
            }
        }
        let _ = in_tx.send(None);
    });

    spawn_duplex_write_pump(disc_tx_pipe, out_rx);

    std::thread::Builder::new()
        .name("elves-claude-local-discovery".into())
        .spawn(move || {
            let mut discovery = LocalNativeDiscovery::new(cli, root);
            while let Ok(Some(line)) = in_rx.recv() {
                let Ok(frame) = serde_json::from_slice::<Value>(&line) else {
                    continue;
                };
                let Some(request_id) = frame.get("request_id").and_then(Value::as_str) else {
                    continue;
                };
                let req = frame.get("request").cloned().unwrap_or_else(|| json!({}));
                let response = match discovery.control(&req) {
                    Ok(val) => json!({
                        "subtype": "success",
                        "request_id": request_id,
                        "response": val,
                    }),
                    Err(err) => {
                        let mut resp = json!({
                            "subtype": "error",
                            "request_id": request_id,
                            "error": err.message,
                            "not_sent": err.code.is_some(),
                        });
                        if let Some(code) = err.code {
                            resp["code"] = json!(code);
                        }
                        resp
                    }
                };
                if let Ok(mut bytes) = serde_json::to_vec(&json!({
                    "type": "control_response",
                    "response": response,
                })) {
                    bytes.push(b'\n');
                    if out_tx.send(bytes).is_err() {
                        return;
                    }
                }
            }
        })
        .map_err(|e| anyhow::anyhow!("无法启动本机 Claude 原生发现线程：{e}"))?;

    Ok((host_writer, host_reader))
}
