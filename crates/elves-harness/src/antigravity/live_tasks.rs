//! Antigravity 运行中后台 Shell 命令双证据实时识别与 `task-<step>.log` 安全有界尾读（OPT-036 方案 A，2026-12-23 收紧边界）。
//!
//! 识别与安全边界（严格对齐 Claude `local_bash` `run_in_background: true` 显式后台语义）：
//! 1. 严格排除普通同步执行窗口（`WaitMsBeforeAsync` 内无后台任务回执）、`schedule` 定时器、`invoke_subagent`，
//!    以及所有 `IsDaemon != true` 的普通慢命令（即使耗时跨过 `WaitMsBeforeAsync` 或模型在同一轮中途输出无工具进度提示文本）；
//! 2. 显式守护意图 + 双证据交叉核验：
//!    - 原生后台身份与显式守护证据：本地 `transcript[_full].jsonl` 已落盘 `IsDaemon: true` 的 `run_command` `GENERIC(RUNNING)` 启动回执
//!      `Tool is running as a background task with task id: <native_id>/task-<step>`，且未落盘对应终态 `<SYSTEM_MESSAGE>`、同步骤终态 `GENERIC` 或全局停止通知；
//!    - 实时连接存活与时序归属证据：会话挂载存活 `ActiveRuntime`（`active_turn_id` 非空），按当前活跃轮次全部 `commandExecution`
//!      时间序先核销已进入终态的同名旧调用，确认该后台命令对应的 ACP 条目仍处于 `status == "inProgress"`（杜绝同名重跑假阳性）；
//! 3. 毫秒级清零：进程退出触发 `tool_call_update(completed/failed)`、轮次收尾或连接断开即刻归零为 `[]`，不持久化运行态缓存；
//! 4. 详情实时日志：固定 `canStop: false`，经 `safe_descendant_path_checked` 逐级拦截符号链接与 NTFS Junction 后，
//!    按 UTF-8 字符边界只读 `brain/<native_id>/.system_generated/tasks/task-<step>.log` 末尾最多 `64 KiB`。

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;

