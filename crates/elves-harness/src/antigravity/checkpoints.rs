//! AGY 自动压缩只认原生转录的完成检查点，不从上下文用量变化或消息正文猜测。

use elves_protocol_types::{TurnMut, TurnRef, internal_keys::*};
use serde_json::{Value, json};

/// AGY 原生转录 `CHECKPOINT.created_at` 为步骤开始时间；自动压缩后同轮下一步骤的 `created_at`
/// （或实测 ACP `usage_update` 对齐时间）可用来计算接近准确的耗时。超过 30 分钟视为异常跨度不采用。
const MAX_CALCULATED_DURATION_MS: u64 = 30 * 60 * 1000;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
struct NativeAnchor {
    step: u64,
    at: u64,
    user_hash: Option<String>,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct Origin {
    owner: Option<NativeAnchor>,
    manual: bool,
    last_checkpoint: Option<u64>,
    last_model: Option<(u64, String)>,
    pending_model: Option<(u64, String)>,
    pending_duration: Option<(u64, u64)>,
}

#[derive(Clone, Debug)]
pub(super) struct CheckpointUpdate {
    pub step: u64,
    pub model: Option<String>,
    pub duration_ms: Option<u64>,
}

pub(super) enum Boundary {
    Manual,
    Automatic(Checkpoint),
    Update(CheckpointUpdate),
}

impl Origin {
    pub fn invalidate_input(&mut self) {
        // 损坏行之后重新确认所属输入，但保留已处理的步骤号，避免同一检查点又显示一次。
        self.owner = None;
        self.manual = false;
        self.last_model = None;
        self.pending_model = None;
        self.pending_duration = None;
    }

    /// 官方 `/rewind` 后新派发的 `USER_INPUT` 会复用被回退轮次的 `step_index`；
    /// 同步回卷检查点去重水位与归属锚点，防止后续新产生的检查点因 `step <= old_last_checkpoint` 被静默丢弃。
    pub fn rewind_to(&mut self, step: u64, latest_checkpoint_step: Option<u64>) {
        if self.owner.as_ref().is_some_and(|owner| owner.step >= step) {
            self.owner = None;
        }
        self.manual = false;
        self.last_checkpoint = latest_checkpoint_step;
        self.last_model = None;
        self.pending_model = None;
        self.pending_duration = None;
    }

