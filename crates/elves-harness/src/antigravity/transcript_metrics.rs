//! AGY 会话统计只读当前原生转录；最小调用账本与有界费用明细分离。
//! 不启动 CLI、不改写会话正文，按原生 step_index 去重模型调用，并旁路提取同一份追加记录中的压缩检查点。

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::local_store;
use crate::session_metrics::file_identity;
use crate::session_metrics_cost as billing;

const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
const CACHE_CAPACITY: usize = 64;
// v6：与 transcript_parser 对齐无条件登记全部 DONE CHECKPOINT 水位，防止非标准/带参 /compact 检查点漏记回填旧上下文。
const LEDGER_VERSION: u32 = 6;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Ledger {
    users: BTreeMap<u64, (u64, String)>,
    checkpoint_origin: super::checkpoints::Origin,
    checkpoints: BTreeMap<u64, super::checkpoints::Checkpoint>,
    // 回退时需要恢复保留分支上最后一个手动检查点的原生时间，不能只保存末次时间。
    manual_checkpoints: BTreeMap<u64, u64>,
    latest_checkpoint_step: Option<u64>,
    calls: BTreeMap<u64, (Option<u64>, Value)>,
    complete: bool,
}

#[derive(Clone)]
pub(crate) struct Snapshot {
    pub turns: Vec<Value>,
    pub(super) request_steps: BTreeMap<u64, Vec<super::request_timing::Witness>>,
    pub(super) checkpoints: Vec<super::checkpoints::Checkpoint>,
    pub usage: Value,
    pub unassigned_usage: Value,
    pub last_context_usage: Option<(u64, Value)>,
    pub context_checkpoint: Option<(u64, u64)>,
    pub complete: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Cached {
    version: u32,
    identity: (u64, u64, u64),
    len: u64,
    modified: Option<SystemTime>,
    offset: u64,
    prefix_hash: String,
    skipping_line: bool,
    ledger: Ledger,
    #[serde(skip)]
    snapshot: Option<Arc<Snapshot>>,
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
        let read = input.checked_add(
            usage["cachedReadTokens"]
                .as_u64()
                .or_else(|| usage["cachedInputTokens"].as_u64())?,
        )?;
        let write = usage["cachedWriteTokens"].as_u64().unwrap_or(0);
        // ACP 不同来源可能已将写入算入输入。只在原生总量明确包含额外写入时再加一次。
        if write > 0
            && read.checked_add(usage["outputTokens"].as_u64()?)?
                == usage["totalTokens"].as_u64()?
        {
            Some(read)
        } else {
            read.checked_add(write)
        }
    }
}

/// OPT-033：只收 ACP 原生用量字段，不能信任嵌套对象自带的来源、模型、计费项或轮次身份。
pub(super) fn turn_usage_snapshot(raw: &Value) -> Option<Value> {
    let mut snapshot = json!({});
    for key in [
        "inputTokens",
        "outputTokens",
        "cachedReadTokens",
        "cachedWriteTokens",
        "thoughtTokens",
        "totalTokens",
    ] {
        if !raw[key].is_null() {
            snapshot[key] = json!(elves_core::valid_safe_int(raw.get(key))?);
        }
    }
    let input = snapshot["inputTokens"].as_u64()?;
    let output = snapshot["outputTokens"].as_u64()?;
    let total = snapshot["totalTokens"].as_u64()?;
    if input.checked_add(output)? > total
        || snapshot["thoughtTokens"]
            .as_u64()
            .is_some_and(|n| n > output)
        || (snapshot["cachedReadTokens"].is_u64()
            && self::input(&snapshot)?.checked_add(output)? != total)
    {
        return None;
    }
    Some(snapshot)
}

/// 全文投影与增量采集共用字段口径：缺字段不补零，输入包含缓存，思考不重复计入输出。
pub(super) fn planner_usage(entry: &Value) -> Value {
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
    // 记录该步是否产出可见流式思考/正文：供速度计算与 ACP 流式计时段一对一配对，
    // 跳过无可见流式分片的静默纯工具步（避免其 output_tokens 计入分子却往分母加 0ms 导致速度虚高）。
    let visible_stream = entry["thinking"].as_str().is_some_and(|s| !s.is_empty())
        || entry["content"].as_str().is_some_and(|s| !s.is_empty());
    json!({
        "inputTokens":input, "uncachedInputTokens":uncached, "cachedReadTokens":cached,
        "outputTokens":output, "totalTokens":total,
        "thoughtTokens":entry.get("thinking_tokens").or_else(||entry.get("thought_tokens")),
        "steps":1, "model":model, "lastObservedAtMs":timestamp(&entry["created_at"]),
        "lastStepIndex":entry["step_index"], "lastStepTokens":total,
        "visibleStream":visible_stream, "requestCompleted":entry["status"] == "DONE",
        "billingParts":[billing::responses_part(&model,
            &json!({"inputTokens":input,"outputTokens":output,"cachedInputTokens":cached,
                "reasoningOutputTokens":entry.get("thinking_tokens").or_else(||entry.get("thought_tokens"))}),
            true, &Value::Null)],
        "billingComplete":total.is_some(), "source":"transcript",
    })
}