/// 运行中后台任务详情日志单次最大尾读字节数（64 KiB）。
pub(super) const LIVE_TASK_LOG_TAIL_BYTES: usize = 64 * 1024;
/// 冷扫描超大本地转录文件的有界读取窗口上限（32 MiB）。
const MAX_COLD_TRANSCRIPT_SCAN_BYTES: u64 = 32 * 1024 * 1024;
/// 宿主机 ACP 事件时钟与本机/WSL 原生转录 `Created At:` 的最大容忍时钟偏差（2 秒）。
const CLOCK_SKEW_TOLERANCE_MS: u64 = 2_000;
const PRODUCT_SCAN_ORDER: [&str; 3] = ["antigravity-cli", "antigravity", "antigravity-ide"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct OpenShellLaunch {
    pub task_id: String,
    pub step: u64,
    pub command: String,
    pub original_command: String,
    pub started_at_ms: Option<u64>,
}

#[derive(Clone, Debug)]
struct PendingBatch {
    start_step: u64,
    step: u64,
    single_step: Option<u64>,
    calls: Vec<task_notices::Launch>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TurnCommandSnapshot {
    command: String,
    explicit_task_id: Option<String>,
    in_progress: bool,
    started_at_ms: Option<u64>,
    completed_at_ms: Option<u64>,
}

#[derive(Clone, Default)]
pub(super) struct LiveShellScanner {
    native_id: String,
    file_path: PathBuf,
    cursor_offset: u64,
    user_input_steps: BTreeMap<u64, Option<u64>>,
    batch: Option<PendingBatch>,
    open_shells: BTreeMap<u64, OpenShellLaunch>,
}

#[derive(Default)]
pub(super) struct ThreadLiveTaskEntry {
    scanner: LiveShellScanner,
    active_shells: Vec<OpenShellLaunch>,
    recheck_gen: u64,
}

impl LiveShellScanner {
    fn reset(&mut self, native_id: &str, file_path: PathBuf) {
        self.native_id = native_id.to_owned();
        self.file_path = file_path;
        self.cursor_offset = 0;
        self.user_input_steps.clear();
        self.batch = None;
        self.open_shells.clear();
    }

    pub(super) fn observe_row(&mut self, row: &Value) {
        let Some(step) = row["step_index"].as_u64() else {
            self.batch = None;
            return;
        };
        let kind = row["type"].as_str();
        if kind == Some("USER_INPUT") {
            let new_ts = elves_core::rfc3339_field_ms(row, "created_at");
            if let Some((&cut_step, &existing_ts)) = self.user_input_steps.range(step..).next()
                && local_store::is_user_input_rewind(step, existing_ts, new_ts)
            {
                let _ = self.user_input_steps.split_off(&cut_step);
                let _ = self.open_shells.split_off(&step);
                self.batch = None;
            }
            self.user_input_steps.insert(step, new_ts);
        }

        let prev_batch = self.batch.take();
        let content_truncated = subagents::entry_content_truncated(row);
        let tool_calls_truncated = row["truncated_fields"]
            .as_array()
            .is_some_and(|fields| fields.iter().any(|v| v == "tool_calls"));
        if tool_calls_truncated
            || (content_truncated
                && !matches!(
                    kind,
                    Some("GENERIC" | "PLANNER_RESPONSE" | "SYSTEM_MESSAGE")
                ))
        {
            return;
        }

        let content = row["content"].as_str().unwrap_or("");
        if kind == Some("PLANNER_RESPONSE")
            && row["source"] == "MODEL"
            && row["status"] == "DONE"
            && row["model"].as_str().is_some_and(|m| !m.is_empty())
        {
            let calls = row["tool_calls"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            self.batch = Some(PendingBatch {
                start_step: step.saturating_add(1),
                step,
                single_step: (calls.len() == 1).then(|| step.checked_add(1)).flatten(),
                calls: calls
                    .iter()
                    .filter_map(task_notices::Launch::from_call)
                    .collect(),
            });
        } else if kind == Some("GENERIC")
            && row["source"] == "MODEL"
            && matches!(
                row["status"].as_str(),
                Some("RUNNING" | "DONE" | "ERROR" | "CANCELED" | "CANCELLED" | "INTERRUPTED")
            )
        {
            let status_raw = row["status"].as_str().unwrap_or("");
            let Some(mut batch) = prev_batch else {
                if status_raw != "RUNNING" {
                    self.open_shells.remove(&step);
                }
                return;
            };
            if step >= batch.start_step && step <= batch.step {
                self.batch = Some(batch);
                if status_raw != "RUNNING" {
                    self.open_shells.remove(&step);
                    return;
                }
                if content_truncated {
                    return;
                }
            } else if batch.step.checked_add(1) == Some(step) {
                batch.step = step;
                // 兼容 agy 1.6.2 同轮 16 路并发工具：前序大输出只读工具若在紧凑转录中截断 content，须保持 batch 不断链。
                if content_truncated || status_raw != "RUNNING" {
                    self.batch = Some(batch);
                    return;
                }
                self.batch = Some(batch);
            } else {
                return;
            }
            let Some(batch_ref) = self.batch.as_ref() else {
                return;
            };
            let single_step = batch_ref.single_step;
            let expected_id = format!("{}/task-{step}", self.native_id);
            let Some((launched_id, launch_created_ms)) =
                task_notices::parse_launch_id_and_created_at(content)
            else {
                return;
            };
            if launched_id != expected_id || self.open_shells.contains_key(&step) {
                return;
            }
            let description = task_notices::extract_launch_description(content);
            let chosen_command = task_notices::resolve_batch_launch(
                &batch_ref.calls,
                description,
                single_step == Some(step),
                // 实时路径下游必经 cross_verify_running_shells 与内存 ACP commandExecution 二次核验，可安全兼容 PreToolUse 唯一命令改写。
                true,
                |call| call,
            )
            .and_then(|(owner_idx, launch)| match launch {
                task_notices::Launch::Command {
                    command: effective_cmd,
                    is_daemon: true,
                } => {
                    let orig_cmd = owner_idx
                        .and_then(|idx| batch_ref.calls.get(idx))
                        .and_then(|item| match item {
                            task_notices::Launch::Command { command: orig, .. } => {
                                Some(orig.clone())
                            }
                            task_notices::Launch::Timer { .. } => None,
                        })
                        .unwrap_or_else(|| effective_cmd.clone());
                    Some((effective_cmd, orig_cmd))
                }
                _ => None,
            });
            // 严格仅收录显式声明 `IsDaemon: true` 的守护 Shell 命令，彻底杜绝非守护慢命令与 schedule 定时器误亮实时后台任务胶囊。
            let Some((command, original_command)) = chosen_command else {
                return;
            };
            let started_at_ms =
                launch_created_ms.or_else(|| elves_core::rfc3339_field_ms(row, "created_at"));
            self.open_shells.insert(
                step,
                OpenShellLaunch {
                    task_id: expected_id,
                    step,
                    command,
                    original_command,
                    started_at_ms,
                },
            );
        } else if kind == Some("SYSTEM_MESSAGE")
            && row["source"] == "SYSTEM"
            && row["status"] == "DONE"
        {
            let Some((_, sender, body)) =
                subagents::parse_system_message_envelope(content, content_truncated)
            else {
                return;
            };
            if task_notices::native_stopped_all(&sender, &body) {
                self.open_shells.clear();
                return;
            }
            if let Some(settled_step) =
                task_notices::parse_task_result_step(content, &self.native_id, content_truncated)
            {
                self.open_shells.remove(&settled_step);
                // 并发工具批次执行期间若夹入前序后台任务的结算回执，同步推进 batch.step 保持后续工具不断链。
                self.batch = prev_batch
                    .filter(|b| b.step.checked_add(1) == Some(step))
                    .map(|mut b| {
                        b.step = step;
                        b
                    });
            }
        }
    }

    fn advance_from_file(&mut self, native_id: &str, path: &Path, file_len: u64) {
        if self.native_id != native_id || self.file_path != path || file_len < self.cursor_offset {
            self.reset(native_id, path.to_path_buf());
        }
        if file_len <= self.cursor_offset {
            return;
        }
        let Ok(mut file) = std::fs::File::open(path) else {
            return;
        };
        if self.cursor_offset == 0 && file_len > MAX_COLD_TRANSCRIPT_SCAN_BYTES {
            let jump = file_len.saturating_sub(MAX_COLD_TRANSCRIPT_SCAN_BYTES);
            if file.seek(SeekFrom::Start(jump)).is_err() {
                return;
            }
            let mut reader = BufReader::new(file);
            let mut discard = Vec::new();
            let Ok(skipped) = reader.read_until(b'\n', &mut discard) else {
                return;
            };
            if skipped == 0 || !discard.ends_with(b"\n") {
                return;
            }
            self.cursor_offset = jump.saturating_add(skipped as u64);
            self.consume_complete_lines(&mut reader, file_len);
            return;
        }
        if file.seek(SeekFrom::Start(self.cursor_offset)).is_err() {
            return;
        }
        let mut reader = BufReader::new(file);
        self.consume_complete_lines(&mut reader, file_len);
    }

    fn consume_complete_lines<R: BufRead>(&mut self, reader: &mut R, max_offset: u64) {
        let mut buf = Vec::with_capacity(4096);
        while self.cursor_offset < max_offset {
            buf.clear();
            let Ok(read_bytes) = reader.read_until(b'\n', &mut buf) else {
                break;
            };
            if read_bytes == 0 || !buf.ends_with(b"\n") {
                // 尾行尚未完整刷盘（无换行符）时停在行首偏移，留待下一次事件完整读取。
                break;
            }
            self.cursor_offset = self.cursor_offset.saturating_add(read_bytes as u64);
            let trimmed = trim_ascii_bytes(&buf);
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(row) = serde_json::from_slice::<Value>(trimmed) {
                self.observe_row(&row);
            }
        }
    }
}

fn trim_ascii_bytes(bytes: &[u8]) -> &[u8] {
    let Some(first) = bytes.iter().position(|b| !b.is_ascii_whitespace()) else {
        return &[];
    };
    let last = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .unwrap_or(first);
    &bytes[first..=last]
}

fn collect_active_turn_commands(c: &Conversation) -> Vec<TurnCommandSnapshot> {
    if !c.can_accept_runtime_write() {
        return Vec::new();
    }
    let Some(active_tid) = c.active_turn_id.as_deref().filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Some(loaded) = c.turns.loaded_arc() else {
        return Vec::new();
    };
    let Some(turn) = loaded
        .iter()
        .rev()
        .find(|t| t["id"].as_str() == Some(active_tid) && t["status"] == "inProgress")
    else {
        return Vec::new();
    };
    let Some(items) = turn["items"].as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|item| item["type"] == "commandExecution")
        .map(|item| TurnCommandSnapshot {
            command: item["command"].as_str().unwrap_or("").to_owned(),
            explicit_task_id: task_notices::item_task_id(item).map(str::to_owned),
            in_progress: item["status"] == "inProgress",
            started_at_ms: item["startedAtMs"].as_u64().filter(|&t| t > 0),
            completed_at_ms: item["completedAtMs"].as_u64().filter(|&t| t > 0),
        })
        .collect()
}

fn is_causally_compatible(shell: &OpenShellLaunch, cmd: &TurnCommandSnapshot) -> bool {
    let Some(shell_bg) = shell.started_at_ms.filter(|&t| t > 0) else {
        // 无时间戳的旧转录/测试行不在无显式 ID 时借终态条目核销，避免误吞前序同名同步快命令后的真后台命令。
        return cmd.in_progress;
    };
    if let Some(cmd_start) = cmd.started_at_ms
        && cmd_start > shell_bg.saturating_add(CLOCK_SKEW_TOLERANCE_MS)
    {
        return false;
    }
    if !cmd.in_progress {
        let Some(cmd_done) = cmd.completed_at_ms else {
            return false;
        };
        if cmd_done.saturating_add(CLOCK_SKEW_TOLERANCE_MS) < shell_bg {
            return false;
        }
    }
    true
}

fn match_shells_pass(
    open_shells: &BTreeMap<u64, OpenShellLaunch>,
    turn_commands: &[TurnCommandSnapshot],
    used: &mut [bool],
    matched_by_step: &mut BTreeMap<u64, Option<OpenShellLaunch>>,
    predicate: impl Fn(&OpenShellLaunch, &TurnCommandSnapshot) -> bool,
) {
    for (step, shell) in open_shells {
        if matched_by_step.contains_key(step) {
            continue;
        }
        if let Some(pos) = turn_commands
            .iter()
            .enumerate()
            .position(|(idx, cmd)| !used[idx] && predicate(shell, cmd))
        {
            used[pos] = true;
            let entry = if turn_commands[pos].in_progress {
                let mut resolved = shell.clone();
                if !turn_commands[pos].command.is_empty() {
                    resolved.command.clone_from(&turn_commands[pos].command);
                }
                Some(resolved)
            } else {
                // 该后台句柄所属的 ACP 条目已进入终态（但 SYSTEM_MESSAGE 尚未刷盘），原地核销不外溢匹配后续同名新命令。
                None
            };
            matched_by_step.insert(*step, entry);
        }
    }
}

fn cross_verify_running_shells(
    open_shells: &BTreeMap<u64, OpenShellLaunch>,
    turn_commands: &[TurnCommandSnapshot],
) -> Vec<OpenShellLaunch> {
    if open_shells.is_empty() || !turn_commands.iter().any(|c| c.in_progress) {
        return Vec::new();
    }
    let mut used = vec![false; turn_commands.len()];
    let mut matched_by_step = BTreeMap::new();

    // 第一轮：优先精确配对已携带原生 taskId 的 ACP commandExecution 条目（含已结束条目核销）。
    match_shells_pass(
        open_shells,
        turn_commands,
        &mut used,
        &mut matched_by_step,
        |shell, cmd| cmd.explicit_task_id.as_deref() == Some(shell.task_id.as_str()),
    );
    // 第二轮：按时间序与因果时间戳配对实际执行命令或改写前原始命令（兼容 agy 1.6.2 PreToolUse 改写，阻断同名重跑假阳性）。
    match_shells_pass(
        open_shells,
        turn_commands,
        &mut used,
        &mut matched_by_step,
        |shell, cmd| {
            cmd.explicit_task_id.is_none()
                && (cmd.command == shell.command || cmd.command == shell.original_command)
                && is_causally_compatible(shell, cmd)
        },
    );

    matched_by_step.into_values().flatten().collect()
}

pub(super) fn build_live_shell_item(shell: &OpenShellLaunch, now: u64) -> Value {
    let elapsed = shell.started_at_ms.and_then(|start| now.checked_sub(start));
    let mut obj = serde_json::Map::with_capacity(8);
    obj.insert("id".into(), json!(shell.task_id));
    obj.insert("kind".into(), json!("shell"));
    obj.insert("name".into(), json!(shell.command));
    obj.insert("command".into(), json!(shell.command));
    obj.insert("status".into(), json!("running"));
    obj.insert("canStop".into(), json!(false));
    if let Some(started) = shell.started_at_ms {
        obj.insert("startedAtMs".into(), json!(started));
    }
    obj.insert("elapsedMs".into(), json!(elapsed));
    Value::Object(obj)
}

fn check_link_escape_on_task_log(
    gemini_root: &Path,
    product: &str,
    native_id: &str,
    log_name: &str,
) -> bool {
    let components = [
        product,
        "brain",
        native_id,
        ".system_generated",
        "tasks",
        log_name,
    ];
    let mut cur = gemini_root.to_path_buf();
    for part in components {
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) if elves_core::is_link_metadata(&meta) => return true,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
    false
}

/// 经 `local_store::safe_descendant_path_checked` 安全校验后按 UTF-8 字符边界只读 `task-<step>.log` 末尾最多 64 KiB。
pub(super) fn read_live_task_log_tail(
    gemini_root: &Path,
    native_id: &str,
    step: u64,
) -> anyhow::Result<(String, bool)> {
    if !local_store::valid_native_id(native_id) {
        return Err(error(400, "后台任务所属原生会话 ID 无效"));
    }
    let log_name = format!("task-{step}.log");
    let detected = local_store::detect_session_app_data_dir(gemini_root, native_id);
    let mut candidates: Vec<&str> = Vec::with_capacity(4);
    if let Some(dir) = detected {
        candidates.push(dir);
    }
    for prod in PRODUCT_SCAN_ORDER {
        if !candidates.contains(&prod) {
            candidates.push(prod);
        }
    }

    for product in candidates {
        let components = [
            product,
            "brain",
            native_id,
            ".system_generated",
            "tasks",
            log_name.as_str(),
        ];
        match local_store::safe_descendant_path_checked(gemini_root, &components) {
            Ok(Some((log_path, meta))) => {
                if !meta.is_file() {
                    return Err(error(403, "后台任务日志不是普通文件"));
                }
                let mut file = std::fs::File::open(&log_path)
                    .map_err(|e| error(503, format!("读取后台任务实时日志失败：{e}")))?;
                let file_len = file
                    .metadata()
                    .map(|m| m.len())
                    .unwrap_or_else(|_| meta.len());
                if file_len == 0 {
                    return Ok((String::new(), false));
                }
                let window = (LIVE_TASK_LOG_TAIL_BYTES + 4) as u64;
                let start_offset = file_len.saturating_sub(window);
                file.seek(SeekFrom::Start(start_offset))
                    .map_err(|e| error(503, format!("定位后台任务日志尾部失败：{e}")))?;
                let mut raw = Vec::with_capacity((file_len - start_offset) as usize);
                file.take(window)
                    .read_to_end(&mut raw)
                    .map_err(|e| error(503, format!("读取后台任务日志尾部失败：{e}")))?;
                let slice = if start_offset > 0 {
                    let skip = raw
                        .iter()
                        .take(3)
                        .take_while(|&&b| (b & 0b1100_0000) == 0b1000_0000)
                        .count();
                    &raw[skip..]
                } else {
                    &raw[..]
                };
                let decoded = String::from_utf8_lossy(slice);
                let (tail, cut_in_decoded) =
                    crate::background_tasks::bounded_tail(&decoded, LIVE_TASK_LOG_TAIL_BYTES);
                let truncated = start_offset > 0 || cut_in_decoded;
                return Ok((tail.to_owned(), truncated));
            }
            Ok(None) => {
                if check_link_escape_on_task_log(gemini_root, product, native_id, &log_name) {
                    return Err(error(403, "拒绝读取包含符号链接或重解析点的后台任务日志"));
                }
            }
            Err(err) => {
                return Err(error(503, format!("校验后台任务日志路径失败：{err}")));
            }
        }
    }

    // 任务刚转入后台尚未产生 stdout 落盘文件时返回空实时输出。
    Ok((String::new(), false))
}

impl Antigravity {
    /// 纯只读判定 `live_task_trackers` 中是否仍存在未结算的后台任务（零磁盘 I/O、零清空副作用）。
    ///
    /// 用户要求（AGY-018）：供 `fork_source_requires_isolated_host` 在 `!conv.active()` 路径独立核对
    /// 后台任务状态，避免调用 `cached_live_background_task_items` 因无活跃轮次而误清空 `active_shells`。
    pub(super) fn has_live_tracked_background_tasks(&self, thread_id: &str) -> bool {
        let trackers = self
            .live_task_trackers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        trackers.get(thread_id).is_some_and(|entry| {
            !entry.active_shells.is_empty() || !entry.scanner.open_shells.is_empty()
        })
    }

    #[cfg(test)]
    pub(super) fn seed_live_task_tracker_for_test(
        &self,
        thread_id: &str,
        step: u64,
        with_active_shell: bool,
        with_open_shell: bool,
    ) {
        let launch = OpenShellLaunch {
            task_id: format!("task-{step}"),
            step,
            command: "sleep 60".to_owned(),
            original_command: "sleep 60".to_owned(),
            started_at_ms: Some(1_700_000_000_000),
        };
        let mut trackers = self
            .live_task_trackers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = trackers.entry(thread_id.to_owned()).or_default();
        if with_active_shell {
            entry.active_shells.push(launch.clone());
        }
        if with_open_shell {
            entry.scanner.open_shells.insert(step, launch);
        }
    }

    #[cfg(test)]
    pub(super) fn live_task_tracker_counts_for_test(&self, thread_id: &str) -> (usize, usize) {
        let trackers = self
            .live_task_trackers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        trackers.get(thread_id).map_or((0, 0), |e| {
            (e.active_shells.len(), e.scanner.open_shells.len())
        })
    }

    /// 读取内存已核实的当前运行中后台 Shell 任务快照（零磁盘 I/O，供侧栏/关联列表高频投影复用）；
    /// 若会话已无活跃轮次或无进行中命令，自动原地归零避免陈旧提示残留。
    pub(super) fn cached_live_background_task_items(
        &self,
        c: &Conversation,
        has_live_runtime: bool,
        now: u64,
    ) -> Vec<Value> {
        let turn_commands = if has_live_runtime {
            collect_active_turn_commands(c)
        } else {
            Vec::new()
        };
        let mut trackers = self
            .live_task_trackers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(entry) = trackers.get_mut(&c.id) else {
            return Vec::new();
        };
        if !turn_commands.iter().any(|cmd| cmd.in_progress) {
            entry.active_shells.clear();
            return Vec::new();
        }
        let open_map: BTreeMap<u64, OpenShellLaunch> = entry
            .active_shells
            .iter()
            .map(|s| (s.step, s.clone()))
            .collect();
        let verified = cross_verify_running_shells(&open_map, &turn_commands);
        entry.active_shells = verified.clone();
        verified
            .iter()
            .map(|shell| build_live_shell_item(shell, now))
            .collect()
    }

    /// 立即清空指定会话的内存运行中后台任务快照，并在状态从非空归零时广播 `thread/status/changed`。
    pub(super) async fn clear_live_background_tasks_and_notify(&self, thread_id: &str) {
        let had_active = {
            let mut trackers = self
                .live_task_trackers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = trackers.get_mut(thread_id) {
                entry.recheck_gen = entry.recheck_gen.wrapping_add(1).max(1);
                let non_empty = !entry.active_shells.is_empty();
                entry.active_shells.clear();
                non_empty
            } else {
                false
            }
        };
        if had_active {
            self.publish_live_background_tasks_status(thread_id, Vec::new())
                .await;
        }
    }

    /// 移除已删除或重置会话的后台任务增量扫描状态。
    pub(super) fn remove_live_task_tracker(&self, thread_id: &str) {
        self.live_task_trackers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(thread_id);
    }

    async fn publish_live_background_tasks_status(&self, thread_id: &str, items: Vec<Value>) {
        if self.deletions.confirmed_thread(thread_id) {
            return;
        }
        let req_list: Vec<Value> = {
            let guard = self.requests.lock().await;
            guard
                .get(thread_id)
                .map(|m| m.values().map(|p| p.view().clone()).collect())
                .unwrap_or_default()
        };
        let status = {
            let snap = self.saved.read_snapshot();
            let Some(c) = snap.conversations.get(thread_id).filter(|c| !c.deleted) else {
                return;
            };
            if !req_list.is_empty() {
                let mut view = json!({ "status": { "type": "waiting", "activeFlags": [] } });
                crate::service_history::apply_waiting_requests(&mut view, req_list);
                view["status"].clone()
            } else if c.active() {
                json!({ "type": "active" })
            } else {
                json!({ "type": "idle" })
            }
        };
        self.publish(json!({
            "method": "thread/status/changed",
            "params": {
                "threadId": thread_id,
                "status": status,
                "backgroundTaskItems": items,
            }
        }));
    }

    /// 按双证据增量核对指定会话的运行中后台 Shell 命令；`notify_on_change == true` 且列表变化时广播 `thread/status/changed`。
    pub(super) async fn sync_live_background_tasks(
        &self,
        thread_id: &str,
        notify_on_change: bool,
    ) -> Vec<OpenShellLaunch> {
        self.sync_live_background_tasks_inner(thread_id, notify_on_change)
            .await
            .0
    }

    /// 在 `usage_update` 模型步骤边界同步运行中后台任务：若当前轮仍有 `inProgress` 命令尚未完成晋升
    /// （如 WSL2 9P 异步落盘 `GENERIC(RUNNING)` 或末步无工具 `PLANNER_RESPONSE(DONE)` 存在数百毫秒刷盘延迟），
    /// 启动有界去重短退避复核，确保模型交回回复后挂起的后台任务零轮询、零漏报点亮。
    pub(super) async fn sync_live_background_tasks_on_usage_boundary(&self, thread_id: &str) {
        let (_, needs_flush_recheck) = self.sync_live_background_tasks_inner(thread_id, true).await;
        if !needs_flush_recheck {
            return;
        }
        let Some(service) = self.weak.upgrade() else {
            return;
        };
        let expected_gen = {
            let mut trackers = self
                .live_task_trackers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entry = trackers.entry(thread_id.to_owned()).or_default();
            entry.recheck_gen = entry.recheck_gen.wrapping_add(1).max(1);
            entry.recheck_gen
        };
        let tid = thread_id.to_owned();
        let recheck_delays = *self
            .live_task_recheck_delays
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        tokio::spawn(async move {
            for delay in recheck_delays {
                tokio::time::sleep(*delay).await;
                if !service.is_accepting() {
                    return;
                }
                let still_current = service
                    .live_task_trackers
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(&tid)
                    .is_some_and(|entry| entry.recheck_gen == expected_gen);
                if !still_current {
                    return;
                }
                let (_, keep_rechecking) =
                    service.sync_live_background_tasks_inner(&tid, true).await;
                if !keep_rechecking {
                    return;
                }
            }
        });
    }

    async fn sync_live_background_tasks_inner(
        &self,
        thread_id: &str,
        notify_on_change: bool,
    ) -> (Vec<OpenShellLaunch>, bool) {
        if self.deletions.confirmed_thread(thread_id) {
            self.remove_live_task_tracker(thread_id);
            return (Vec::new(), false);
        }
        let snapshot = {
            let snap = self.saved.read_snapshot();
            snap.conversations.get(thread_id).cloned()
        };
        let Some(c) = snapshot else {
            return (Vec::new(), false);
        };
        let live_rt = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|rt| rt.client.is_live() && rt.native_session_id == c.native_id);
        let turn_commands = if live_rt && local_store::valid_native_id(&c.native_id) {
            collect_active_turn_commands(&c)
        } else {
            Vec::new()
        };
        if !turn_commands.iter().any(|cmd| cmd.in_progress) {
            if notify_on_change {
                self.clear_live_background_tasks_and_notify(thread_id).await;
            } else {
                let mut trackers = self
                    .live_task_trackers
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = trackers.get_mut(thread_id) {
                    entry.recheck_gen = entry.recheck_gen.wrapping_add(1).max(1);
                    entry.active_shells.clear();
                }
            }
            return (Vec::new(), false);
        }

        let Some(root) = self.resolve_gemini_root(&c.config).await else {
            return (Vec::new(), false);
        };
        let mut scanner = {
            let mut trackers = self
                .live_task_trackers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            trackers
                .entry(thread_id.to_owned())
                .or_default()
                .scanner
                .clone()
        };
        let native_id = c.native_id.clone();
        let rewound_len = c.rewound_transcript_len;
        let scanned = tokio::task::spawn_blocking(move || {
            if let Some((path, _mtime, file_len)) =
                local_store::find_metrics_transcript_file(&root, &native_id)
                && !rewound_len.is_some_and(|rewound| file_len <= rewound)
            {
                scanner.advance_from_file(&native_id, &path, file_len);
            }
            scanner
        })
        .await;
        let Ok(scanner) = scanned else {
            return (Vec::new(), false);
        };

        // 异步扫盘返回后再次核对最新内存连接与活跃轮次 `inProgress` 状态，杜绝扫盘期间刚退出导致的滞后假阳性。
        let current_live_rt = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|rt| rt.client.is_live());
        let latest_turn_commands = {
            let snap = self.saved.read_snapshot();
            snap.conversations
                .get(thread_id)
                .filter(|cur| current_live_rt && cur.native_id == c.native_id)
                .map(collect_active_turn_commands)
                .unwrap_or_default()
        };
        let in_progress_count = latest_turn_commands
            .iter()
            .filter(|c| c.in_progress)
            .count();
        let verified = cross_verify_running_shells(&scanner.open_shells, &latest_turn_commands);
        let needs_flush_recheck = in_progress_count > 0 && verified.len() < in_progress_count;
        let changed = {
            let mut trackers = self
                .live_task_trackers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let entry = trackers.entry(thread_id.to_owned()).or_default();
            if scanner.cursor_offset >= entry.scanner.cursor_offset
                || scanner.native_id != entry.scanner.native_id
            {
                entry.scanner = scanner;
            }
            let diff = entry.active_shells != verified;
            entry.active_shells = verified.clone();
            diff
        };
        if notify_on_change && changed {
            let now = now_ms();
            let items = verified
                .iter()
                .map(|s| build_live_shell_item(s, now))
                .collect();
            self.publish_live_background_tasks_status(thread_id, items)
                .await;
        }
        (verified, needs_flush_recheck)
    }

    /// `/api/read/backgroundTasks`：返回指定 Antigravity 会话当前双证据确认的只读运行中后台 Shell 命令列表。
    pub(crate) async fn live_background_tasks(&self, id: &str) -> anyhow::Result<Value> {
        let _ = self.conversation(id).await?;
        let shells = self.sync_live_background_tasks(id, false).await;
        let now = now_ms();
        let items: Vec<Value> = shells
            .iter()
            .map(|shell| build_live_shell_item(shell, now))
            .collect();
        Ok(json!({
            "ok": true,
            "threadId": id,
            "items": items,
        }))
    }

    /// `/api/read/backgroundTaskDetail`：若目标任务当前为双证据运行中 Shell 命令，只读返回 `task-<step>.log` 尾部 64 KiB
    /// （`outputKind: "live"`, `canStop: false`）；一旦进入终态则无缝回落至 `task_records` 历史记录。
    pub(crate) async fn background_task_detail(
        &self,
        id: &str,
        task_id: Option<&str>,
    ) -> anyhow::Result<Value> {
        let c = self.conversation(id).await?;
        let Some(target_task_id) = task_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(error(400, "缺少后台任务 ID"));
        };
        let running_shells = self.sync_live_background_tasks(id, false).await;
        if let Some(shell) = running_shells.iter().find(|s| s.task_id == target_task_id)
            && let Some(step) = task_notices::task_step(target_task_id, &c.native_id)
        {
            let root = self.resolve_gemini_root(&c.config).await.ok_or_else(|| {
                error(
                    503,
                    "无法定位此 AGY 实例的原生数据目录，暂时无法读取后台任务日志",
                )
            })?;
            let native_id = c.native_id.clone();
            let (output, truncated) = tokio::task::spawn_blocking(move || {
                read_live_task_log_tail(&root, &native_id, step)
            })
            .await??;
            let mut task = build_live_shell_item(shell, now_ms());
            task["output"] = json!(output);
            task["outputTruncated"] = json!(truncated);
            task["outputKind"] = json!("live");
            return Ok(json!({
                "ok": true,
                "threadId": id,
                "taskId": target_task_id,
                "task": task,
                "reason": Value::Null,
            }));
        }
        self.task_records(id, Some(target_task_id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn in_prog_cmd(command: &str, started_at_ms: Option<u64>) -> TurnCommandSnapshot {
        TurnCommandSnapshot {
            command: command.to_owned(),
            explicit_task_id: None,
            in_progress: true,
            started_at_ms,
            completed_at_ms: None,
        }
    }

    #[test]
    fn live_scanner_excludes_timers_and_all_non_daemon_slow_commands_even_after_mid_turn_progress_reply()
     {
        let mut scanner = LiveShellScanner::default();
        scanner.reset("sess-1", PathBuf::from("/tmp/transcript_full.jsonl"));

        // 1. 普通前台快命令（DONE）、schedule 定时器（RUNNING）及非守护慢命令（含中途无工具进度播报，如 4fa9fa00 实机场景）一律不得点亮实时后台列表。
        scanner.observe_row(&json!({
            "type": "USER_INPUT",
            "step_index": 0,
            "created_at": "2026-12-21T10:00:00Z",
            "content": "run checks"
        }));
        scanner.observe_row(&json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "model": "gemini",
            "step_index": 1,
            "tool_calls": [
                { "name": "run_command", "args": { "CommandLine": "echo fast" } },
                { "name": "schedule", "args": { "Prompt": "check later", "DurationSeconds": 60 } },
                { "name": "run_command", "args": { "CommandLine": "git diff src/app.rs" } }
            ]
        }));
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "step_index": 2,
            "content": "fast"
        }));
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "step_index": 3,
            "content": "Tool is running as a background task with task id: sess-1/task-3\nTask Description: Timer: 1m, Prompt: check later\nTask logs are available at: file:///tmp/task-3.log"
        }));
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "step_index": 4,
            "content": "Created At: 2026-12-21T10:00:10Z\nTool is running as a background task with task id: sess-1/task-4\nTask Description: git diff src/app.rs\nTask logs are available at: file:///tmp/task-4.log"
        }));
        assert!(scanner.open_shells.is_empty());

        let in_prog = vec![in_prog_cmd("git diff src/app.rs", None)];
        scanner.observe_row(&json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "model": "gemini",
            "step_index": 5,
            "content": "正在等待 git diff 完成以输出最终汇报。"
        }));
        assert!(
            scanner.open_shells.is_empty()
                && cross_verify_running_shells(&scanner.open_shells, &in_prog).is_empty(),
            "模型在等待非守护命令期间输出无 tool_calls 进度提示时，绝不能误晋升为后台任务"
        );
    }

    #[test]
    fn live_scanner_promotes_daemon_immediately_settles_with_hook_banner_or_truncation_and_blocks_rerun_false_positive()
     {
        let mut scanner = LiveShellScanner::default();
        scanner.reset("sess-daemon", PathBuf::from("/tmp/transcript_full.jsonl"));
        scanner.observe_row(&json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "model": "gemini",
            "step_index": 1,
            "tool_calls": [
                { "name": "run_command", "args": { "CommandLine": "npm run dev", "IsDaemon": true } }
            ]
        }));
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "step_index": 2,
            "content": "A pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nCreated At: 2026-12-21T10:00:10Z\nTool is running as a background task with task id: sess-daemon/task-2\nTask Description: npm run dev\nTask logs are available at: file:///tmp/task-2.log"
        }));
        let bg_ms = scanner.open_shells[&2].started_at_ms.unwrap();
        let verified_initial = cross_verify_running_shells(
            &scanner.open_shells,
            &[in_prog_cmd("npm run dev", Some(bg_ms - 500))],
        );
        assert_eq!(verified_initial.len(), 1);
        let item = build_live_shell_item(&verified_initial[0], bg_ms + 5_000);
        assert_eq!(item["kind"], "shell");
        assert_eq!(item["status"], "running");
        assert_eq!(item["canStop"], false);
        assert_eq!(item["elapsedMs"], 5_000);

        // 场景 A：第一次 npm run dev 已在 ACP 退出（completed），SYSTEM_MESSAGE 尚未刷盘，模型立即重跑第二次 npm run dev（刚进 0~10s 同步窗）。
        let rerun_after_exit = vec![
            TurnCommandSnapshot {
                command: "npm run dev".into(),
                explicit_task_id: None,
                in_progress: false,
                started_at_ms: Some(bg_ms - 1_000),
                completed_at_ms: Some(bg_ms + 500),
            },
            TurnCommandSnapshot {
                command: "npm run dev".into(),
                explicit_task_id: None,
                in_progress: true,
                started_at_ms: Some(bg_ms + 600),
                completed_at_ms: None,
            },
        ];
        assert!(
            cross_verify_running_shells(&scanner.open_shells, &rerun_after_exit).is_empty(),
            "已退出的前序同名命令必须原地核销旧句柄，不得在重跑同步窗口期造成假阳性"
        );

        // 场景 B：前序同名命令是早已同步跑完的快命令（completed_at << bg_ms），随后第二次同名命令真正作为守护后台运行。
        let fast_then_daemon = vec![
            TurnCommandSnapshot {
                command: "npm run dev".into(),
                explicit_task_id: None,
                in_progress: false,
                started_at_ms: Some(bg_ms - 20_000),
                completed_at_ms: Some(bg_ms - 19_500),
            },
            TurnCommandSnapshot {
                command: "npm run dev".into(),
                explicit_task_id: None,
                in_progress: true,
                started_at_ms: Some(bg_ms - 1_000),
                completed_at_ms: None,
            },
        ];
        assert_eq!(
            cross_verify_running_shells(&scanner.open_shells, &fast_then_daemon).len(),
            1,
            "前序早已结束的同名快命令不得误吞后续真正在运行的后台守护命令"
        );

        // 场景 C：含 PreToolUse 横幅 + 超长截断预览头 + 紧凑转录 content_truncated 的 SYSTEM_MESSAGE 到达后即刻移除 open_shells。
        scanner.observe_row(&json!({
            "type": "SYSTEM_MESSAGE",
            "source": "SYSTEM",
            "status": "DONE",
            "step_index": 3,
            "truncated_fields": ["content"],
            "content": "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T10:01:40Z sender=sess-daemon/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id \"sess-daemon/task-2\" finished with result:\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: NotificationTimeoutSeconds.\n\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/output.txt.\n\nHere is a preview with the middle of the output truncated:\nDuration: 850µs\nCommand exited with code 0.\n\nCommand output:\nserver stopped..."
        }));
        assert!(scanner.open_shells.is_empty());
    }

    #[test]
    fn read_live_task_log_tail_respects_64kib_utf8_boundary_and_blocks_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let gemini = dir.path().join(".gemini");
        let tasks_dir = gemini
            .join("antigravity-cli")
            .join("brain")
            .join("native-1")
            .join(".system_generated")
            .join("tasks");
        std::fs::create_dir_all(&tasks_dir).unwrap();
        std::fs::create_dir_all(gemini.join("antigravity-cli").join("conversations")).unwrap();
        std::fs::write(
            gemini
                .join("antigravity-cli")
                .join("conversations")
                .join("native-1.db"),
            b"sqlite",
        )
        .unwrap();

        // 尚未落盘日志文件时返回空实时输出。
        let (empty_out, empty_trunc) = read_live_task_log_tail(&gemini, "native-1", 39).unwrap();
        assert_eq!(empty_out, "");
        assert!(!empty_trunc);

        // 构造超过 64 KiB 的多字节中文日志，验证尾部截断不产生残损 UTF-8 字符且标注 truncated=true。
        let chunk = "后台输出行：正在编译模块并执行测试套件\n";
        let repeated = chunk.repeat((LIVE_TASK_LOG_TAIL_BYTES / chunk.len()) + 64);
        std::fs::write(tasks_dir.join("task-39.log"), repeated.as_bytes()).unwrap();
        let (tail, truncated) = read_live_task_log_tail(&gemini, "native-1", 39).unwrap();
        assert!(truncated);
        assert!(tail.len() <= LIVE_TASK_LOG_TAIL_BYTES);
        assert!(!tail.contains('\u{fffd}'));
        assert!(tail.ends_with("正在编译模块并执行测试套件\n"));

        // OPT-036 安全边界：1) 真实目录越界软链接 / Windows NTFS Junction 必须被 safe_descendant_path_checked 与 403 拦截。
        struct RemoveDirLinkOnDrop(PathBuf);
        impl Drop for RemoveDirLinkOnDrop {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
                let _ = std::fs::remove_file(&self.0);
            }
        }

        let external = tempfile::tempdir().unwrap();
        let outside_dir_log = external.path().join("task-40.log");
        std::fs::write(&outside_dir_log, "SECRET_OUTSIDE_VIA_DIR_LINK\n").unwrap();
        let link_parent = gemini
            .join("antigravity-cli")
            .join("brain")
            .join("native-link-dir")
            .join(".system_generated");
        std::fs::create_dir_all(&link_parent).unwrap();
        let link_tasks = link_parent.join("tasks");
        local_store::create_test_dir_link(&link_tasks, external.path());
        let _dir_link_guard = RemoveDirLinkOnDrop(link_tasks);

        assert!(
            local_store::safe_descendant_path_checked(
                &gemini,
                &[
                    "antigravity-cli",
                    "brain",
                    "native-link-dir",
                    ".system_generated",
                    "tasks",
                    "task-40.log",
                ],
            )
            .unwrap()
            .is_none(),
            "safe_descendant_path_checked 必须拦截越界目录软链接/Junction"
        );
        let dir_err = read_live_task_log_tail(&gemini, "native-link-dir", 40)
            .expect_err("越界目录软链接/Junction 日志必须被 403 拒绝");
        let dir_api = dir_err
            .downcast_ref::<ApiError>()
            .expect("拒绝目录链接逃逸应返回结构化 ApiError");
        assert_eq!(dir_api.status_code(), 403);
        let dir_msg = format!("{dir_err:#}");
        assert!(
            dir_msg.contains("符号链接") || dir_msg.contains("重解析点"),
            "报错应明确指出链接拦截：{dir_msg}"
        );

        // OPT-036 安全边界：2) 真实文件软链接逃逸（tasks/task-41.log -> 外部文件）必须被 safe_descendant_path_checked 与 403 拦截。
        let outside_file_log = external.path().join("outside-secret.log");
        std::fs::write(&outside_file_log, "SECRET_OUTSIDE_VIA_FILE_LINK\n").unwrap();
        let file_link = tasks_dir.join("task-41.log");
        let file_link_created = {
            #[cfg(windows)]
            {
                match std::os::windows::fs::symlink_file(&outside_file_log, &file_link) {
                    Ok(()) => true,
                    Err(err) if err.raw_os_error() == Some(1314) => {
                        eprintln!(
                            "跳过文件符号链接子断言：Windows 当前无 SeCreateSymbolicLinkPrivilege (OS 1314)，目录 NTFS Junction 已验证"
                        );
                        false
                    }
                    Err(err) => panic!("创建测试用文件软链接失败：{err}"),
                }
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&outside_file_log, &file_link).unwrap();
                true
            }
        };
        if file_link_created {
            assert!(
                local_store::safe_descendant_path_checked(
                    &gemini,
                    &[
                        "antigravity-cli",
                        "brain",
                        "native-1",
                        ".system_generated",
                        "tasks",
                        "task-41.log",
                    ],
                )
                .unwrap()
                .is_none(),
                "safe_descendant_path_checked 必须拦截指向外部目标的文件软链接"
            );
            let file_err = read_live_task_log_tail(&gemini, "native-1", 41)
                .expect_err("指向外部目标的文件软链接必须被 403 拒绝");
            let file_api = file_err
                .downcast_ref::<ApiError>()
                .expect("拒绝文件软链接逃逸应返回结构化 ApiError");
            assert_eq!(file_api.status_code(), 403);
            let file_msg = format!("{file_err:#}");
            assert!(
                file_msg.contains("符号链接") || file_msg.contains("重解析点"),
                "报错应明确指出链接拦截：{file_msg}"
            );
            let _ = std::fs::remove_file(&file_link);
        }
    }

    #[test]
    fn live_scanner_survives_16_way_parallel_truncated_siblings_interleaved_generic_and_pre_tool_use_rewrite()
     {
        let mut scanner = LiveShellScanner::default();
        scanner.reset("sess-162", PathBuf::from("/tmp/transcript.jsonl"));
        scanner.observe_row(&json!({
            "type": "PLANNER_RESPONSE",
            "source": "MODEL",
            "status": "DONE",
            "model": "gemini-helium",
            "step_index": 10,
            "tool_calls": [
                { "name": "view_file", "args": { "AbsolutePath": "/repo/huge.rs" } },
                { "name": "run_command", "args": { "CommandLine": "cargo test --workspace", "IsDaemon": true } }
            ]
        }));
        // 前序并发只读工具在紧凑转录中发生 RUNNING -> DONE 演进与 content 截断，不得打断同批后续后台命令识别。
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "step_index": 11,
            "content": ""
        }));
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "step_index": 11,
            "truncated_fields": ["content"],
            "content": "truncated..."
        }));
        // PreToolUse 钩子将 CommandLine 改写为带环境变量的实际执行命令，agy 1.6.2 ACP 与回执同步展示改写后命令并继承 IsDaemon。
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "RUNNING",
            "step_index": 12,
            "content": "Created At: 2026-12-22T12:00:00Z\nTool is running as a background task with task id: sess-162/task-12\nTask Description: RUST_BACKTRACE=1 cargo test --workspace\nTask logs are available at: file:///tmp/task-12.log"
        }));
        let shell = scanner
            .open_shells
            .get(&12)
            .expect("rewritten shell tracked");
        assert_eq!(shell.command, "RUST_BACKTRACE=1 cargo test --workspace");
        assert_eq!(shell.original_command, "cargo test --workspace");

        let verified = cross_verify_running_shells(
            &scanner.open_shells,
            &[in_prog_cmd("RUST_BACKTRACE=1 cargo test --workspace", None)],
        );
        assert_eq!(verified.len(), 1);
        assert_eq!(
            verified[0].command,
            "RUST_BACKTRACE=1 cargo test --workspace"
        );

        // 同步骤 GENERIC(CANCELED) 直接终结时也须立即闭合 open_shells。
        scanner.observe_row(&json!({
            "type": "GENERIC",
            "source": "MODEL",
            "status": "CANCELED",
            "step_index": 12,
            "content": "canceled"
        }));
        assert!(scanner.open_shells.is_empty());
    }
}
