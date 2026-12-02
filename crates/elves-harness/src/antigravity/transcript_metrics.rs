//! AGY 会话统计只读当前原生转录：首次最多尾读 8 MiB，之后只消费完整追加行。
//! 不启动 CLI、不改写会话正文，按原生 step_index 去重模型调用，并旁路提取同一份追加记录中的压缩检查点。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use serde_json::{Value, json};

use super::local_store;
use crate::session_metrics_cost as billing;

const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
const CACHE_CAPACITY: usize = 64;

#[derive(Clone, Default)]
struct Ledger {
    users: BTreeMap<u64, (u64, String)>,
    checkpoint_origin: super::checkpoints::Origin,
    checkpoints: BTreeMap<u64, super::checkpoints::Checkpoint>,
    manual_checkpoints: BTreeSet<u64>,
    latest_checkpoint_step: Option<u64>,
    calls: BTreeMap<u64, (Option<u64>, Value)>,
    complete: bool,
    carried: Value,
    carried_by_user: BTreeMap<u64, Value>,
    retired_step: Option<u64>,
    saw_rewind: bool,
}

#[derive(Clone)]
pub(crate) struct Snapshot {
    pub turns: Vec<Value>,
    pub(super) checkpoints: Vec<super::checkpoints::Checkpoint>,
    pub usage: Value,
    pub last_context_usage: Option<(u64, Value)>,
    pub complete: bool,
}

#[derive(Clone)]
struct Cached {
    len: u64,
    modified: Option<SystemTime>,
    offset: u64,
    tail: Vec<u8>,
    ledger: Arc<Ledger>,
    snapshot: Arc<Snapshot>,
}

fn timestamp(value: &Value) -> u64 {
    value
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .and_then(|t| u64::try_from(t.timestamp_millis()).ok())
        .unwrap_or(0)
}

pub(crate) fn total(usage: &Value) -> Option<u64> {
    usage["totalTokens"]
        .as_u64()
        .or_else(|| input(usage)?.checked_add(usage["outputTokens"].as_u64()?))
}

pub(crate) fn input(usage: &Value) -> Option<u64> {
    let input = usage["inputTokens"].as_u64()?;
    if usage.get("uncachedInputTokens").is_some() {
        Some(input)
    } else {
        input.checked_add(
            usage["cachedReadTokens"]
                .as_u64()
                .or_else(|| usage["cachedInputTokens"].as_u64())?,
        )
    }
}

/// 输入与缓存互斥；缺失字段保持未知，不能把一次不完整的调用当作零。
pub(crate) fn combine(usages: &[Value]) -> Value {
    if usages.is_empty() {
        return Value::Null;
    }
    let sum = |read: fn(&Value) -> Option<u64>| {
        usages
            .iter()
            .try_fold(0_u64, |sum, usage| sum.checked_add(read(usage)?))
    };
    let input = sum(input);
    let cached = sum(|u| {
        u["cachedReadTokens"]
            .as_u64()
            .or_else(|| u["cachedInputTokens"].as_u64())
    });
    let output = sum(|u| u["outputTokens"].as_u64());
    let steps = sum(|u| u["steps"].as_u64());
    let mut parts = Vec::new();
    let mut complete = true;
    for usage in usages {
        if let Some(items) = usage["billingParts"].as_array()
            && parts.len() + items.len() <= billing::MAX_PARTS
        {
            parts.extend(items.iter().cloned());
            complete &= usage["billingComplete"] != false;
        } else {
            complete = false;
        }
    }
    let last = usages.last().unwrap();
    json!({
        "inputTokens": input,
        "uncachedInputTokens": input.zip(cached).and_then(|(i,c)| i.checked_sub(c)),
        "cachedReadTokens": cached, "outputTokens": output, "totalTokens": sum(total),
        "thoughtTokens": sum(|u| u["thoughtTokens"].as_u64()),
        "steps": steps, "model": last["model"], "lastObservedAtMs": last["lastObservedAtMs"],
        "lastStepTokens": last.get("lastStepTokens").cloned().unwrap_or_else(|| json!(total(last))),
        "lastStepIndex": last["lastStepIndex"],
        "billingParts": parts, "billingComplete": complete, "source": "transcript",
    })
}