    pub fn observe(&mut self, row: &Value) -> Option<Boundary> {
        if row["type"] == "ERROR_MESSAGE"
            || matches!(row["status"].as_str(), Some("ERROR" | "INVALID"))
        {
            self.last_model = None;
            self.pending_model = None;
        }
        // 新用户输入开启下一轮，不能用跨轮等待时间计算上一轮的压缩耗时。
        if row["type"] == "USER_INPUT" || row["source"] == "USER" {
            self.last_model = None;
            self.pending_model = None;
            self.pending_duration = None;
            let raw_text = super::local_store::extract_user_request_text(
                row["content"].as_str().unwrap_or(""),
            );
            // AGY 侧边首条非斜杠消息落盘时带有 `<side_conversation_boundary>` 物理分界前缀，
            // 须先剥离再算 `user_hash`，避免托管轮次（存干净原文）与检查点归属哈希失配。
            let text = super::sides::strip_side_boundary_prefix(&raw_text)
                .map(str::trim)
                .unwrap_or(raw_text.as_str());
            self.manual = text == "/compact";
            if !self.manual {
                self.owner = row["step_index"]
                    .as_u64()
                    .filter(|_| !text.is_empty())
                    .map(|step| NativeAnchor {
                        step,
                        at: time(row),
                        user_hash: Some(crate::hash(text)),
                    });
            }
            return None;
        }
        // 用户要求自动压缩自行计算接近准确的耗时：AGY 原生 `CHECKPOINT.created_at` 是检查点开始时间，
        // 同轮紧随其后的首个非检查点步骤 `created_at` 与 ACP 完成时间对齐，差值即为本次自动压缩耗时。
        let resolved_duration = if row["type"] != "CHECKPOINT"
            && let Some((cp_step, cp_at)) = self.pending_duration
            && row["step_index"].as_u64().is_some_and(|s| s > cp_step)
        {
            self.pending_duration = None;
            let next_at = time(row);
            next_at
                .checked_sub(cp_at)
                .filter(|&ms| ms > 0 && ms <= MAX_CALCULATED_DURATION_MS)
                .map(|ms| (cp_step, ms))
        } else {
            None
        };
        if row["type"] == "PLANNER_RESPONSE" {
            // 自动压缩不应用手动模型配置。只用同次输入两侧连续的实际调用推定，跨切模、错误或缺失证据不填。
            let previous = self.pending_model.take();
            self.last_model = row["step_index"].as_u64().zip(
                row["model"]
                    .as_str()
                    .and_then(crate::compaction_facts::model)
                    .filter(|_| row["source"] == "MODEL" && row["status"] == "DONE")
                    .map(str::to_owned),
            );
            let resolved_model = previous.and_then(|(step, left)| {
                let (next, right) = self.last_model.as_ref()?;
                (*next > step && *right == left)
                    .then(|| (step, super::local_store::split_model_effort(right).0))
            });
            return match (resolved_duration, resolved_model) {
                (Some((d_step, ms)), Some((m_step, model))) if d_step == m_step => {
                    Some(Boundary::Update(CheckpointUpdate {
                        step: d_step,
                        model: Some(model),
                        duration_ms: Some(ms),
                    }))
                }
                (Some((d_step, ms)), _) => Some(Boundary::Update(CheckpointUpdate {
                    step: d_step,
                    model: None,
                    duration_ms: Some(ms),
                })),
                (None, Some((m_step, model))) => Some(Boundary::Update(CheckpointUpdate {
                    step: m_step,
                    model: Some(model),
                    duration_ms: None,
                })),
                (None, None) => None,
            };
        }
        // 原生系统也能从第 0 步开启独立会话，全程没有用户气泡。只认该会话的起点，不把截断的尾读当起点。
        if row["type"] == "SYSTEM_MESSAGE"
            && row["source"] == "SYSTEM"
            && row["status"] == "DONE"
            && row["step_index"] == 0
            && self.owner.is_none()
            && !self.manual
        {
            self.owner = Some(NativeAnchor {
                step: 0,
                at: time(row),
                user_hash: None,
            });
            return resolved_duration.map(|(step, ms)| {
                Boundary::Update(CheckpointUpdate {
                    step,
                    model: None,
                    duration_ms: Some(ms),
                })
            });
        }
        if let Some((step, ms)) = resolved_duration {
            return Some(Boundary::Update(CheckpointUpdate {
                step,
                model: None,
                duration_ms: Some(ms),
            }));
        }
        if row["type"] != "CHECKPOINT"
            || row["status"] != "DONE"
            || !matches!(row["source"].as_str(), Some("SYSTEM" | "MODEL"))
        {
            return None;
        }
        let step = row["step_index"].as_u64()?;
        if self.last_checkpoint.is_some_and(|seen| step <= seen) {
            return None;
        }
        self.last_checkpoint = Some(step);
        // 一条 /compact 只认领一次完成边界；重复记录不能变成第二次自动压缩。
        if std::mem::take(&mut self.manual) {
            return Some(Boundary::Manual);
        }
        let cp = Checkpoint::read(row, self.owner.as_ref())?;
        self.pending_model = self
            .last_model
            .take()
            .filter(|(s, _)| *s < step && cp.item["compactionModel"].is_null())
            .map(|(_, model)| (step, model));
        self.pending_duration =
            (cp.item["durationMs"].is_null() && cp.at > 0).then_some((step, cp.at));
        Some(Boundary::Automatic(cp))
    }
}

fn time(row: &Value) -> u64 {
    row["created_at"]
        .as_str()
        .and_then(|text| chrono::DateTime::parse_from_rfc3339(text).ok())
        .and_then(|t| u64::try_from(t.timestamp_millis()).ok())
        .unwrap_or(0)
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub(super) struct Checkpoint {
    pub step: u64,
    at: u64,
    owner: NativeAnchor,
    item: Value,
}

impl Checkpoint {
    fn read(row: &Value, owner: Option<&NativeAnchor>) -> Option<Self> {
        // 尾读看不到所属输入、手动 /compact、未结束或来源不明时，不发布“自动压缩”。
        let owner = owner?;
        if row["source"] != "SYSTEM" {
            return None;
        }
        let step = row["step_index"].as_u64()?;
        let at = time(row);
        if step <= owner.step || owner.at == 0 || at < owner.at {
            return None;
        }
        let mut item = json!({
            "id":format!("agy-local-compact-{step}"), "type":"contextCompaction", "backend":"antigravity",
            "source":"automatic","status":"completed","completed":true,"recordedAtMs":at,
            "nativeCheckpointStep":step,"remoteInlineEvent":true
        });
        if let Some(model) = row["model"]
            .as_str()
            .and_then(crate::compaction_facts::model)
        {
            crate::compaction_facts::set_model(
                &mut item,
                Some(&super::local_store::split_model_effort(model).0),
                "native",
            );
        }
        if let Some(ms) = row["duration_ms"].as_u64() {
            item["durationMs"] = json!(ms);
            item["compactionDurationSource"] = json!("native");
        }
        // 这是摘要调用的输入和输出，不是压缩后的上下文容量；不计算缩减比例或虚构起止耗时。
        if let Some(input) = row["input_tokens"]
            .as_u64()
            .zip(row["cache_read_tokens"].as_u64())
            .and_then(|(a, b)| a.checked_add(b))
        {
            item["summaryInputTokens"] = json!(input);
        }
        if let Some(output) = row["output_tokens"].as_u64() {
            item["summaryOutputTokens"] = json!(output);
        }
        Some(Self {
            step,
            at,
            owner: owner.clone(),
            item,
        })
    }

    pub fn item(&self) -> Value {
        self.item.clone()
    }
    pub fn signature(&self) -> (u64, bool, bool) {
        (
            self.step,
            self.item["compactionModel"].is_string(),
            self.item["durationMs"].is_u64(),
        )
    }

    pub fn infer(&mut self, model: &str) {
        crate::compaction_facts::set_model(&mut self.item, Some(model), "inferred");
    }

    pub fn set_calculated_duration(&mut self, ms: u64) {
        if ms > 0 && ms <= MAX_CALCULATED_DURATION_MS && duration_rank(&self.item) < 1 {
            self.item["durationMs"] = json!(ms);
            self.item["compactionDurationSource"] = json!("calculated");
        }
    }

    pub fn apply_update(&mut self, update: &CheckpointUpdate) {
        if let Some(model) = update.model.as_deref() {
            self.infer(model);
        }
        if let Some(ms) = update.duration_ms {
            self.set_calculated_duration(ms);
        }
    }

    fn summary_total(&self) -> Option<u64> {
        self.item["summaryInputTokens"]
            .as_u64()?
            .checked_add(self.item["summaryOutputTokens"].as_u64()?)
    }

    fn owns(&self, turn: &Value) -> bool {
        let Some(fingerprint) = &self.owner.user_hash else {
            return false;
        };
        let start = turn["turnStartedAtMs"]
            .as_u64()
            .or_else(|| turn["createdAt"].as_u64());
        if start.is_some_and(|s| s / 1000 > self.owner.at / 1000) {
            return false;
        }
        let local = turn["id"]
            .as_str()
            .is_some_and(|id| id.starts_with("agy-local-"));
        if !local
            && turn["turnCompletedAtMs"]
                .as_u64()
                .is_some_and(|end| end / 1000 < self.at / 1000)
        {
            return false;
        }
        turn["items"].as_array().into_iter().flatten().any(|i| {
            if i["type"] != "userMessage" {
                return false;
            }
            if local
                && i["id"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("agy-local-user-"))
                    .and_then(|s| s.parse::<u64>().ok())
                    != Some(self.owner.step)
            {
                return false;
            }
            let Some(at) = i["sentAtMs"].as_u64().or(start) else {
                return false;
            };
            if at / 1000 > self.owner.at / 1000 || local && at / 1000 != self.owner.at / 1000 {
                return false;
            }
            let text = i["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            crate::hash(text.trim()) == *fingerprint
        })
    }
}

/// 只合并已核实的检查点。托管轮把标记单独保存，不能打断 ACP 正在拼接的最后一段思考或回复。
pub(super) fn merge<T: crate::turn_cache::TurnMut>(
    turns: &mut [T],
    checkpoints: &[Checkpoint],
) -> bool {
    merge_evidence(turns, checkpoints, |_, _| {})
}

pub(super) fn recent_updates<T: crate::turn_cache::TurnMut>(
    turns: &mut [T],
    checkpoints: &[Checkpoint],
) -> Vec<Value> {
    let Some(last) = turns
        .last()
        .map(crate::turn_cache::TurnMut::as_value)
        .filter(|t| {
            t["id"]
                .as_str()
                .is_some_and(|id| id.starts_with("agy-turn-"))
        })
    else {
        return vec![];
    };
    // 前台只检查末轮新增的边界；同秒重复输入仍需经过全部可能轮次的唯一归属验证。
    let fresh: Vec<_> = checkpoints
        .iter()
        .filter(|cp| {
            !TurnRef::new(last)
                .agy_checkpoints()
                .and_then(Value::as_array)
                .is_some_and(|items| items.contains(&cp.item))
                && cp.owns(last)
        })
        .collect();
    let mut changed = Vec::new();
    merge_evidence(turns, fresh, |index, item| {
        changed.push((index, item.clone()))
    });
    changed
        .into_iter()
        .map(|(index, mut item)| {
            let turn = turns[index].as_value();
            if let Some(items) = turn["items"].as_array() {
                // 与历史投影共用同一个插入位置，只随事件发下一个正文 ID，不复制整轮回复。
                let at = insertion_index(items, &item);
                item["beforeItemId"] = items[at..]
                    .iter()
                    .find(|i| !i["nativeCheckpointStep"].is_u64())
                    .map_or(Value::Null, |i| i["id"].clone());
            }
            json!({"turnId":turn["id"],"item":item})
        })
        .collect()
}

fn merge_evidence<'a, T: crate::turn_cache::TurnMut>(
    turns: &mut [T],
    checkpoints: impl IntoIterator<Item = &'a Checkpoint>,
    mut on_change: impl FnMut(usize, &Value),
) -> bool {
    let mut changed = false;
    for cp in checkpoints {
        // 已从转录导入的条目按原生步骤和时间对齐，不重复生成，也不移动任何已有消息。
        let matched_local = turns
            .iter()
            .enumerate()
            .filter(|(_, t)| {
                let tv = t.as_value();
                !TurnRef::new(tv).agy_inherited_history()
                    && tv["id"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("agy-local-"))
            })
            .find_map(|(index, t)| {
                let items = t.as_value().get("items")?.as_array()?;
                let item_idx = items.iter().position(|i| {
                    i["id"] == cp.item["id"]
                        && i["type"] == "contextCompaction"
                        && i["recordedAtMs"]
                            .as_u64()
                            .or_else(|| i["completedAtMs"].as_u64())
                            == Some(cp.at)
                })?;
                Some((index, item_idx))
            });
        if let Some((index, item_idx)) = matched_local {
            let turn = turns[index].as_value_mut();
            if let Some(item) = turn
                .get_mut("items")
                .and_then(Value::as_array_mut)
                .and_then(|arr| arr.get_mut(item_idx))
                && replace_checkpoint(item, cp, None)
            {
                changed = true;
                on_change(index, item);
            }
            continue;
        }
        let mut matches = turns.iter().enumerate().filter(|(_, t)| {
            let tv = t.as_value();
            !TurnRef::new(tv).agy_inherited_history() && cp.owns(tv)
        });
        let Some((index, _)) = matches.next() else {
            continue;
        };
        if matches.next().is_some() {
            continue;
        }
        let turn = turns[index].as_value_mut();
        // 下一步 PLANNER_RESPONSE 尚未刷盘前，复用本轮已收到的同用量 ACP 观测时间戳对齐秒级结束时间，
        // 与落盘后下一步骤 created_at 差值保持一致，避免实时与重读后数字跳动。
        let observed_duration = observed_checkpoint_duration(turn, cp);
        if !turn[KEY_AGY_CHECKPOINTS].is_array() {
            turn[KEY_AGY_CHECKPOINTS] = json!([]);
        }
        let Some(events) = turn[KEY_AGY_CHECKPOINTS].as_array_mut() else {
            continue;
        };
        if let Some(old) = events.iter_mut().find(|i| i["id"] == cp.item["id"]) {
            if replace_checkpoint(old, cp, observed_duration) {
                changed = true;
                on_change(index, old);
            }
        } else {
            let mut item = cp.item();
            if let Some(ms) = observed_duration
                && duration_rank(&item) < 1
            {
                item["durationMs"] = json!(ms);
                item["compactionDurationSource"] = json!("calculated");
            }
            events.push(item);
            if let Some(last) = events.last() {
                on_change(index, last);
            }
            changed = true;
        }
    }
    changed
}

fn duration_rank(item: &Value) -> u8 {
    let Some(ms) = item["durationMs"].as_u64() else {
        return 0;
    };
    match item["compactionDurationSource"].as_str() {
        Some("native") => 3,
        Some("observed") if ms > 0 => 2,
        Some("calculated") if ms > 0 => 1,
        _ => 0,
    }
}

fn observed_checkpoint_duration(turn: &Value, cp: &Checkpoint) -> Option<u64> {
    if cp.at == 0 || duration_rank(&cp.item) > 0 {
        return None;
    }
    let total = cp.summary_total()?;
    let observations = TurnRef::new(turn)
        .acp_usage_observations()
        .and_then(Value::as_array)?;
    let at_ms = observations.iter().find_map(|obs| {
        (obs["tokens"].as_u64() == Some(total))
            .then(|| obs["atMs"].as_u64())
            .flatten()
            .filter(|&at| at > cp.at)
    })?;
    let aligned_end = (at_ms / 1000) * 1000;
    let elapsed = if aligned_end > cp.at {
        aligned_end - cp.at
    } else {
        at_ms - cp.at
    };
    (elapsed > 0 && elapsed <= MAX_CALCULATED_DURATION_MS).then_some(elapsed)
}

fn replace_checkpoint(old: &mut Value, cp: &Checkpoint, fallback_duration: Option<u64>) -> bool {
    let mut next = cp.item();
    if let Some(ms) = fallback_duration
        && duration_rank(&next) < 1
    {
        next["durationMs"] = json!(ms);
        next["compactionDurationSource"] = json!("calculated");
    }
    // 增量尾读可能暂缺另一侧模型或耗时；同一步骤、同一原生时间才允许保留之前已证实的更高等级证据。
    if old["nativeCheckpointStep"] == cp.step && old["recordedAtMs"] == cp.at {
        crate::compaction_facts::set_model(
            &mut next,
            old["compactionModel"].as_str(),
            old["compactionModelSource"].as_str().unwrap_or(""),
        );
        if duration_rank(old) >= duration_rank(&next) && duration_rank(old) > 0 {
            next["durationMs"] = old["durationMs"].clone();
            next["compactionDurationSource"] = old["compactionDurationSource"].clone();
        }
    }
    if *old == next {
        return false;
    }
    *old = next;
    true
}

fn local_step(id: &str) -> Option<u64> {
    let (_, suffix) = id.strip_prefix("agy-local-")?.split_once('-')?;
    suffix.split('-').next()?.parse().ok()
}

fn insertion_index(items: &[Value], event: &Value) -> usize {
    let step = event["nativeCheckpointStep"].as_u64().unwrap_or(0);
    let at = event["recordedAtMs"].as_u64().unwrap_or(0);
    items
        .iter()
        .position(|i| {
            if let Some(native) = i["id"].as_str().and_then(local_step) {
                return native > step;
            }
            i["startedAtMs"]
                .as_u64()
                .or_else(|| i["sentAtMs"].as_u64())
                .is_some_and(|ms| ms / 1000 > at / 1000)
        })
        .unwrap_or(items.len())
}

pub(super) fn display(turn: &mut Value) {
    let Some(mut events) = TurnMut::new(turn).remove_field(KEY_AGY_CHECKPOINTS) else {
        return;
    };
    let (Some(events), Some(items)) = (events.as_array_mut(), turn["items"].as_array_mut()) else {
        return;
    };
    events.sort_by_key(|e| e["nativeCheckpointStep"].as_u64());
    for event in events.iter() {
        if !event["nativeCheckpointStep"].is_u64()
            || !event["recordedAtMs"].is_u64()
            || items.iter().any(|i| i["id"] == event["id"])
        {
            continue;
        }
        // 原生导入项有步骤号，托管 ACP 项有接收时间；同秒不倒置已显示的项。没有后项时就停在当前位置。
        let index = insertion_index(items, event);
        items.insert(index, event.clone());
    }
}