/// 将已确认单轮范围的 ACP 实时或最终汇总转为单条计费项，
/// 供整会话累计（`add_session_bill`）与本轮计费（`projection.rs`）统一复用：
/// - 要求模型非空、缓存读不超过总输入且分项之和严格等于合计，否则不参与计价；
/// - 汇总跨多次调用，单次 `contextTokens` 显式置 `Null`；按用户要求（2026-12-09），阶梯价型号在
///   `session_metrics_cost::part_rate` 中统一按基础档（未超阈值普通价）估算，不再将本轮或累计金额置空为 `—`。
pub(super) fn prompt_billing_part(usage: &Value) -> Option<Value> {
    if !matches!(usage["source"].as_str(), Some("prompt" | "turn-usage"))
        || usage["promptScope"] != "single"
    {
        return None;
    }
    let tokens = total(usage)?;
    let input_total = input(usage)?;
    let cached = usage["cachedReadTokens"]
        .as_u64()
        .or_else(|| usage["cachedInputTokens"].as_u64())?;
    let output = usage["outputTokens"].as_u64()?;
    if cached > input_total || input_total.checked_add(output) != Some(tokens) {
        return None;
    }
    let raw_model = usage["model"].as_str().filter(|m| !m.is_empty())?;
    let (model, _) = local_store::split_model_effort(raw_model);
    if model.is_empty() {
        return None;
    }
    let mut part = billing::responses_part(
        &model,
        &json!({
            "inputTokens": input_total,
            "cachedInputTokens": cached,
            "outputTokens": output,
            "reasoningOutputTokens": usage["thoughtTokens"],
        }),
        true,
        &Value::Null,
    );
    if let Some(write) = usage["cachedWriteTokens"].as_u64().filter(|n| *n > 0) {
        // 未提供 TTL，只列真实写入量，不猜测 5 分钟或 1 小时价格。
        part["inputTokens"] = json!(input_total.checked_sub(cached)?.checked_sub(write)?);
        part["cacheWriteTokens"] = json!(write);
    }
    part["contextTokens"] = Value::Null;
    Some(part)
}

/// 明细窗口之外仍保有原生 step 的互斥用量；只从同一步恢复，不能给多轮未确认范围的 prompt 汇总猜价。
pub(super) fn add_session_bill(book: &mut billing::SessionBill, usage: &Value) -> Option<()> {
    let tokens = total(usage)?;
    if let Some(raw) = usage.get("billingBook") {
        let nested: billing::SessionBill = serde_json::from_value(raw.clone()).ok()?;
        if nested.tokens() != Some(tokens) {
            return None;
        }
        book.merge(&nested);
    } else if usage["billingComplete"] != false
        && billing::parts_total(&usage["billingParts"]) == Some(tokens)
    {
        book.add_parts(&usage["billingParts"]);
    } else if let Some(part) = prompt_billing_part(usage) {
        // 用户要求（2026-12-09）：累计金额与本轮金额统一口径，已完成轮次保留单次 ACP prompt 汇总时，
        // 使用汇总自带型号与分项数量参与计价；缺单次上下文由 part_rate 按基础档估算。
        book.add(&part);
    } else {
        if usage["source"] != "transcript"
            || usage["steps"] != 1
            || !usage["lastStepIndex"].is_u64()
            || !usage["visibleStream"].is_boolean()
            || usage.get("billingParts").is_some()
        {
            return None;
        }
        let input = usage["inputTokens"].as_u64()?;
        let cached = usage["cachedReadTokens"].as_u64()?;
        let output = usage["outputTokens"].as_u64()?;
        if usage["uncachedInputTokens"].as_u64()?.checked_add(cached) != Some(input)
            || input.checked_add(output) != Some(tokens)
        {
            return None;
        }
        book.add(&billing::responses_part(usage["model"].as_str()?, &json!({"inputTokens":input,
            "cachedInputTokens":cached,"outputTokens":output,"reasoningOutputTokens":usage["thoughtTokens"]}), true, &Value::Null));
    }
    Some(())
}