impl Ledger {
    fn consume(&mut self, line: &[u8]) {
        if line.iter().all(u8::is_ascii_whitespace) {
            return;
        }
        let Ok(entry) = serde_json::from_slice::<Value>(line) else {
            self.complete = false;
            self.checkpoint_origin.invalidate_input();
            return;
        };
        let kind = entry["type"].as_str().unwrap_or("");
        // 先于 checkpoint_origin.observe 处理 `/rewind` 后的 USER_INPUT 步骤号倒退：
        // 与 local_store 共用 is_user_input_rewind 口径，完整回卷 users/calls/checkpoints/manual_checkpoints
        // 及 checkpoint_origin.last_checkpoint 水位，确保回退后的新检查点与手动压缩基线均不丢失。
        if kind == "USER_INPUT"
            && let Some(step) = entry["step_index"].as_u64()
        {
            let has_tail = self.users.range(step..).next().is_some()
                || self.calls.range(step..).next().is_some()
                || self.checkpoints.range(step..).next().is_some()
                || self.manual_checkpoints.range(step..).next().is_some();
            if has_tail {
                let existing_ts = self
                    .users
                    .range(step..)
                    .next()
                    .map(|(_, (ts, _))| *ts)
                    .filter(|&ts| ts > 0);
                let new_ts = Some(timestamp(&entry["created_at"])).filter(|&ts| ts > 0);
                if local_store::is_user_input_rewind(step, existing_ts, new_ts) {
                    self.saw_rewind = true;
                    let _ = self.users.split_off(&step);
                    let _ = self.calls.split_off(&step);
                    let _ = self.checkpoints.split_off(&step);
                    let _ = self.manual_checkpoints.split_off(&step);
                    let _ = self.carried_by_user.split_off(&step);
                    self.latest_checkpoint_step = [
                        self.checkpoints.keys().next_back().copied(),
                        self.manual_checkpoints.iter().next_back().copied(),
                    ]
                    .into_iter()
                    .flatten()
                    .max();
                    self.checkpoint_origin
                        .rewind_to(step, self.latest_checkpoint_step);
                }
            }
        }
        match self.checkpoint_origin.observe(&entry) {
            Some(super::checkpoints::Boundary::Automatic(cp)) => {
                self.latest_checkpoint_step = Some(self.latest_checkpoint_step.unwrap_or(0).max(cp.step));
                self.checkpoints.insert(cp.step, cp);
                // 仅用于前台增量刷新，最近 128 个边界与输入账本同限；完整历史不受此上限影响。
                if self.checkpoints.len() > 128 { self.checkpoints.pop_first(); }
            }
            Some(super::checkpoints::Boundary::Manual) => {
                if let Some(step) = entry["step_index"].as_u64() {
                    self.manual_checkpoints.insert(step);
                    if self.manual_checkpoints.len() > 128 {
                        self.manual_checkpoints.pop_first();
                    }
                    self.latest_checkpoint_step = Some(self.latest_checkpoint_step.unwrap_or(0).max(step));
                }
            }
            Some(super::checkpoints::Boundary::Update(update)) => {
                if let Some(cp) = self.checkpoints.get_mut(&update.step) {
                    cp.apply_update(&update);
                }
            }
            _ => {}
        }
        if kind != "USER_INPUT" && entry["source"] != "USER" && kind != "PLANNER_RESPONSE" {
            return;
        }
        let Some(step) = entry["step_index"].as_u64() else {
            self.complete = false;
            return;
        };
        let at = timestamp(&entry["created_at"]);
        if kind == "USER_INPUT" || entry["source"] == "USER" {
            self.users.insert(
                step,
                (
                    at,
                    crate::hash(&local_store::extract_user_request_text(
                        entry["content"].as_str().unwrap_or(""),
                    )),
                ),
            );
            // 输入身份只需保留近期 128 条；旧模型调用继续计入会话累计，不保留旧消息正文。
            while self.users.len() > 128 {
                if let Some((old, _)) = self.users.pop_first() {
                    self.carried_by_user.remove(&old);
                }
            }
            return;
        }
        if self.retired_step.is_some_and(|retired| step <= retired) {
            return;
        }
        let uncached = entry["input_tokens"].as_u64();
        let cached = entry["cache_read_tokens"].as_u64();
        let output = entry["output_tokens"].as_u64();
        let input = uncached.zip(cached).and_then(|(i, c)| i.checked_add(c));
        let total = input.zip(output).and_then(|(i, o)| i.checked_add(o));
        let model = entry["model"]
            .as_str()
            .map(local_store::split_model_effort)
            .map(|(model, _)| model)
            .unwrap_or_default();
        let usage = json!({
            "inputTokens":input, "uncachedInputTokens":uncached, "cachedReadTokens":cached,
            "outputTokens":output, "totalTokens":total,
            "thoughtTokens":entry.get("thinking_tokens").or_else(||entry.get("thought_tokens")),
            "steps":1, "model":model, "lastObservedAtMs":at, "lastStepIndex":step,
            "billingParts":[billing::responses_part(&model,
                &json!({
                    "inputTokens":input,
                    "outputTokens":output,
                    "cachedInputTokens":cached,
                    "reasoningOutputTokens":entry.get("thinking_tokens").or_else(||entry.get("thought_tokens"))
                }),
                true, &Value::Null)],
            "billingComplete":total.is_some(), "source":"transcript",
        });
        // 原生同一步骤的重复/补全记录替换原值，不追加成新的用量或计费项。
        // 旧步骤在新输入之后再次出现时仍保留原归属，不按日志追加顺序转移到新轮次。
        let owner = self
            .calls
            .get(&step)
            .and_then(|(owner, _)| *owner)
            .or_else(|| self.users.range(..step).next_back().map(|(step, _)| *step));
        self.calls.insert(step, (owner, usage));
        // 与费用明细的 2048 项上限一致；更早调用只保留计数，重复日志不再次累计。
        while self.calls.len() > billing::MAX_PARTS {
            let (old, (owner, usage)) = self.calls.pop_first().unwrap();
            self.carried = carry(&self.carried, &usage);
            if let Some(owner) = owner.filter(|owner| self.users.contains_key(owner)) {
                let previous = self.carried_by_user.get(&owner).unwrap_or(&Value::Null);
                self.carried_by_user.insert(owner, carry(previous, &usage));
            }
            self.retired_step = Some(old);
        }
    }

    fn snapshot(&self) -> Snapshot {
        let mut groups: BTreeMap<u64, Vec<Value>> = self
            .carried_by_user
            .iter()
            .map(|(owner, usage)| (*owner, vec![usage.clone()]))
            .collect();
        let mut all = Vec::new();
        if self.carried.is_object() {
            all.push(self.carried.clone());
        }
        for (owner, usage) in self.calls.values() {
            all.push(usage.clone());
            if let Some(owner) = owner {
                groups.entry(*owner).or_default().push(usage.clone());
            }
        }
        let turns = self
            .users
            .iter()
            .map(|(step, (at, fingerprint))| {
                let usage = combine(groups.get(step).map(Vec::as_slice).unwrap_or_default());
                json!({
                    "id":format!("agy-local-turn-{step}"), "turnStartedAtMs":at,
                    "_metricsUserHash":fingerprint,
                    "_acpUsage":usage,
                })
            })
            .collect();
        let usage = combine(&all);
        let latest_checkpoint_step = self.latest_checkpoint_step;
        // 仅在最后一次 PLANNER_RESPONSE 之后没有更新的自动/手动压缩检查点时提供单步上下文占用，
        // 避免刚完成压缩但尚未落盘下一步骤时把压缩前上下文误写回上下文环。
        let last_context_usage = self.calls.iter().next_back().and_then(|(&step, (_, call))| {
            if latest_checkpoint_step.is_some_and(|cp| cp > step) {
                return None;
            }
            let step_total = total(call).filter(|&v| v > 0)?;
            let mut lu = json!({
                "last": {
                    "totalTokens": step_total,
                    "inputTokens": call["inputTokens"],
                    "uncachedInputTokens": call["uncachedInputTokens"],
                    "cachedInputTokens": call["cachedReadTokens"],
                    "outputTokens": call["outputTokens"],
                    "reasoningOutputTokens": call["thoughtTokens"],
                },
                "total": {
                    "totalTokens": total(&usage),
                    "inputTokens": usage["inputTokens"],
                    "cachedInputTokens": usage["cachedReadTokens"],
                    "outputTokens": usage["outputTokens"],
                    "reasoningOutputTokens": usage["thoughtTokens"],
                }
            });
            if let Some(model) = call["model"].as_str().filter(|s| !s.is_empty())
                && let Some(window) = local_store::known_antigravity_context_window(model)
            {
                lu["modelContextWindow"] = json!(window);
                lu["modelContextWindowSource"] = json!({
                    "kind": "model-default",
                    "key": model,
                });
            }
            Some((step, lu))
        });
        let complete = self.complete && (self.calls.is_empty() || total(&usage).is_some());
        Snapshot {
            turns,
            checkpoints: self.checkpoints.values().cloned().collect(),
            usage,
            last_context_usage,
            complete,
        }
    }
}

fn carry(previous: &Value, usage: &Value) -> Value {
    let mut combined = combine(&if previous.is_object() {
        vec![previous.clone(), usage.clone()]
    } else {
        vec![usage.clone()]
    });
    combined["billingParts"] = Value::Null;
    combined["billingComplete"] = json!(false);
    combined
}