pub(super) fn attach_usage_bill(metrics: &mut Value, usage: &Value) {
    if usage.get("billingBook").is_some() {
        let mut book = billing::SessionBill::default();
        let complete = add_session_bill(&mut book, usage).is_some();
        book.attach(metrics, complete);
    } else {
        billing::attach_session(
            metrics,
            usage["billingParts"].clone(),
            usage["billingComplete"] != false,
        );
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
    let mut visible_step_outputs = Vec::new();
    let mut visible_complete = true;
    for usage in usages {
        if let Some(items) = usage["billingParts"].as_array()
            && parts.len() + items.len() <= billing::MAX_PARTS
        {
            parts.extend(items.iter().cloned());
            complete &= usage["billingComplete"] != false;
        } else {
            complete = false;
        }
        if let Some(items) = usage["visibleStreamStepOutputs"].as_array() {
            if usage["visibleStreamComplete"] == true
                && visible_step_outputs.len() + items.len() <= billing::MAX_PARTS
                && items.iter().all(Value::is_u64)
            {
                visible_step_outputs.extend(items.iter().filter_map(Value::as_u64));
            } else {
                visible_complete = false;
            }
        } else if let Some(visible) = usage["visibleStream"].as_bool() {
            if visible {
                if let Some(out) = usage["outputTokens"].as_u64()
                    && visible_step_outputs.len() < billing::MAX_PARTS
                {
                    visible_step_outputs.push(out);
                } else {
                    visible_complete = false;
                }
            }
        } else {
            visible_complete = false;
        }
    }
    let last = usages.last().unwrap();
    let mut result = json!({
        "inputTokens": input,
        "uncachedInputTokens": input.zip(cached).and_then(|(i,c)| i.checked_sub(c)),
        "cachedReadTokens": cached, "outputTokens": output, "totalTokens": sum(total),
        "thoughtTokens": sum(|u| u["thoughtTokens"].as_u64()),
        "steps": steps, "model": last["model"], "lastObservedAtMs": last["lastObservedAtMs"],
        "lastStepTokens": last.get("lastStepTokens").cloned().unwrap_or_else(|| json!(total(last))),
        "lastStepIndex": last["lastStepIndex"],
        "visibleStreamStepOutputs": visible_step_outputs,
        "visibleStreamComplete": visible_complete,
        "billingParts": parts, "billingComplete": complete, "source": "transcript",
    });
    if !complete && let Some(total) = result["totalTokens"].as_u64() {
        let mut book = billing::SessionBill::default();
        if usages
            .iter()
            .all(|u| add_session_bill(&mut book, u).is_some())
            && book.tokens() == Some(total)
        {
            result["billingBook"] = json!(book);
        }
    }
    result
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
        if kind == "PLANNER_RESPONSE"
            && let Some(step) = entry["step_index"].as_u64()
        {
            let at = timestamp(&entry["created_at"]);
            let owner_at = self
                .users
                .range(..step)
                .next_back()
                .map(|(_, (at, _))| *at)
                .unwrap_or(0);
            let previous_at = self
                .calls
                .get(&step)
                .and_then(|(_, u)| u["lastObservedAtMs"].as_u64())
                .unwrap_or(0);
            // 回退复用 step 后，旧分支迟到的记录不能覆盖新调用，也不能污染检查点归属。
            if at > 0 && (at < owner_at || at < previous_at) {
                return;
            }
        }
        // 先于 checkpoint_origin.observe 处理 `/rewind` 后的 USER_INPUT 步骤号倒退：
        // 与 local_store 共用 is_user_input_rewind 口径，完整回卷 users/calls/checkpoints/manual_checkpoints
        // 及 checkpoint_origin.last_checkpoint 水位，确保回退后的新检查点与手动压缩基线均不丢失。
        if (kind == "USER_INPUT" || entry["source"] == "USER")
            && let Some(step) = entry["step_index"].as_u64()
            && !matches!(
                local_store::classify_native_user_entry(&entry),
                local_store::NativeUserClassification::IgnoredEmpty
            )
        {
            let has_tail = self.users.range(step..).next().is_some()
                || self.calls.range(step..).next().is_some()
                || self.checkpoints.range(step..).next().is_some()
                || self.manual_checkpoints.range(step..).next().is_some();
            if has_tail {
                let existing_ts = [
                    self.users
                        .range(step..)
                        .next()
                        .map(|(&s, (ts, _))| (s, *ts)),
                    self.manual_checkpoints
                        .range(step..)
                        .next()
                        .map(|(&s, &ts)| (s, ts)),
                    self.checkpoints
                        .range(step..)
                        .next()
                        .map(|(&s, cp)| (s, cp.at)),
                    self.calls
                        .range(step..)
                        .next()
                        .and_then(|(&s, (_, u))| u["lastObservedAtMs"].as_u64().map(|ts| (s, ts))),
                ]
                .into_iter()
                .flatten()
                .filter(|(_, ts)| *ts > 0)
                .min_by_key(|(s, _)| *s)
                .map(|(_, ts)| ts);
                let new_ts = Some(timestamp(&entry["created_at"])).filter(|&ts| ts > 0);
                if local_store::is_user_input_rewind(step, existing_ts, new_ts) {
                    let _ = self.users.split_off(&step);
                    let _ = self.calls.split_off(&step);
                    let _ = self.checkpoints.split_off(&step);
                    let _ = self.manual_checkpoints.split_off(&step);
                    self.latest_checkpoint_step = [
                        self.checkpoints.keys().next_back().copied(),
                        self.manual_checkpoints.keys().next_back().copied(),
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
                self.latest_checkpoint_step =
                    Some(self.latest_checkpoint_step.unwrap_or(0).max(cp.step));
                self.checkpoints.insert(cp.step, cp);
            }
            Some(super::checkpoints::Boundary::Manual) => {
                if let Some(step) = entry["step_index"].as_u64() {
                    self.manual_checkpoints
                        .insert(step, timestamp(&entry["created_at"]));
                    self.latest_checkpoint_step =
                        Some(self.latest_checkpoint_step.unwrap_or(0).max(step));
                }
            }
            Some(super::checkpoints::Boundary::Update(update)) => {
                if let Some(cp) = self.checkpoints.get_mut(&update.step) {
                    cp.apply_update(&update);
                }
            }
            None if kind == "CHECKPOINT" && entry["status"].as_str() == Some("DONE") => {
                // 与 transcript_parser.rs 对齐：任何已确认 DONE 的原生 CHECKPOINT（含带参 /compact 或 source=MODEL 检查点）
                // 均推进上下文失效步骤水位，杜绝随后 sessionMetrics 把检查点之前的旧 PLANNER_RESPONSE 写回圆环。
                if let Some(step) = entry["step_index"].as_u64()
                    && !self.checkpoints.contains_key(&step)
                {
                    self.manual_checkpoints
                        .entry(step)
                        .or_insert_with(|| timestamp(&entry["created_at"]));
                    self.latest_checkpoint_step =
                        Some(self.latest_checkpoint_step.unwrap_or(0).max(step));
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
            if let local_store::NativeUserClassification::TurnInput { identity, .. } =
                local_store::classify_native_user_entry(&entry)
            {
                // UI-002：只保存时间与规范复合指纹（兼容纯文本与纯多模态媒体），忽略空帧与 /compact 控制帧防止切裂上一有效轮次。
                self.users.insert(step, (at, identity.fingerprint));
            }
            return;
        }
        let usage = planner_usage(&entry);
        // 原生同一步骤的重复/补全记录替换原值，不追加成新的用量或计费项。
        // 旧步骤在新输入之后再次出现时仍保留原归属，不按日志追加顺序转移到新轮次。
        let owner = self
            .calls
            .get(&step)
            .and_then(|(owner, _)| *owner)
            .or_else(|| self.users.range(..step).next_back().map(|(step, _)| *step));
        self.calls.insert(step, (owner, usage));
        // UI-002：2048 只限制费用明细，不能销毁调用的 step、归属和计数。
        // 否则超过上限后回退会丢合法前缀，且复用 step 的新调用及旧调用补正会被拒绝。
        if let Some((&boundary, _)) = self.calls.iter().rev().nth(billing::MAX_PARTS)
            && let Some((_, usage)) = self.calls.get_mut(&boundary)
        {
            if let Some(obj) = usage.as_object_mut() {
                obj.remove("billingParts");
            }
            usage["billingComplete"] = json!(false);
            // 补正很早的调用不会移动明细边界，也不能重新突破预算。
            if step < boundary
                && let Some((_, usage)) = self.calls.get_mut(&step)
            {
                if let Some(obj) = usage.as_object_mut() {
                    obj.remove("billingParts");
                }
                usage["billingComplete"] = json!(false);
            }
        }
    }

    fn snapshot(&self) -> Snapshot {
        let mut groups: BTreeMap<u64, Vec<Value>> = BTreeMap::new();
        let mut request_steps: BTreeMap<u64, Vec<_>> = BTreeMap::new();
        let mut all = Vec::new();
        let mut unassigned = Vec::new();
        for (&step, (owner, usage)) in &self.calls {
            all.push(usage.clone());
            if let Some(owner) = owner {
                groups.entry(*owner).or_default().push(usage.clone());
                if usage["requestCompleted"] == true
                    && let (Some(output), Some(at)) = (
                        usage["outputTokens"].as_u64(),
                        usage["lastObservedAtMs"].as_u64(),
                    )
                {
                    request_steps
                        .entry(*owner)
                        .or_default()
                        .push(super::request_timing::Witness { step, output, at });
                }
            } else {
                unassigned.push(usage.clone());
            }
        }
        let turns = self
            .users
            .iter()
            .map(|(step, (at, fingerprint))| {
                let usage = combine(groups.get(step).map(Vec::as_slice).unwrap_or_default());
                let mut turn = json!({
                    "id": format!("agy-local-turn-{step}"),
                    "turnStartedAtMs": at,
                });
                let mut tm = elves_protocol_types::TurnMut::new(&mut turn);
                tm.set_metrics_user_hash(fingerprint.as_str());
                tm.set_acp_usage(usage);
                turn
            })
            .collect();
        let usage = combine(&all);
        let latest_checkpoint_step = self.latest_checkpoint_step;
        // 仅在最后一次 PLANNER_RESPONSE 之后没有更新的自动/手动压缩检查点时提供单步上下文占用，
        // 避免刚完成压缩但尚未落盘下一步骤时把压缩前上下文误写回上下文环。
        let last_context_usage = self
            .calls
            .iter()
            .next_back()
            .and_then(|(&step, (_, call))| {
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
            request_steps,
            // 展示侧只推最近 128 个检查点；账本保留旧边界，较深回退仍能恢复正确上下文基线。
            checkpoints: self
                .checkpoints
                .values()
                .rev()
                .take(128)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect(),
            usage,
            unassigned_usage: combine(&unassigned),
            context_checkpoint: latest_checkpoint_step.and_then(|step| {
                self.checkpoints
                    .get(&step)
                    .map(|cp| (step, cp.at))
                    .or_else(|| self.manual_checkpoints.get(&step).map(|at| (step, *at)))
            }),
            last_context_usage,
            complete,
        }
    }
}

#[cfg(test)]
pub(crate) fn read(root: &Path, native_id: &str) -> std::io::Result<Option<Arc<Snapshot>>> {
    let Some((path, _, _)) = local_store::find_metrics_transcript_file_checked(root, native_id)?
    else {
        return Ok(None);
    };
    read_file(&path).map(Some)
}

pub(crate) fn read_persisted(
    root: &Path,
    native_id: &str,
    directory: &Path,
) -> std::io::Result<Option<Arc<Snapshot>>> {
    let Some((path, _, _)) = local_store::find_metrics_transcript_file_checked(root, native_id)?
    else {
        return Ok(None);
    };
    // UI-002：账本属于 Elves；绝不改写 CLI 转录。绝对源路径含实例根目录，防止跨实例同 ID 串用。
    let path = std::fs::canonicalize(path)?;
    let state = directory.join("antigravity-metrics").join(format!(
        "{}.json",
        elves_core::sha256_hex(path.to_string_lossy().as_ref())
    ));
    read_cached(&path, Some(&state)).map(Some)
}

#[cfg(test)]
pub(crate) fn read_file(path: &Path) -> std::io::Result<Arc<Snapshot>> {
    read_cached(path, None)
}

type CacheKey = (PathBuf, Option<PathBuf>);
type CacheSlot = Arc<Mutex<Option<Cached>>>;
type Cache = Mutex<HashMap<CacheKey, CacheSlot>>;

fn cache() -> &'static Cache {
    static CACHE: OnceLock<Cache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_cached(path: &Path, state: Option<&Path>) -> std::io::Result<Arc<Snapshot>> {
    let slot = {
        let mut cache = cache().lock().unwrap_or_else(|e| e.into_inner());
        let key = (path.to_owned(), state.map(Path::to_owned));
        if cache.len() >= CACHE_CAPACITY
            && !cache.contains_key(&key)
            && let Some(old) = cache
                .iter()
                .find(|(_, slot)| Arc::strong_count(slot) == 1)
                .map(|(key, _)| key.clone())
        {
            cache.remove(&old);
        }
        cache
            .entry(key)
            .or_insert_with(|| Arc::new(Mutex::new(None)))
            .clone()
    };
    // 同源读取串行，跨源互不阻塞；淘汰不移除正在读取的 slot，旧请求不能覆盖较新游标。
    let mut cached = slot.lock().unwrap_or_else(|e| e.into_inner());
    let (next, snapshot) = advance(path, state, cached.as_ref())?;
    *cached = Some(next);
    Ok(snapshot)
}

fn prefix_digest(file: &mut File, len: u64) -> std::io::Result<Sha256> {
    file.seek(SeekFrom::Start(0))?;
    let mut digest = Sha256::new();
    let mut remaining = len;
    let mut buffer = [0; 64 * 1024];
    while remaining > 0 {
        let n = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..n])?;
        digest.update(&buffer[..n]);
        remaining -= n as u64;
    }
    Ok(digest)
}

fn advance(
    path: &Path,
    state: Option<&Path>,
    cached: Option<&Cached>,
) -> std::io::Result<(Cached, Arc<Snapshot>)> {
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let identity = file_identity(&file)?;
    let (len, modified) = (metadata.len(), metadata.modified().ok());
    let restored = if cached.is_none() {
        // 丢失、损坏或旧版本账本只触发重建，不能把它当成已覆盖整个原生文件。
        state
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice::<Cached>(&bytes).ok())
    } else {
        None
    };
    let previous = cached
        .or(restored.as_ref())
        .filter(|c| c.version == LEDGER_VERSION && c.identity == identity && c.offset <= len);
    let unchanged = previous.is_some_and(|c| c.len == len && c.modified == modified);
    if unchanged
        && let Some(c) = cached
        && c.offset == len
        && let Some(snapshot) = &c.snapshot
    {
        return Ok((c.clone(), snapshot.clone()));
    }
    // 身份、长度、mtime 或末尾指纹都不足以证明旧前缀未变。源改变或从磁盘恢复时
    // 流式核对完整已消费前缀；只校验字节，不重复解析历史 JSON，也不长期保留正文。
    let mut digest = if let Some(c) = previous {
        prefix_digest(&mut file, c.offset)?
    } else {
        Sha256::new()
    };
    let valid =
        previous.is_some_and(|c| format!("{:x}", digest.clone().finalize()) == c.prefix_hash);
    if !valid {
        digest = Sha256::new();
    }
    let mut next = if valid {
        previous.unwrap().clone()
    } else {
        Cached {
            version: LEDGER_VERSION,
            identity,
            len,
            modified,
            offset: 0,
            prefix_hash: String::new(),
            skipping_line: false,
            ledger: Ledger {
                complete: true,
                ..Default::default()
            },
            snapshot: None,
        }
    };
    next.len = len;
    next.modified = modified;
    // 每次后台读取从上次完整行继续，最多解析 8 MiB；文件不再追加也能补齐旧历史。
    file.seek(SeekFrom::Start(next.offset))?;
    let mut bytes = Vec::new();
    (&mut file)
        .take(len.saturating_sub(next.offset).min(MAX_READ_BYTES))
        .read_to_end(&mut bytes)?;
    let mut start = 0;
    if next.skipping_line {
        start = bytes
            .iter()
            .position(|b| *b == b'\n')
            .map_or(bytes.len(), |i| i + 1);
        next.skipping_line = start == bytes.len() && bytes.last() != Some(&b'\n');
    }
    let end = bytes
        .iter()
        .rposition(|b| *b == b'\n')
        .map_or(start, |i| i + 1);
    for line in bytes[start..end].split(|b| *b == b'\n') {
        next.ledger.consume(line);
    }
    let consumed = if end == 0 && bytes.len() as u64 == MAX_READ_BYTES {
        // 超过单行预算时明确记录缺口并跨段跳到行尾，不能死循环或把截断 JSON 当完整调用。
        next.ledger.complete = false;
        next.ledger.checkpoint_origin.invalidate_input();
        next.skipping_line = true;
        bytes.len()
    } else {
        end
    };
    next.offset += consumed as u64;
    digest.update(&bytes[..consumed]);
    next.prefix_hash = format!("{:x}", digest.finalize());
    let mut snapshot = next.ledger.snapshot();
    if next.offset < len || next.skipping_line {
        // 补扫期间仍提供最新一轮明细，但尾部小计不具有会话全覆盖证明。
        let tail_start = len.saturating_sub(MAX_READ_BYTES);
        file.seek(SeekFrom::Start(tail_start))?;
        let mut tail = Vec::new();
        (&mut file).take(MAX_READ_BYTES).read_to_end(&mut tail)?;
        let start = if tail_start > 0 {
            tail.iter()
                .position(|b| *b == b'\n')
                .map_or(tail.len(), |i| i + 1)
        } else {
            0
        };
        let end = tail
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(start, |i| i + 1);
        let mut partial = Ledger::default();
        for line in tail[start..end].split(|b| *b == b'\n') {
            partial.consume(line);
        }
        snapshot = partial.snapshot();
        snapshot.complete = false;
    }
    // 校验解析时实际看到的字节，避免“先解析旧内容，后给新内容做哈希”的并发改写漏洞。
    // 只在已消费范围外继续追加不撤销本次已确认进度，否则持续输出的大会话可能永远补不完。
    let verified_hash = format!("{:x}", prefix_digest(&mut file, next.offset)?.finalize());
    let after = file.metadata()?;
    if after.len() < len
        || verified_hash != next.prefix_hash
        || file_identity(&File::open(path)?)? != identity
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::WouldBlock,
            "AGY 转录读取期间发生变化，请重试",
        ));
    }
    let snapshot = Arc::new(snapshot);
    next.snapshot = Some(snapshot.clone());
    if let Some(state) = state {
        let bytes = serde_json::to_vec(&next).map_err(std::io::Error::other)?;
        crate::settings::atomic_write(state, &bytes).map_err(std::io::Error::other)?;
    }
    Ok((next, snapshot))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn user(step: u64, text: &str, time: &str) -> Value {
        json!({"type":"USER_INPUT","step_index":step,"created_at":time,"content":text})
    }

    fn call(step: u64, input: u64, output: u64) -> Value {
        json!({"type":"PLANNER_RESPONSE","step_index":step,"created_at":"2026-12-06T00:10:01Z",
            "model":"gemini-4-neon","input_tokens":input,"cache_read_tokens":0,"output_tokens":output})
    }

    fn consume(ledger: &mut Ledger, row: Value) {
        ledger.consume(&serde_json::to_vec(&row).unwrap());
    }

    #[test]
    fn ledger_rewind_after_billing_limit_preserves_prefix_and_accepts_reused_steps() {
        for with_prefix in [false, true] {
            let mut ledger = Ledger {
                complete: true,
                ..Default::default()
            };
            consume(&mut ledger, user(0, "前缀", "2026-12-06T00:00:00Z"));
            let start = if with_prefix {
                consume(&mut ledger, call(1, 2, 1));
                consume(&mut ledger, user(2, "旧分支", "2026-12-06T00:01:00Z"));
                3
            } else {
                1
            };
            for step in start..start + billing::MAX_PARTS as u64 + 2 {
                consume(&mut ledger, call(step, 2, 1));
            }
            assert_eq!(ledger.snapshot().usage["billingComplete"], false);
            let snapshot = ledger.snapshot();
            let mut metrics =
                json!({"source":"antigravity-acp","totalTokens":total(&snapshot.usage)});
            attach_usage_bill(&mut metrics, &snapshot.usage);
            let prices =
                json!({"gemini-4-neon":{"input_cost_per_token":1.0,"output_cost_per_token":2.0}});
            let usd = billing::with_prices(metrics, &prices)["billing"]["sessionTotalCostUsd"]
                .as_f64()
                .unwrap();
            assert_eq!(
                usd,
                (billing::MAX_PARTS + 2 + usize::from(with_prefix)) as f64 * 4.0
            );
            consume(
                &mut ledger,
                user(start - 1, "新分支", "2026-12-06T00:02:00Z"),
            );
            consume(&mut ledger, call(start, 10, 1));
            let snapshot = ledger.snapshot();
            assert!(snapshot.complete);
            assert_eq!(
                total(&snapshot.usage),
                Some(if with_prefix { 14 } else { 11 })
            );
            assert_eq!(snapshot.usage["steps"], if with_prefix { 2 } else { 1 });
            // 冷重放和持久化恢复均不再依赖已经销毁的 carried/retired_step。
            let restored: Ledger =
                serde_json::from_slice(&serde_json::to_vec(&ledger).unwrap()).unwrap();
            assert_eq!(restored.snapshot().usage, snapshot.usage);
        }
    }

    #[test]
    fn ledger_old_call_correction_and_old_user_rewind_survive_detail_retirement() {
        let mut ledger = Ledger {
            complete: true,
            ..Default::default()
        };
        consume(&mut ledger, user(0, "起点", "2026-12-06T00:00:00Z"));
        let mut incomplete = call(1, 2, 1);
        incomplete
            .as_object_mut()
            .unwrap()
            .remove("cache_read_tokens");
        consume(&mut ledger, incomplete);
        for step in 2..billing::MAX_PARTS as u64 + 3 {
            consume(&mut ledger, call(step, 2, 1));
        }
        assert!(!ledger.snapshot().complete);
        consume(&mut ledger, call(1, 2, 1));
        let repaired = ledger.snapshot();
        assert!(repaired.complete, "补正旧调用的缺字段后可以恢复完整累计");
        assert!(repaired.usage["billingBook"].is_object());
        assert_eq!(
            total(&repaired.usage),
            Some((billing::MAX_PARTS as u64 + 2) * 3)
        );
        consume(&mut ledger, call(1, 2, 1));
        assert_eq!(ledger.snapshot().usage, repaired.usage, "重复补正不能双算");
        for i in 1..=140 {
            consume(
                &mut ledger,
                user(3000 + i * 2, "后续", "2026-12-06T00:01:00Z"),
            );
            consume(&mut ledger, call(3001 + i * 2, 2, 1));
        }
        consume(&mut ledger, user(0, "重新开始", "2026-12-06T00:02:00Z"));
        consume(&mut ledger, call(1, 10, 1));
        assert_eq!(
            total(&ledger.snapshot().usage),
            Some(11),
            "超过 128 个输入仍可撤销旧分支"
        );
    }

    #[test]
    fn prompt_usage_without_transcript_detail_still_bills_session() {
        // 用户要求（2026-12-09）：ACP prompt 汇总领先于转录时，普通型号与阶梯价型号统一按基础档照常计价而不是置空。
        let prompt = json!({"inputTokens":10,"outputTokens":2,"cachedReadTokens":30,"thoughtTokens":1,
            "totalTokens":42,"source":"prompt","promptScope":"single","model":"gemini-4-neon-high"});
        let usage = combine(&[prompt.clone()]);
        let mut metrics = json!({"source":"antigravity-acp","totalTokens":42});
        attach_usage_bill(&mut metrics, &usage);
        let flat = json!({"gemini-4-neon":{"input_cost_per_token":1.0,"output_cost_per_token":2.0,"cache_read_input_token_cost":0.5}});
        let billed = billing::with_prices(metrics.clone(), &flat);
        assert_eq!(
            billed["billing"]["sessionTotalCostUsd"].as_f64(),
            Some(29.0)
        );
        // 阶梯价型号缺单次上下文时回退按基础档估算（10*1.0 + 2*2.0 + 30*0.5 = 29.0）；分项与合计不一致的汇总仍不计价。
        let tiered = json!({"gemini-4-neon":{"input_cost_per_token":1.0,"input_cost_per_token_above_200k_tokens":2.0,
            "output_cost_per_token":2.0,"cache_read_input_token_cost":0.5}});
        assert_eq!(
            billing::with_prices(metrics, &tiered)["billing"]["sessionTotalCostUsd"].as_f64(),
            Some(29.0)
        );
        let mut mismatch = prompt;
        mismatch["totalTokens"] = json!(43);
        assert!(add_session_bill(&mut billing::SessionBill::default(), &mismatch).is_none());
    }

    #[test]
    fn persisted_reader_completes_large_history_without_append_and_resumes_after_eviction() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let state = dir.path().join("state.json");
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            "{}",
            user(0, "私密正文不入账本", "2026-12-06T00:00:00Z")
        )
        .unwrap();
        writeln!(file, "{}", call(1, 100, 10)).unwrap();
        // 合法且有界的行跨越首次 8 MiB 解析预算，模拟大量工具/正文历史。
        let filler = format!("{}\n", " ".repeat(1023));
        for _ in 0..9 * 1024 {
            file.write_all(filler.as_bytes()).unwrap();
        }
        writeln!(file, "{}", call(2, 200, 20)).unwrap();
        drop(file);
        let (_, partial) = advance(&path, Some(&state), None).unwrap();
        assert!(!partial.complete);
        let persisted: Cached = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        assert!(persisted.offset > 0 && persisted.offset < persisted.len);
        assert!(
            !std::fs::read_to_string(&state)
                .unwrap()
                .contains("私密正文不入账本")
        );
        // 不携带内存状态，且文件完全不追加，仍按持久化进度继续补齐。
        let (_, completed) = advance(&path, Some(&state), None).unwrap();
        assert!(completed.complete);
        assert_eq!(total(&completed.usage), Some(330));
        assert_eq!(
            total(&read_cached(&path, Some(&state)).unwrap().usage),
            Some(330)
        );
        for i in 0..CACHE_CAPACITY + 2 {
            let other = dir.path().join(format!("other-{i}.jsonl"));
            std::fs::write(&other, b"\n").unwrap();
            read_file(&other).unwrap();
        }
        let restored = read_cached(&path, Some(&state)).unwrap();
        assert!(restored.complete);
        assert_eq!(total(&restored.usage), Some(330));
        let (_, restarted) = advance(&path, Some(&state), None).unwrap();
        assert!(restarted.complete);
        assert_eq!(restarted.usage, restored.usage);
    }

    #[test]
    fn persisted_reader_detects_old_prefix_rewrite_even_when_tail_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let state = dir.path().join("state.json");
        let first = format!(
            "{}\n{}\n{}\n",
            user(0, "a", "2026-12-06T00:00:00Z"),
            call(1, 100, 10),
            " ".repeat(1024)
        );
        std::fs::write(&path, &first).unwrap();
        let (before, snapshot) = advance(&path, Some(&state), None).unwrap();
        assert_eq!(total(&snapshot.usage), Some(110));
        let rewritten = first.replace("\"input_tokens\":100", "\"input_tokens\":200");
        std::fs::write(&path, format!("{rewritten}{}\n", call(2, 20, 2))).unwrap();
        let (_, after) = advance(&path, Some(&state), Some(&before)).unwrap();
        assert!(after.complete);
        assert_eq!(total(&after.usage), Some(232));
        let (_, cold) = advance(&path, Some(&state), None).unwrap();
        assert_eq!(cold.usage, after.usage);
        // 截断或原子替换均重建，旧全量不能残留。
        std::fs::remove_file(&path).unwrap();
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n",
                user(0, "b", "2026-12-06T00:01:00Z"),
                call(1, 3, 1)
            ),
        )
        .unwrap();
        let (_, replaced) = advance(&path, Some(&state), None).unwrap();
        assert_eq!(total(&replaced.usage), Some(4));
    }

    #[test]
    fn persisted_reader_rebuilds_corrupt_state_and_propagates_write_failure() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("history.jsonl");
        let state = dir.path().join("state.json");
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n",
                user(0, "a", "2026-12-06T00:00:00Z"),
                call(1, 4, 1)
            ),
        )
        .unwrap();
        std::fs::write(&state, b"{broken").unwrap();
        let (_, rebuilt) = advance(&path, Some(&state), None).unwrap();
        assert!(rebuilt.complete);
        assert_eq!(total(&rebuilt.usage), Some(5));
        let blocked = dir.path().join("directory-not-file");
        std::fs::create_dir(&blocked).unwrap();
        assert!(
            advance(&path, Some(&blocked), None).is_err(),
            "持久化失败须报告，不能静默冒充已保存"
        );
    }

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
        assert_eq!(
            snap.usage["outputTokens"], 25,
            "仅统计 step 1 (10) + 新 step 3 (15)，不双算旧 step 3/4"
        );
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
        assert_eq!(mid.context_checkpoint.map(|(step, _)| step), Some(3));
        assert!(
            mid.last_context_usage.is_none(),
            "step 3 手动检查点仍晚于 step 1，不能回显压缩前上下文"
        );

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
        assert_eq!(
            after.checkpoints.len(),
            1,
            "回退后复用较小 step_index 的新自动检查点不得被旧高水位吞掉"
        );
        assert_eq!(after.checkpoints[0].step, 6);
        assert_eq!(
            after.usage["outputTokens"], 35,
            "仅统计 step 1 (20) + 新 step 5 (15)"
        );
    }

    #[test]
    fn side_first_turn_boundary_prefix_strips_before_metrics_and_checkpoint_hash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript_full.jsonl");
        let boundary = super::super::sides::build_side_first_prompt_boundary(Some("parent-99"));
        let rows = [
            json!({
                "step_index": 20,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-09T02:18:23Z",
                "content": format!("<USER_REQUEST>\n{boundary}\n\n帮我分析代码\n</USER_REQUEST>")
            }),
            json!({
                "step_index": 21,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-09T02:18:25Z",
                "model": "gemini-4-neon-high",
                "input_tokens": 200,
                "cache_read_tokens": 1000,
                "output_tokens": 50
            }),
            json!({
                "step_index": 22,
                "source": "SYSTEM",
                "type": "CHECKPOINT",
                "status": "DONE",
                "created_at": "2026-12-09T02:18:46Z",
                "input_tokens": 1200,
                "cache_read_tokens": 0,
                "output_tokens": 300
            }),
        ];
        let mut content = rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        content.push('\n');
        std::fs::write(&path, &content).unwrap();

        let snap = read_file(&path).unwrap();
        assert_eq!(snap.turns.len(), 1);
        assert_eq!(
            snap.turns[0]["_metricsUserHash"],
            elves_core::sha256_hex("帮我分析代码"),
            "用量账本必须对剥离边界后的干净用户原文计算指纹"
        );
        assert_eq!(snap.checkpoints.len(), 1);

        let sent_ms = chrono::DateTime::parse_from_rfc3339("2026-12-09T02:18:23Z")
            .unwrap()
            .timestamp_millis() as u64;
        let mut managed_turns = vec![json!({
            "id": "agy-turn-side-1",
            "status": "inProgress",
            "turnStartedAtMs": sent_ms,
            "items": [{
                "id": "agy-turn-side-1-user",
                "type": "userMessage",
                "sentAtMs": sent_ms,
                "content": [{ "type": "text", "text": "帮我分析代码" }]
            }]
        })];
        assert!(
            super::super::checkpoints::merge(&mut managed_turns, &snap.checkpoints),
            "托管首轮（干净原文）必须命中带边界前缀原生转录中的自动压缩检查点"
        );
        assert_eq!(
            managed_turns[0]["_agyCheckpoints"].as_array().map(Vec::len),
            Some(1)
        );
    }

    #[test]
    fn empty_and_compact_user_inputs_do_not_split_ledger_or_drop_witnesses_while_pure_media_isolates_hashes()
     {
        // 复现 d0f28a59-029b-4d51-afd5-6683d980f1f3 场景：
        // 1) step 62 正常用户输入后，step 67 出现无文本无媒体的空 USER_INPUT，不得切裂 68/70/72 的 331,971 tokens 与检查点归属；
        // 2) 纯单图与纯双图 USER_INPUT 各自生成独立非空复合指纹，不退化为 sha256("") 碰撞。
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("transcript_full.jsonl");
        let rows = [
            json!({
                "step_index": 62,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:24Z",
                "content": "<USER_REQUEST>\n第一轮提问\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 63,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:27Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 2739,
                "cache_read_tokens": 101820,
                "output_tokens": 349,
                "content": "初步查看"
            }),
            json!({
                "step_index": 66,
                "source": "USER",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:33Z",
                "content": "The following is an <EPHEMERAL_MESSAGE> not actually sent by the user.\n\n<EPHEMERAL_MESSAGE>\nstep reminder\n</EPHEMERAL_MESSAGE>"
            }),
            json!({
                "step_index": 67,
                "source": "USER",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:36Z",
                "content": "<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nts\n</ADDITIONAL_METADATA>"
            }),
            json!({
                "step_index": 68,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:42Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 2626,
                "cache_read_tokens": 104552,
                "output_tokens": 2017,
                "content": "继续完成"
            }),
            json!({
                "step_index": 69,
                "source": "SYSTEM",
                "type": "CHECKPOINT",
                "status": "DONE",
                "created_at": "2026-12-22T07:19:48Z",
                "input_tokens": 1000,
                "cache_read_tokens": 0,
                "output_tokens": 200
            }),
            json!({
                "step_index": 73,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:10Z",
                "content": "<USER_REQUEST>\n</USER_REQUEST>",
                "media": [{ "mime_type": "image/png", "uri": "file:///brain/d0f28a59/.user_uploaded/a.png" }]
            }),
            json!({
                "step_index": 74,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:13Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 500,
                "cache_read_tokens": 1000,
                "output_tokens": 120,
                "content": "单图分析"
            }),
            json!({
                "step_index": 80,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:30Z",
                "content": "<USER_REQUEST>\n</USER_REQUEST>",
                "media": [
                    { "mime_type": "image/png", "uri": "file:///brain/d0f28a59/.user_uploaded/b.png" },
                    { "mime_type": "image/png", "uri": "file:///brain/d0f28a59/.user_uploaded/c.png" }
                ]
            }),
            json!({
                "step_index": 81,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T07:20:34Z",
                "model": "gemini-helium-xhigh",
                "input_tokens": 600,
                "cache_read_tokens": 1500,
                "output_tokens": 240,
                "content": "双图对比"
            }),
        ];
        let mut raw = rows
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        raw.push('\n');
        std::fs::write(&path, &raw).unwrap();

        let snap = read_file(&path).unwrap();
        let parsed = local_store::parse_transcript_jsonl(&raw, "d0f28a59");
        assert_eq!(
            snap.turns.len(),
            parsed.turns.len(),
            "增量账本与全文投影的轮次边界必须严格一致"
        );
        assert_eq!(snap.turns.len(), 3);
        // step 63 (104908) + step 68 (109195) 完整归属至 step 62，绝不被空 step 66/67 切裂。
        assert_eq!(snap.turns[0]["_acpUsage"]["totalTokens"], 104_908 + 109_195);
        assert_eq!(snap.turns[0]["_acpUsage"]["outputTokens"], 349 + 2017);
        assert_eq!(
            snap.request_steps.get(&62).map(Vec::len),
            Some(2),
            "step 63 与 step 68 两个速度证人均须留在 step 62 名下"
        );
        assert_eq!(
            snap.checkpoints.len(),
            1,
            "空 step 66/67 不得清空 step 62 的自动压缩检查点归属"
        );

        let empty_sha = elves_core::sha256_hex("");
        let h1 = snap.turns[1]["_metricsUserHash"].as_str().unwrap();
        let h2 = snap.turns[2]["_metricsUserHash"].as_str().unwrap();
        assert_ne!(h1, empty_sha);
        assert_ne!(h2, empty_sha);
        assert_ne!(h1, h2, "纯单图与纯双图必须拥有互不碰撞的独立指纹");

        // 边界补充：首步 step 0 为手动 /compact（不入 ledger.users）后执行 /rewind 回退到 step 0，
        // 账本须与全文解析一致回卷 manual_checkpoints 与旧调用。
        let compact_rewind_rows = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T08:00:00Z",
                "content": "<USER_REQUEST>\n/compact\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1,
                "source": "SYSTEM",
                "type": "CHECKPOINT",
                "status": "DONE",
                "created_at": "2026-12-22T08:00:02Z"
            }),
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T08:01:00Z",
                "content": "<USER_REQUEST>\n回退重发首问\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T08:01:03Z",
                "model": "gemini-helium-high",
                "input_tokens": 100,
                "cache_read_tokens": 0,
                "output_tokens": 25,
                "content": "ok"
            }),
        ];
        let mut ledger = Ledger {
            complete: true,
            ..Default::default()
        };
        for row in compact_rewind_rows {
            consume(&mut ledger, row);
        }
        let rewound_snap = ledger.snapshot();
        assert_eq!(rewound_snap.turns.len(), 1);
        assert!(
            rewound_snap.context_checkpoint.is_none(),
            "step 0 手动 /compact 被回退后不得残留旧 manual_checkpoints 基线"
        );
        assert_eq!(total(&rewound_snap.usage), Some(125));
    }

    #[test]
    fn model_sourced_done_checkpoint_without_bare_compact_input_still_invalidates_prior_context() {
        let rows = [
            json!({
                "step_index": 0,
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "status": "DONE",
                "created_at": "2026-12-22T09:00:00Z",
                "content": "<USER_REQUEST>\n探索仓库\n</USER_REQUEST>"
            }),
            json!({
                "step_index": 1,
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "created_at": "2026-12-22T09:00:05Z",
                "model": "gemini-4-carbon-high",
                "input_tokens": 790_000,
                "cache_read_tokens": 0,
                "output_tokens": 7_000,
                "content": "完成"
            }),
            json!({
                "step_index": 2,
                "source": "MODEL",
                "type": "CHECKPOINT",
                "status": "DONE",
                "created_at": "2026-12-22T09:01:00Z",
                "model": "gemini-4-carbon-high",
                "input_tokens": 797_000,
                "cache_read_tokens": 0,
                "output_tokens": 3_200
            }),
        ];
        let mut ledger = Ledger {
            complete: true,
            ..Default::default()
        };
        for row in rows {
            consume(&mut ledger, row);
        }
        let snap = ledger.snapshot();
        assert_eq!(snap.context_checkpoint.map(|(step, _)| step), Some(2));
        assert!(
            snap.last_context_usage.is_none(),
            "source=MODEL 的完成 CHECKPOINT 同样必须推进水位，禁止回显压缩前 797k 上下文占用"
        );
    }
}