pub(crate) fn read(root: &Path, native_id: &str) -> std::io::Result<Option<Arc<Snapshot>>> {
    let Some((path, _, _)) = local_store::find_metrics_transcript_file(root, native_id) else {
        return Ok(None);
    };
    read_file(&path).map(Some)
}

pub(crate) fn read_file(path: &Path) -> std::io::Result<Arc<Snapshot>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Cached>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let (len, modified) = (metadata.len(), metadata.modified().ok());
    let cached = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(path)
        .cloned();
    if let Some(entry) = &cached
        && entry.len == len
        && entry.modified == modified
    {
        return Ok(entry.snapshot.clone());
    }
    let mut offset = len.saturating_sub(MAX_READ_BYTES);
    let mut used_cache = false;
    let mut ledger = Arc::new(Ledger {
        complete: offset == 0,
        ..Default::default()
    });
    if let Some(entry) = cached
        && len > entry.len
        && len.saturating_sub(entry.offset) <= MAX_READ_BYTES
    {
        file.seek(SeekFrom::Start(
            entry.offset.saturating_sub(entry.tail.len() as u64),
        ))?;
        let mut tail = vec![0; entry.tail.len()];
        file.read_exact(&mut tail)?;
        if tail == entry.tail {
            offset = entry.offset;
            ledger = entry.ledger;
            used_cache = true;
        }
    }
    let read_window = |file: &mut File,
                       start_offset: u64,
                       ledger: &mut Arc<Ledger>|
     -> std::io::Result<(u64, Vec<u8>)> {
        let skip_first = if start_offset > 0 {
            file.seek(SeekFrom::Start(start_offset - 1))?;
            let mut previous = [0];
            file.read_exact(&mut previous)?;
            previous[0] != b'\n'
        } else {
            false
        };
        file.seek(SeekFrom::Start(start_offset))?;
        let mut bytes = Vec::new();
        file.take(len.saturating_sub(start_offset).min(MAX_READ_BYTES))
            .read_to_end(&mut bytes)?;
        let start = if skip_first {
            bytes
                .iter()
                .position(|b| *b == b'\n')
                .map_or(bytes.len(), |i| i + 1)
        } else {
            0
        };
        let end = bytes
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(start, |i| i + 1);
        for line in bytes[start..end].split(|b| *b == b'\n') {
            Arc::make_mut(ledger).consume(line);
        }
        Ok((
            start_offset + end as u64,
            bytes[end.saturating_sub(128)..end].to_vec(),
        ))
    };
    if used_cache {
        Arc::make_mut(&mut ledger).saw_rewind = false;
    }
    let (mut next_offset, mut next_tail) = read_window(&mut file, offset, &mut ledger)?;
    // 增量消费缓存账本时若检测到 `/rewind` 步骤回退，从当前窗口起点完整重算一次，
    // 彻底消除被废弃尾部遗留的 retired_step、carried 与 complete=false 脏状态。
    if used_cache && ledger.saw_rewind {
        let fresh_offset = len.saturating_sub(MAX_READ_BYTES);
        ledger = Arc::new(Ledger {
            complete: fresh_offset == 0,
            ..Default::default()
        });
        (next_offset, next_tail) = read_window(&mut file, fresh_offset, &mut ledger)?;
    }
    let snapshot = Arc::new(ledger.snapshot());
    let entry = Cached {
        len,
        modified,
        offset: next_offset,
        tail: next_tail,
        ledger,
        snapshot: snapshot.clone(),
    };
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= CACHE_CAPACITY && !cache.contains_key(path) {
        cache.clear();
    }
    // 同一文件并发读取时，先发起的旧快照不能覆盖已经缓存的新文件版本。
    if cache
        .get(path)
        .is_none_or(|current| current.modified <= entry.modified)
    {
        cache.insert(path.to_owned(), entry);
    }
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_prunes_rewound_steps_when_user_input_reuses_step_index() {
        let mut ledger = Ledger {
            complete: true,
            ..Default::default()
        };
        let rows = [
            json!({
                "step_index": 0, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                "created_at": "2026-12-02T00:52:49Z", "content": "<USER_REQUEST>\n第一轮\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-02T00:52:50Z", "model": "gemini-4-hydrogen-low",
                "input_tokens": 100, "cache_read_tokens": 0, "output_tokens": 10
            }),
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                "created_at": "2026-12-02T00:53:18Z", "content": "<USER_REQUEST>\n旧第二轮\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-02T00:53:20Z", "model": "gemini-4-hydrogen-low",
                "input_tokens": 500, "cache_read_tokens": 100, "output_tokens": 50
            }),
            json!({
                "step_index": 4, "source": "MODEL", "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-02T00:53:22Z", "model": "gemini-4-hydrogen-low",
                "input_tokens": 300, "cache_read_tokens": 100, "output_tokens": 30
            }),
            // /rewind 后重发新第二轮（复用 step_index 2，旧 step 3/4 应全部移除）
            json!({
                "step_index": 2, "source": "USER_EXPLICIT", "type": "USER_INPUT",
                "created_at": "2026-12-02T01:00:43Z", "content": "<USER_REQUEST>\n新第二轮\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-02T01:00:44Z", "model": "gemini-4-hydrogen-low",
                "input_tokens": 120, "cache_read_tokens": 80, "output_tokens": 15
            }),
        ];
        for row in rows {
            let line = serde_json::to_vec(&row).unwrap();
            ledger.consume(&line);
        }
        let snap = ledger.snapshot();
        assert_eq!(snap.turns.len(), 2);
        assert_eq!(snap.usage["outputTokens"], 25, "仅统计 step 1 (10) + 新 step 3 (15)，不双算旧 step 3/4");
        assert_eq!(snap.usage["steps"], 2);
    }

    #[test]
    fn ledger_rollback_preserves_manual_checkpoint_and_accepts_reused_checkpoint_step() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript_full.jsonl");
        let first_pass = [
            json!({"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T01:00:00Z","content":"<USER_REQUEST>\n轮1\n</USER_REQUEST>"}),
            json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T01:00:02Z","model":"gemini-4-hydrogen-low","input_tokens":200,"cache_read_tokens":0,"output_tokens":20}),
            // 手动压缩检查点（step 3）
            json!({"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T01:00:10Z","content":"<USER_REQUEST>\n/compact\n</USER_REQUEST>"}),
            json!({"step_index":3,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-02T01:00:11Z"}),
            // 旧轮 2（含较高 step 7 的自动检查点）
            json!({"step_index":4,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T01:01:00Z","content":"<USER_REQUEST>\n旧轮2\n</USER_REQUEST>"}),
            json!({"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T01:01:02Z","model":"gemini-4-hydrogen-low","input_tokens":500,"cache_read_tokens":0,"output_tokens":50}),
            json!({"step_index":7,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-02T01:01:05Z"}),
        ];
        let mut content = first_pass
            .iter()
            .map(|r| serde_json::to_string(r).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        content.push('\n');
        std::fs::write(&path, &content).unwrap();
        let before = read_file(&path).unwrap();
        assert_eq!(before.checkpoints.len(), 1);
        assert_eq!(before.checkpoints[0].step, 7);

        // 追加 /rewind 后的新轮 2（仅用户消息尚未模型调用）：应回退到手动压缩 step 3，不把 step 1 的压缩前上下文误暴露为最新上下文。
        let rewind_only_user = json!({"step_index":4,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-02T01:02:00Z","content":"<USER_REQUEST>\n新轮2\n</USER_REQUEST>"});
        content.push_str(&serde_json::to_string(&rewind_only_user).unwrap());
        content.push('\n');
        std::fs::write(&path, &content).unwrap();
        let mid = read_file(&path).unwrap();
        assert!(mid.checkpoints.is_empty());
        assert!(mid.last_context_usage.is_none(), "step 3 手动检查点仍晚于 step 1，不能回显压缩前上下文");

        // 再追加新轮 2 在 step 6（<= 原 step 7）产生的自动检查点：checkpoint_origin.last_checkpoint 已回卷，新检查点必须被正常接收。
        let new_tail = [
            json!({"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-02T01:02:02Z","model":"gemini-4-hydrogen-low","input_tokens":150,"cache_read_tokens":0,"output_tokens":15}),
            json!({"step_index":6,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","created_at":"2026-12-02T01:02:05Z"}),
        ];
        for row in new_tail {
            content.push_str(&serde_json::to_string(&row).unwrap());
            content.push('\n');
        }
        std::fs::write(&path, &content).unwrap();
        let after = read_file(&path).unwrap();
        assert_eq!(after.checkpoints.len(), 1, "回退后复用较小 step_index 的新自动检查点不得被旧高水位吞掉");
        assert_eq!(after.checkpoints[0].step, 6);
        assert_eq!(after.usage["outputTokens"], 35, "仅统计 step 1 (20) + 新 step 5 (15)");
    }
}
