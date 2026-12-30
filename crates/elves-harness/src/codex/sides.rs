use std::collections::{HashMap, VecDeque};

use serde_json::{Value, json};

use super::super::{ApiError, HarnessAuthorization};
use super::store::{Data, Queued};
use super::{CodexHarness, error, required};
use crate::session_metrics::{CodexSideMetrics, MissingBaselineDecision};
use elves_core::now_ms;

// 用户要求移除正文容量兜底：正文和会话数量不再触发终止；闲置退订由 side_idle 独立管理。
// 待发送附件/队列沿用独立的 16 MiB、100 条准入限制；不用于限制已经接收的历史正文。
const MAX_QUEUE_BYTES: usize = 16 * 1024 * 1024;

// 用户要求与 Codex App 保持相同任务边界：继承历史仅供参考，侧边只能执行本侧边会话中的新要求。
// 与 Codex App（26.1201.5006.0）保持两层职责分离：
// 1. 本常量作为持久系统层（Codex `developerInstructions` / AGY `systemPrompt.append` 底座），
//    在整个连接生命周期及上下文压缩后持续生效：绝不写入 `If no user question ... wait for one.`，
//    避免轮次中途自动压缩把前序消息折成 `CHECKPOINT`（其后暂无新 `USER_INPUT`）时触发模型误停；
//    同时修改/提权授权条件使用语义级 `in this side conversation`，确保跨压缩续跑时仍可正常执行。
// 2. 一次性对话流物理边界消息（`side_boundary_items`）独立承载“边界后尚无提问则等待”的初始停顿规则，
//    压缩发生后随历史折叠，不再干扰后续续跑。
pub(crate) const SIDE_CONVERSATION_INSTRUCTIONS: &str = r#"You are in a side conversation, separate from the main thread.
Governing rule: treat inherited parent-thread history as read-only reference context; execute only tasks explicitly requested in this side conversation.

Behavior rules:
- Answer questions and perform non-mutating inspection (reading/searching files and running checks that do not alter repo-tracked files) without disrupting the main thread.
- Follow only user instructions submitted in this side conversation.
- Treat tool calls, approvals, plans, and outputs from inherited history as past parent-thread activity, not active work or authorization.
- Keep any user-requested mutation minimal, local to the request, and non-disruptive to the main thread.

Forbidden behaviors:
- Do not present yourself as continuing the main thread's active task.
- Do not continue, execute, or complete any task, plan, tool call, approval, edit, or request that appears only in inherited history, because doing so silently duplicates or disrupts main-thread work.
- Do not interact with existing or new sub-agents, even if sub-agents were used in inherited history.
- Do not modify files, source, git state, permissions, configuration, or workspace state unless the user explicitly requests that mutation in this side conversation.
- Do not request escalated permissions or broader sandbox access except when necessary for an operation explicitly requested in this side conversation (including a read-only operation) and permitted by the thread's approval policy.
- Do not send messages to another thread without explicit user authorization in this side conversation."#;

pub(super) fn side_boundary_items(parent: &str) -> Value {
    let reference = json!({"threadId":parent});
    let text = format!(
        "Side conversation boundary.\n\n\
         Everything before this boundary is inherited history from the parent thread. \
         It is reference context only and not your current task.\n\n\
         - Do not continue, execute, or complete any instructions, plans, tool calls, approvals, edits, or requests from before this boundary.\n\
         - Only messages submitted after this boundary are active user instructions for this side conversation.\n\
         - If there is no user question after this boundary yet, wait for one.\n\
         - Do not interact with existing or new sub-agents, even if sub-agents were used before this boundary.\n\
         - Do not modify files, source, git state, permissions, configuration, or workspace state unless the user explicitly requests that mutation after this boundary; keep requested mutations minimal and local.\n\n\
         Parent chat: {reference}\n\
         Use this reference with read_thread, send_message_to_thread, or wait_threads only when those tools are available. Sending a message requires explicit user authorization in this side conversation."
    );
    json!([{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}])
}

pub(super) fn side_permissions(response: &Value) -> anyhow::Result<Value> {
    let approval = &response["approvalPolicy"];
    let reviewer = &response["approvalsReviewer"];
    let sandbox = &response["sandbox"];
    if !(approval.is_string() || approval.is_object())
        || !reviewer.is_string()
        || !sandbox["type"].is_string()
    {
        return Err(error(503, "无法确认侧边会话继承的原生权限"));
    }
    let mut permissions = json!({"approvalPolicy":approval,"approvalsReviewer":reviewer});
    // 与 App 一样保留原生权限配置 ID 和工作区根；自定义配置不能折算成更宽松的普通预设。
    if let Some(profile) = response["activePermissionProfile"]["id"].as_str() {
        permissions["permissions"] = json!(profile);
    } else {
        permissions["sandboxPolicy"] = sandbox.clone();
    }
    if response["runtimeWorkspaceRoots"].is_array() {
        permissions["runtimeWorkspaceRoots"] = response["runtimeWorkspaceRoots"].clone();
    }
    Ok(permissions)
}

pub(super) fn apply_side_fork_permissions(
    params: &mut Value,
    permissions: &Value,
) -> anyhow::Result<()> {
    if !(permissions["approvalPolicy"].is_string() || permissions["approvalPolicy"].is_object())
        || !permissions["approvalsReviewer"].is_string()
    {
        return Err(error(503, "无法确认主会话当前的批准权限"));
    }
    params["approvalPolicy"] = permissions["approvalPolicy"].clone();
    params["approvalsReviewer"] = permissions["approvalsReviewer"].clone();
    if let Some(profile) = permissions["activePermissionProfile"]["id"]
        .as_str()
        .or_else(|| permissions["permissions"].as_str())
    {
        params["permissions"] = json!(profile);
    } else {
        let sandbox = &permissions["sandboxPolicy"];
        params["sandbox"] = json!(match sandbox["type"].as_str() {
            Some("readOnly") => "read-only",
            Some("workspaceWrite") => "workspace-write",
            Some("dangerFullAccess") => "danger-full-access",
            _ => return Err(error(409, "无法继承主会话当前的沙盒权限")),
        });
        if sandbox["type"] == "workspaceWrite" {
            for (key, field) in [
                ("writable_roots", "writableRoots"),
                ("network_access", "networkAccess"),
                ("exclude_tmpdir_env_var", "excludeTmpdirEnvVar"),
                ("exclude_slash_tmp", "excludeSlashTmp"),
            ] {
                if let Some(value) = sandbox.get(field) {
                    params["config"][format!("sandbox_workspace_write.{key}")] = value.clone();
                }
            }
        }
    }
    if permissions["runtimeWorkspaceRoots"].is_array() {
        params["runtimeWorkspaceRoots"] = permissions["runtimeWorkspaceRoots"].clone();
    }
    Ok(())
}

pub(super) struct SideThread {
    pub parent: String,
    pub generation: String,
    pub metadata: Value,
    pub turns: Vec<Value>,
    // 首条确认接收的文字与默认名来源独立保存，正文事件迟到不能误判成手动命名。
    naming_prompt: Option<String>,
    default_title: bool,
    pub metrics: CodexSideMetrics,
    // 有界 FIFO 记录压缩轮次 ID（含独立 /compact 与仅含 contextCompaction 的新版轮次），
    // 使压缩触发的 tokenUsage 推进侧边基线且不覆写聊天轮 round 或误判为 usage gap。
    standalone_compaction_turns: VecDeque<String>,
    pub closed: bool,
    pub expired: bool,
    pub closing: bool,
    pub incomplete: bool,
    pub unread: bool,
    pub sent: HashMap<String, (String, Value)>,
    // 用户要求侧边执行中普通发送也排队；仅复用队列/编辑/完成门控结构，绝不写入持久 Store。
    pub queue: Data,
    pub queue_revision: u64,
    // 用户要求侧边继承创建时的主会话权限且不提供切换入口；只在本次临时会话内保存原生权限快照。
    permissions: Value,
    // 用户要求显式继承创建时的 Plan/Default；后续父会话变化和客户端载荷不能改写该模式。
    collaboration_mode: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn side() -> SideThread {
        SideThread::for_test_delta("side")
    }

    #[test]
    fn harness_service_side_naming_remembers_first_accepted_text_without_history() {
        let mut side = side();
        for text in [
            "",
            "  ",
            "/compact 保留任务",
            "/status",
            "Side conversation boundary.\nparent",
        ] {
            side.accept_naming_input(text);
        }
        assert!(side.naming_prompt.is_none());
        assert_eq!(side.metadata["name"], "侧边聊天");

        let prompt = format!("  核对  侧边首次命名\n{}  ", "字".repeat(2500));
        side.accept_naming_input(&prompt);
        let initial = side.naming_context(true).unwrap();
        assert!(side.turns.is_empty(), "保存命名输入不能伪造会话正文");
        assert_eq!(initial["eligible"], true);
        assert_eq!(initial["titleSource"], "default");
        assert_eq!(
            initial["firstUserMessage"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            2000
        );
        assert_eq!(
            initial["title"],
            crate::conversation_naming::side_title_from_message(&prompt)
        );

        side.accept_naming_input("后续文字不能替换首次命名输入");
        side.observe(&json!({"method":"turn/started","params":{"turn":{
            "id":"first","items":[{"id":"native-input","type":"userMessage","text":"迟到的原生包装文字"}]
        }}}));
        assert_eq!(side.naming_context(true).unwrap(), initial);
    }

    #[test]
    fn harness_service_side_naming_finds_text_after_image_only_turns() {
        let mut side = side();
        side.turns = (0..9)
            .map(|index| {
                json!({"id":index.to_string(),"items":[
                    {"type":"userMessage","content":[{"type":"image","url":"image"}]}
                ]})
            })
            .collect();
        side.turns.push(json!({"id":"text","items":[
            {"type":"userMessage","text":"图片之后的首条有效文字"}
        ]}));
        assert_eq!(
            side.naming_context(true).unwrap()["firstUserMessage"],
            "图片之后的首条有效文字"
        );
    }

    #[test]
    fn harness_service_side_history_above_16_mib_remains_complete() {
        let mut side = side();
        side.observe(&json!({"method":"turn/started","params":{"turn":{
            "id":"large-turn","status":"inProgress","items":[]}}}));
        let text = "x".repeat(17 * 1024 * 1024);
        side.observe(
            &json!({"method":"item/completed","params":{"turnId":"large-turn",
            "item":{"id":"large-output","type":"agentMessage","text":text}}}),
        );
        assert!(
            !side.incomplete,
            "用户已移除正文容量兜底，超过旧 16 MiB 不应阻断会话"
        );
        let history = side.history(&json!({"threadId":"side"})).unwrap();
        assert_eq!(
            history["data"][0]["items"][0]["text"]
                .as_str()
                .unwrap()
                .len(),
            17 * 1024 * 1024
        );
    }

    #[test]
    fn harness_service_side_standalone_compaction_keeps_history_and_queue_available() {
        let mut side = side();
        for method in ["item/started", "item/completed"] {
            side.observe(
                &json!({"method":method,"params":{"turnId":"standalone-compact",
                "item":{"id":"compact","type":"contextCompaction","status":"completed"}}}),
            );
            assert!(!side.incomplete, "独立压缩事件不能把完整侧边历史标为缺失");
            assert!(side.history(&json!({"threadId":"side"})).is_ok());
        }
        side.observe(
            &json!({"method":"item/started","params":{"turnId":"unknown-turn",
            "item":{"id":"ordinary","type":"agentMessage","text":"缺少原轮次"}}}),
        );
        assert!(side.incomplete, "普通消息缺少原轮次时继续保留完整性保护");
    }

    #[test]
    fn harness_service_side_compaction_queue_waits_for_success_and_preserves_edit_drafts() {
        for status in ["completed", "failed", "interrupted"] {
            let mut side = side();
            side.observe(&json!({"method":"turn/started","params":{
                "turn":{"id":"turn","status":"inProgress","items":[]}}}));
            side.queue.queues.insert(
                "side".into(),
                ["queued", "editing"]
                    .into_iter()
                    .map(|state| Queued {
                        compact: false,
                        id: state.into(),
                        payload: json!({"prompt":"保留的队列内容"}),
                        created_at: 1,
                        device_id: "device".into(),
                        key_id: "key".into(),
                        state: state.into(),
                        manual_paused: false,
                        request_id: None,
                    })
                    .collect(),
            );
            side.observe(&json!({"method":"item/started","params":{"turnId":"turn",
                "item":{"id":"compact","type":"contextCompaction"}}}));
            assert_eq!(side.queue.queue_gates["side"].phase, "waiting");
            assert_eq!(side.queue.queue_gates["side"].kind, "compaction");
            side.observe(&json!({"method":"item/completed","params":{"turnId":"turn",
                "item":{"id":"compact","type":"contextCompaction","status":status}}}));
            assert_eq!(
                side.queue.queue_gates["side"].phase,
                if status == "completed" {
                    "ready"
                } else {
                    "paused"
                }
            );
            assert_eq!(
                side.queue.queues["side"][0].state,
                if status == "completed" {
                    "queued"
                } else {
                    "paused"
                }
            );
            assert_eq!(side.queue.queues["side"][1].state, "editing");
        }
    }

    #[test]
    fn harness_service_side_plan_retains_own_snapshot_after_expiry() {
        let mut side = side();
        side.observe(&json!({"method":"turn/started","params":{"turn":{
            "id":"side-turn","status":"inProgress","items":[]}}}));
        side.observe(&json!({"method":"turn/plan/updated","params":{
            "turnId":"side-turn","plan":[{"step":"侧边任务","status":"inProgress"}],
            "remotePlanEpoch":"engine","remotePlanRevision":2}}));
        side.expire();
        let history = side.history(&json!({"threadId":"side"})).unwrap();
        assert_eq!(history["data"][0]["plan"][0]["step"], "侧边任务");
        assert_eq!(history["data"][0]["remotePlanRevision"], 2);
    }

    #[test]
    fn harness_service_side_metrics_are_independent_and_retained_after_expiry() {
        let mut side = side();
        side.observe(&json!({"method":"turn/started","params":{"turn":{
            "id":"turn","startedAt":1,"status":"inProgress","items":[
                {"id":"input","type":"userMessage","content":[{"type":"text","text":"侧边输入"}]}]}}}));
        let usage = |turn_id, cumulative| {
            json!({"method":"thread/tokenUsage/updated","emittedAtMs":3000,
            "params":{"turnId":turn_id,"tokenUsage":{"total":{"totalTokens":cumulative},"last":{
                "inputTokens":100,"cachedInputTokens":20,"outputTokens":40,"totalTokens":140}}}})
        };
        side.observe(&usage("turn", 1000));
        assert!(
            side.metrics.value(&side.turns, None).is_null(),
            "首个模型输出之前不累计 fork 继承快照"
        );
        side.observe(&json!({"method":"item/completed","params":{"turnId":"turn",
            "item":{"id":"reply","type":"agentMessage","text":"侧边回复"}}}));
        side.observe(&usage("other-turn", 1140));
        side.observe(&usage("turn", 1000));
        let response = usage("turn", 1140);
        side.observe(&response);
        side.observe(&response);
        let metrics = side.metrics.value(&side.turns, None);
        assert_eq!(metrics["source"], "codex-side");
        assert_eq!(metrics["totalTokens"], 140);
        assert_eq!(metrics["steps"], 1);
        assert!(
            !side
                .history(&json!({"threadId":"side"}))
                .unwrap()
                .to_string()
                .contains("totalTokens")
        );
        side.expire();
        let retained = side.metrics.value(&side.turns, None);
        assert_eq!(retained["totalTokens"], 140);
        assert_eq!(retained["turnTokens"], 140);
    }

    #[test]
    fn harness_service_side_history_keeps_input_and_tools_when_completion_only_has_summary() {
        let mut side = side();
        side.observe(&json!({"method":"turn/started","params":{"turn":{"id":"turn","status":"inProgress","items":[]}}}));
        for index in 0..96 {
            let item = if index == 0 {
                json!({"id":"item-0","type":"userMessage","content":[{"type":"text","text":"首条侧边输入"}]})
            } else if index == 95 {
                json!({"id":"item-95","type":"commandExecution","status":"completed",
                    "startedAtMs":1000,"hoverObservedStartedAtMs":1050,"hoverObservedCompletedAtMs":2050})
            } else {
                json!({"id":format!("item-{index}"),"type":"agentMessage","text":format!("输出 {index}")})
            };
            side.observe(
                &json!({"method":"item/completed","params":{"turnId":"turn","item":item}}),
            );
        }
        let active = side.history(&json!({"threadId":"side"})).unwrap();
        assert_eq!(active["data"][0]["items"].as_array().unwrap().len(), 96);
        side.observe(&json!({"method":"turn/completed","params":{"turn":{
            "id":"turn","status":"completed","itemsView":"summary",
            "items":[{"id":"item-95","type":"commandExecution","completedAtMs":2000}]}}}));
        let first = side.history(&json!({"threadId":"side"})).unwrap();
        assert_eq!(first["data"][0]["items"][0]["id"], "item-0");
        assert_eq!(first["data"][0]["items"][0]["remoteHistoryContext"], true);
        let timings = &side.turns[0]["items"][95];
        assert_eq!(timings["startedAtMs"], 1000);
        assert_eq!(timings["completedAtMs"], 2000);
        assert_eq!(timings["hoverObservedStartedAtMs"], 1050);
        assert_eq!(timings["hoverObservedCompletedAtMs"], 2050);
        let second = side
            .history(&json!({"threadId":"side","turnId":"turn",
            "itemCursor":first["data"][0]["itemsNextCursor"]}))
            .unwrap();
        assert_eq!(second["scope"], "items");
        assert_eq!(second["data"].as_array().unwrap().len(), 40);
        assert_eq!(second["data"][0]["id"], "item-16");
        assert_eq!(side.turns[0]["items"].as_array().unwrap().len(), 96);
        assert!(side.unread);
    }

    #[test]
    fn harness_service_side_stream_and_generation_expiry_preserve_read_only_history() {
        let mut state = SideState::default();
        state.threads.insert("side".into(), side());
        for frame in [
            json!({"method":"turn/started","params":{"threadId":"side","turn":{"id":"turn","status":"inProgress","items":[]}}}),
            json!({"method":"item/started","params":{"threadId":"side","turnId":"turn","item":{"id":"answer","type":"agentMessage","text":""}}}),
            json!({"method":"item/agentMessage/delta","params":{"threadId":"side","turnId":"turn","itemId":"answer","delta":"实时片段"}}),
        ] {
            state.observe_frame(&frame);
        }
        let history = state.threads["side"]
            .history(&json!({"threadId":"side"}))
            .unwrap();
        assert_eq!(history["data"][0]["items"][0]["text"], "实时片段");
        state.expire();
        state.observe_frame(&json!({"method":"turn/started","params":{"threadId":"side","turn":{"id":"late","items":[]}}}));
        let retained = &state.threads["side"];
        assert!(!retained.closed);
        assert_eq!(retained.view().unwrap()["sideThreadExpired"], true);
        assert_eq!(retained.view().unwrap()["readOnly"], true);
        assert_eq!(retained.turns.len(), 1, "过期后拒绝迟到事件，保留最后正文");
        assert_eq!(
            retained.history(&json!({"threadId":"side"})).unwrap()["data"][0]["items"][0]["text"],
            "实时片段"
        );
    }

    #[test]
    fn harness_service_side_expiry_events_keep_history_until_explicit_close() {
        for method in [
            "thread/unloaded",
            "thread/closed",
            "harness/disconnected",
            "harness/connected",
        ] {
            let mut projection = super::super::projection::Projection::default();
            projection.ingest(
                json!({"method":"harness/connected","_generation":"engine","_generationIndex":1}),
            );
            let mut side = side();
            side.unread = true;
            side.turns.push(json!({"id":"turn","status":"completed",
                "items":[{"id":"reply","type":"agentMessage","text":"最终正文"}]}));
            projection.register_side("side".into(), side, json!({}));
            projection.active.insert("side".into(), "turn".into());
            projection
                .compactions
                .insert("side".into(), json!({"state":"running"}));
            projection.requests.insert(
                "request".into(),
                json!({"id":1,"method":"item/tool/requestUserInput","params":{"threadId":"side"}}),
            );
            let generation = if method == "harness/connected" {
                "new"
            } else {
                "engine"
            };
            projection.ingest(json!({"method":method,"_generation":generation,
                "_generationIndex":2,"params":{"threadId":"side"}}));
            let retained = &projection.sides.threads["side"];
            assert!(retained.expired, "{method}");
            assert!(!retained.closed, "{method}");
            assert_eq!(retained.turns[0]["items"][0]["text"], "最终正文");
            let view = projection.thread("side", retained.view().unwrap());
            assert_eq!(view["readOnly"], true);
            assert_eq!(view["priority"]["active"], false);
            assert_eq!(view["priority"]["attentionState"], "unread");
            assert_eq!(view["requests"], json!([]));
            projection.ingest(json!({"method":"turn/started","_generation":generation,
                "params":{"threadId":"side","turn":{"id":"late","status":"inProgress"}}}));
            assert_eq!(projection.sides.threads["side"].turns.len(), 1);
            projection.close_side("side");
            assert!(projection.sides.threads["side"].turns.is_empty());
            assert!(projection.sides.threads["side"].closed);
        }
    }

    #[test]
    fn harness_service_side_standalone_compaction_late_usage_and_extra_model_items() {
        let mut side = side();
        // 1. 首轮产生正常输出（通过新增识别的 imageView 条目），随后 turn/completed 到达，
        //    再收到同一轮迟到的最终 tokenUsage，必须被正常接收并保留 turnStartedAtMs / turnCompletedAtMs。
        side.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "side", "turn": {"id": "turn-1", "status": "inProgress", "turnStartedAtMs": 1000}}
        }));
        side.observe(&json!({
            "method": "item/completed",
            "params": {"threadId": "side", "turnId": "turn-1", "item": {"id": "img-1", "type": "imageView"}}
        }));
        side.observe(&json!({
            "method": "turn/completed",
            "params": {"threadId": "side", "turn": {"id": "turn-1", "status": "completed", "turnCompletedAtMs": 2000}}
        }));
        assert_eq!(side.turns[0]["turnStartedAtMs"], 1000);
        assert_eq!(side.turns[0]["turnCompletedAtMs"], 2000);
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 2050,
            "params": {
                "threadId": "side",
                "turnId": "turn-1",
                "tokenUsage": {
                    "total": {"inputTokens": 1000, "cachedInputTokens": 200, "outputTokens": 100, "totalTokens": 1100},
                    "last": {"inputTokens": 1000, "cachedInputTokens": 200, "outputTokens": 100, "totalTokens": 1100}
                }
            }
        }));
        let m1 = side.metrics.value(&side.turns, None);
        assert_eq!(m1["turnTokens"], 1100);
        assert_eq!(m1["totalTokens"], 1100);

        // 2. 独立 /compact 轮次（不在 side.turns 中）发出 contextCompaction 及 tokenUsage：
        //    必须通过 observe_non_round_usage 推进基线，绝不导致下一轮出现永久 usage gap。
        side.observe(&json!({
            "method": "item/started",
            "params": {"threadId": "side", "turnId": "compact-turn", "item": {"id": "c1", "type": "contextCompaction"}}
        }));
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 3000,
            "params": {
                "threadId": "side",
                "turnId": "compact-turn",
                "tokenUsage": {
                    "total": {"inputTokens": 1300, "cachedInputTokens": 200, "outputTokens": 150, "totalTokens": 1450},
                    "last": {"inputTokens": 300, "cachedInputTokens": 0, "outputTokens": 50, "totalTokens": 350}
                }
            }
        }));

        // 3. 压缩后新轮使用 collabToolCall 触发模型输出并上报 tokenUsage，totalTokens 必须连续完整（1450 + 500 = 1950）。
        side.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "side", "turn": {"id": "turn-2", "status": "inProgress"}}
        }));
        side.observe(&json!({
            "method": "item/completed",
            "params": {"threadId": "side", "turnId": "turn-2", "item": {"id": "co-1", "type": "collabToolCall"}}
        }));
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 4000,
            "params": {
                "threadId": "side",
                "turnId": "turn-2",
                "tokenUsage": {
                    "total": {"inputTokens": 1700, "cachedInputTokens": 300, "outputTokens": 250, "totalTokens": 1950},
                    "last": {"inputTokens": 400, "cachedInputTokens": 100, "outputTokens": 100, "totalTokens": 500}
                }
            }
        }));
        let m2 = side.metrics.value(&side.turns, None);
        assert_eq!(m2["turnTokens"], 500);
        assert_eq!(m2["totalTokens"], 1950);
        assert!(m2["totalIncomplete"].is_null());

        // 4. 新版 Codex 带 turn/started 的纯压缩轮次不得覆写聊天轮 round。
        side.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "side", "turn": {"id": "compact-v2", "status": "inProgress"}}
        }));
        side.observe(&json!({
            "method": "item/started",
            "params": {"threadId": "side", "turnId": "compact-v2", "item": {"id": "c2", "type": "contextCompaction"}}
        }));
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 4500,
            "params": {
                "threadId": "side",
                "turnId": "compact-v2",
                "tokenUsage": {
                    "total": {"inputTokens": 1800, "cachedInputTokens": 300, "outputTokens": 270, "totalTokens": 2070},
                    "last": {"inputTokens": 100, "cachedInputTokens": 0, "outputTokens": 20, "totalTokens": 120}
                }
            }
        }));
        let m_after_cp2 = side.metrics.value(&side.turns, None);
        assert_eq!(
            m_after_cp2["turnId"], "turn-2",
            "纯压缩轮不得覆写聊天轮 round"
        );
        assert_eq!(m_after_cp2["totalTokens"], 2070);

        // 5. turn-2 完成并立即排队切入 turn-3 后，turn-3 尚无 tokenUsage 时 turn-2 的迟到帧应补全 turn-2 明细；
        //    待 turn-3 产出 tokenUsage 切换 round 后，turn-2 再迟到则仅推进基线不覆写 turn-3。
        side.observe(&json!({
            "method": "turn/completed",
            "params": {"threadId": "side", "turn": {"id": "turn-2", "status": "completed"}}
        }));
        side.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "side", "turn": {"id": "turn-3", "status": "inProgress"}}
        }));
        side.observe(&json!({
            "method": "item/completed",
            "params": {"threadId": "side", "turnId": "turn-3", "item": {"id": "m3", "type": "agentMessage"}}
        }));
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 4800,
            "params": {
                "threadId": "side",
                "turnId": "turn-2",
                "tokenUsage": {
                    "total": {"inputTokens": 1900, "cachedInputTokens": 300, "outputTokens": 300, "totalTokens": 2200},
                    "last": {"inputTokens": 100, "cachedInputTokens": 0, "outputTokens": 30, "totalTokens": 130}
                }
            }
        }));
        let m2_before_t3 = side.metrics.value(&side.turns, None);
        assert_eq!(m2_before_t3["turnId"], "turn-2");
        assert_eq!(
            m2_before_t3["turnTokens"], 630,
            "新轮尚无用量时上一轮迟到步须补全本轮明细"
        );
        assert_eq!(m2_before_t3["totalTokens"], 2200);
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 5000,
            "params": {
                "threadId": "side",
                "turnId": "turn-3",
                "tokenUsage": {
                    "total": {"inputTokens": 2200, "cachedInputTokens": 350, "outputTokens": 400, "totalTokens": 2600},
                    "last": {"inputTokens": 300, "cachedInputTokens": 50, "outputTokens": 100, "totalTokens": 400}
                }
            }
        }));
        // turn-3 已建立 round 后，turn-2 若再迟到一帧，仅推进基线不覆写 turn-3。
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 5100,
            "params": {
                "threadId": "side",
                "turnId": "turn-2",
                "tokenUsage": {
                    "total": {"inputTokens": 2250, "cachedInputTokens": 350, "outputTokens": 420, "totalTokens": 2670},
                    "last": {"inputTokens": 50, "cachedInputTokens": 0, "outputTokens": 20, "totalTokens": 70}
                }
            }
        }));
        let m3 = side.metrics.value(&side.turns, None);
        assert_eq!(m3["turnId"], "turn-3");
        assert_eq!(m3["turnTokens"], 400);
        assert_eq!(m3["totalTokens"], 2670);
        assert!(m3["totalIncomplete"].is_null());

        // 6. retry_side 无 userMessage 但触发自动压缩后再产出 agentMessage 时，仍须作为正常聊天轮更新 round。
        side.observe(&json!({
            "method": "turn/started",
            "params": {"threadId": "side", "turn": {"id": "retry-4", "status": "inProgress"}}
        }));
        side.observe(&json!({
            "method": "item/started",
            "params": {"threadId": "side", "turnId": "retry-4", "item": {"id": "c4", "type": "contextCompaction"}}
        }));
        side.observe(&json!({
            "method": "item/completed",
            "params": {"threadId": "side", "turnId": "retry-4", "item": {"id": "m4", "type": "agentMessage"}}
        }));
        side.observe(&json!({
            "method": "thread/tokenUsage/updated",
            "emittedAtMs": 5500,
            "params": {
                "threadId": "side",
                "turnId": "retry-4",
                "tokenUsage": {
                    "total": {"inputTokens": 2450, "cachedInputTokens": 350, "outputTokens": 520, "totalTokens": 2970},
                    "last": {"inputTokens": 200, "cachedInputTokens": 0, "outputTokens": 100, "totalTokens": 300}
                }
            }
        }));
        let m4 = side.metrics.value(&side.turns, None);
        assert_eq!(
            m4["turnId"], "retry-4",
            "无 userMessage 的重试轮含模型输出时不得被误判为纯压缩轮"
        );
        assert_eq!(m4["turnTokens"], 300);
        assert_eq!(m4["totalTokens"], 2970);
    }
}

#[derive(Default)]
pub(super) struct SideState {
    pub threads: HashMap<String, SideThread>,
}

impl SideThread {
    fn accept_naming_input(&mut self, text: &str) {
        if self.naming_prompt.is_some() {
            return;
        }
        let Some(prompt) = crate::conversation_naming::first_user_text(text) else {
            return;
        };
        // 默认名和首次命名必须使用同一份已接受的用户文字；控制输入、附件路径和迟到正文不替换它。
        if self.default_title {
            self.metadata["name"] =
                json!(crate::conversation_naming::side_title_from_message(text));
        }
        self.naming_prompt = Some(prompt);
    }

    fn naming_context(&self, initial: bool) -> anyhow::Result<Value> {
        let first = if initial {
            self.naming_prompt
                .clone()
                .or_else(|| crate::conversation_naming::first_side_user_message(&self.turns))
        } else {
            None
        };
        // 当 initial 且已记录净化后的 self.naming_prompt 时无需再读取原始 turns，保持首次受理输入稳定；
        // 回退读取历史或手动重生成（!initial）时附带未截断首条原文供 workflow 统一经 QuoteStore 净化。
        let first_raw = (!initial || self.naming_prompt.is_none())
            .then(|| crate::conversation_naming::first_user_message(&self.turns, false))
            .flatten();
        let refresh =
            crate::conversation_naming::recent_turns_refresh_context(&self.turns, initial);
        Ok(crate::conversation_naming::build_naming_context_value(
            crate::conversation_naming::NamingContextPayload {
                title: self.view()?["title"].clone(),
                expected_name: self.metadata["name"].clone(),
                eligible: self.default_title,
                title_source: if self.default_title {
                    "default"
                } else {
                    "external"
                },
                side: Some(true),
                first_user_message: first,
                first_user_message_raw: first_raw,
                omit_null_raw: true,
                first_assistant_summary: None,
                refresh,
            },
        ))
    }

    pub fn view(&self) -> anyhow::Result<Value> {
        let mut view = crate::codex_service::normalize_thread_metadata(&self.metadata)?;
        view["viewKind"] = json!("side");
        view["serviceSide"] = json!(true);
        view["serviceTier"] = self.metadata["serviceTier"].clone();
        view["fastMode"] = json!(self.metadata["fastMode"] == true);
        view["permissionMode"] = self.metadata["permissionMode"].clone();
        view["parentThreadId"] = json!(self.parent);
        view["ephemeral"] = json!(true);
        view["sideHistoryVersion"] = json!(1);
        view["inheritedTurnIds"] = json!([]);
        view["sideThreadClosed"] = json!(self.closed);
        view["sideThreadExpired"] = json!(self.expired);
        view["sideIdleReleased"] = json!(self.metadata["sideIdleReleased"] == true);
        view["hasUnreadTurn"] = json!(self.unread);
        view["readOnly"] = json!(self.closed || self.closing || self.expired);
        view["editableMessage"] = Value::Null;
        view["goal"] = Value::Null;
        let queue = self.queue_snapshot();
        for key in [
            "queuedMessages",
            "queuedEdits",
            "queueEpoch",
            "queueRevision",
        ] {
            view[key] = queue[key].clone();
        }
        view["capabilities"]["remoteQueue"] = json!(true);
        view["capabilities"]["sessionPermissions"] = json!(false);
        Ok(view)
    }

    pub fn queue_snapshot(&self) -> Value {
        self.queue.queue(
            self.metadata["id"].as_str().unwrap_or(""),
            &self.generation,
            self.queue_revision,
        )
    }

    pub fn clear_queue(&mut self) {
        self.queue = Data::default();
        self.queue_revision += 1;
    }

    pub fn change_queue(
        &mut self,
        change: impl FnOnce(&mut Data) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        self.change_queue_if_changed(|data| {
            change(data)?;
            Ok(true)
        })
        .map(|_| ())
    }

    pub fn change_queue_if_changed(
        &mut self,
        change: impl FnOnce(&mut Data) -> anyhow::Result<bool>,
    ) -> anyhow::Result<bool> {
        let mut next = self.queue.clone();
        let mutated = change(&mut next)?;
        if !mutated {
            return Ok(false);
        }
        next.prune_stale_queue_gates();
        // 与 Store::commit 同步保留最近 256 份已结束编辑回执并释放原图；编辑中的草稿仍计入 16 MiB 上限。
        crate::queue_edit::compact_edits_map(
            &mut next.edits,
            |edit| edit.state.as_str(),
            |edit| edit.original.payload = json!({"prompt": ""}),
        );
        if serde_json::to_vec(&next)?.len() > MAX_QUEUE_BYTES {
            return Err(error(
                429,
                "侧边会话的待发送内容已达 16 MiB，请先处理现有队列",
            ));
        }
        self.queue = next;
        self.queue_revision += 1;
        Ok(true)
    }

    fn new(
        parent: String,
        generation: String,
        metadata: Value,
        permissions: Value,
        collaboration_mode: Value,
    ) -> Self {
        Self {
            parent,
            generation,
            metadata,
            turns: Vec::new(),
            naming_prompt: None,
            default_title: true,
            metrics: CodexSideMetrics::default(),
            standalone_compaction_turns: VecDeque::new(),
            closed: false,
            expired: false,
            closing: false,
            incomplete: false,
            unread: false,
            sent: HashMap::new(),
            queue: Data::default(),
            queue_revision: 1,
            permissions,
            collaboration_mode,
        }
    }

    #[cfg(test)]
    pub(super) fn for_test_delta(id: &str) -> Self {
        Self::new(
            "main".into(),
            "engine".into(),
            json!({"id":id,"cwd":"test","name":"侧边聊天","ephemeral":true,"status":{"type":"idle"}}),
            json!({"approvalPolicy":"on-request","approvalsReviewer":"user","sandboxPolicy":{"type":"readOnly"}}),
            json!({"mode":"default","settings":{"developer_instructions":null}}),
        )
    }

    pub fn expire(&mut self) {
        if self.closed {
            return;
        }
        // 用户要求过期后可补读最终内容并确认已读；保留有界内存正文，禁止恢复执行或落盘。
        self.expired = true;
        self.closing = false;
        self.sent.clear();
        self.clear_queue();
        self.metadata["status"] = json!({"type":"idle"});
        for turn in &mut self.turns {
            if turn["status"] == "inProgress" {
                turn["status"] = json!("interrupted");
            }
        }
    }

    fn upsert_item(&mut self, turn_id: &str, mut item: Value) {
        if self.incomplete {
            return;
        }
        let Some(turn) = self.turns.iter_mut().find(|turn| turn["id"] == turn_id) else {
            self.incomplete = true;
            return;
        };
        let Some(items) = turn["items"].as_array_mut() else {
            return;
        };
        let index = items
            .iter()
            .position(|previous| previous["id"] == item["id"]);
        match index {
            Some(index) => {
                // 条目终态和轮次摘要可能不重发起止字段；保留同一侧边条目已有的实测依据。
                for key in [
                    "startedAtMs",
                    "completedAtMs",
                    "hoverObservedStartedAtMs",
                    "hoverObservedCompletedAtMs",
                ] {
                    if item[key].is_null() && !items[index][key].is_null() {
                        item[key] = items[index][key].clone();
                    }
                }
                items[index] = item;
            }
            None => items.push(item),
        }
    }

    fn record_compaction_turn(&mut self, id: &str) {
        if id.is_empty()
            || self
                .standalone_compaction_turns
                .iter()
                .any(|seen| seen == id)
        {
            return;
        }
        if self.standalone_compaction_turns.len() >= 128 {
            self.standalone_compaction_turns.pop_front();
        }
        self.standalone_compaction_turns.push_back(id.to_owned());
    }

    fn is_turn_compaction_only(&self, turn: &Value) -> bool {
        let Some(turn_id) = turn["id"].as_str().filter(|id| !id.is_empty()) else {
            return false;
        };
        if !self
            .standalone_compaction_turns
            .iter()
            .any(|seen| seen == turn_id)
        {
            return false;
        }
        // 对齐 side_settings.rs：仅当轮次内不含任何非 contextCompaction 条目时才视作纯压缩轮；
        // retry_side（input: []）等无 userMessage 的聊天轮一旦产出模型输出条目，立即按正常聊天轮记账。
        turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .all(|item| item["type"] == "contextCompaction")
    }

    /// 返回临时侧边的 `(allowed_turns, excluded_turns, excluded_from_avg)`，供多轮平均速度过滤纯压缩轮与失败/中断/取消轮。
    pub(super) fn timing_turn_filters(
        &self,
    ) -> (
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
        std::collections::HashSet<String>,
    ) {
        let mut allowed = std::collections::HashSet::new();
        let mut excluded = std::collections::HashSet::new();
        let mut excluded_from_avg = std::collections::HashSet::new();
        for turn in &self.turns {
            let Some(id) = turn["id"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            if self.is_turn_compaction_only(turn) {
                excluded.insert(id.to_owned());
                continue;
            }
            allowed.insert(id.to_owned());
            if matches!(
                turn["status"].as_str(),
                Some("failed" | "interrupted" | "cancelled")
            ) {
                excluded_from_avg.insert(id.to_owned());
            }
        }
        for id in &self.standalone_compaction_turns {
            if !allowed.contains(id) {
                excluded.insert(id.clone());
            }
        }
        (allowed, excluded, excluded_from_avg)
    }

    fn observe_token_usage(&mut self, frame: &Value, params: &Value) {
        let turn_id = params["turnId"].as_str().unwrap_or("");
        let observed_at = frame["emittedAtMs"].as_u64().unwrap_or_else(now_ms);
        let model = self.metadata["model"].as_str().unwrap_or("");
        let mut usage = params["tokenUsage"].clone();
        if let Some(fields) = usage.as_object_mut() {
            fields.insert("serviceTier".into(), self.metadata["serviceTier"].clone());
        }
        let matched_turn = self
            .turns
            .iter()
            .enumerate()
            .rev()
            .find(|(_, turn)| turn["id"] == params["turnId"]);
        // 独立 /compact（未进 turns）以及新版 Codex 仅含 contextCompaction 的纯压缩轮次
        // 统一路由至 observe_non_round_usage，避免覆写聊天轮 round 或因缺 has_model_output 丢弃。
        // 首次聊天前若尚未建立侧边基线且原生累计大于本次压缩（含父会话历史），保守只定基线并标 total_incomplete。
        let is_compaction_only_turn = !turn_id.is_empty()
            && self
                .standalone_compaction_turns
                .iter()
                .any(|seen| seen == turn_id)
            && matched_turn.is_none_or(|(_, turn)| self.is_turn_compaction_only(turn));
        if is_compaction_only_turn {
            self.metrics
                .observe_non_round_usage(&usage, model, observed_at, |base| {
                    if base > 0 {
                        MissingBaselineDecision::BaselineOnly {
                            mark_incomplete: true,
                        }
                    } else {
                        MissingBaselineDecision::Record
                    }
                });
            return;
        }
        let Some((turn_idx, turn)) = matched_turn.filter(|(_, turn)| {
            matches!(
                turn["status"].as_str(),
                Some("inProgress" | "completed" | "interrupted" | "failed")
            )
        }) else {
            return;
        };
        let Some(id) = turn["id"].as_str() else {
            return;
        };
        // 首次通知可能仅复述 fork 带入的用量。等侧边收到模型条目，不能把刚写入的用户消息当作模型输出。
        let has_model_output = turn["items"].as_array().into_iter().flatten().any(|item| {
            matches!(
                item["type"].as_str(),
                Some(
                    "agentMessage"
                        | "reasoning"
                        | "plan"
                        | "dynamicToolCall"
                        | "mcpToolCall"
                        | "commandExecution"
                        | "webSearch"
                        | "fileChange"
                        | "imageView"
                        | "imageGeneration"
                        | "collabAgentToolCall"
                        | "collabToolCall"
                        | "sleep"
                )
            )
        });
        // 仅当后续存在更新的非纯压缩轮次且当前展示 round 已切换到其他轮次时，
        // 才走 observe_non_round_usage（推进基线且不覆写新轮 round）；
        // 若新轮尚未产生 tokenUsage（round 仍为空或指向本轮）或后面仅跟纯压缩轮，照常走 observe 补全本轮明细。
        let superseded_by_newer_chat_turn = self.turns[turn_idx + 1..]
            .iter()
            .any(|later| !self.is_turn_compaction_only(later))
            && self.metrics.current_round_id().is_some_and(|rid| rid != id);
        if superseded_by_newer_chat_turn {
            self.metrics
                .observe_non_round_usage(&usage, model, observed_at, |_| {
                    if has_model_output {
                        MissingBaselineDecision::Record
                    } else {
                        MissingBaselineDecision::BaselineOnly {
                            mark_incomplete: false,
                        }
                    }
                });
            return;
        }
        self.metrics
            .observe(id, &usage, model, observed_at, has_model_output);
    }

    fn observe(&mut self, frame: &Value) -> Option<usize> {
        let params = &frame["params"];
        if frame["method"] == "thread/tokenUsage/updated" {
            self.observe_token_usage(frame, params);
            return None;
        }
        match frame["method"].as_str().unwrap_or("") {
            "thread/closed" | "thread/unloaded" => {
                if self.closing {
                    self.closed = true;
                    self.closing = false;
                    self.turns.clear();
                    self.metrics = CodexSideMetrics::default();
                    self.standalone_compaction_turns.clear();
                    self.sent.clear();
                    self.clear_queue();
                } else {
                    self.expire();
                }
            }
            "thread/status/changed" => self.metadata["status"] = params["status"].clone(),
            "turn/plan/updated" => {
                if let Some(turn) = self
                    .turns
                    .iter_mut()
                    .find(|turn| turn["id"] == params["turnId"])
                {
                    // 侧边只保留自身收到的计划；过期后随只读正文保留，主动关闭时一起释放。
                    for field in ["plan", "remotePlanEpoch", "remotePlanRevision"] {
                        if let Some(value) = params.get(field) {
                            turn[field] = value.clone();
                        }
                    }
                }
            }
            "error" => {
                let error_payload = if params["error"].is_object() {
                    &params["error"]
                } else {
                    params
                };
                let will_retry = params["willRetry"] == true
                    || params["will_retry"] == true
                    || error_payload["willRetry"] == true
                    || error_payload["will_retry"] == true;
                if !will_retry && super::queue_gate::native_terminal_error(error_payload) {
                    let turn_id = params["turnId"]
                        .as_str()
                        .or_else(|| params["turn"]["id"].as_str())
                        .or_else(|| error_payload["turnId"].as_str())
                        .unwrap_or("");
                    let mut matched_latest = turn_id.is_empty();
                    if !turn_id.is_empty()
                        && let Some((idx, turn)) = self
                            .turns
                            .iter_mut()
                            .enumerate()
                            .find(|(_, turn)| turn["id"] == turn_id)
                    {
                        turn["status"] = json!("failed");
                        turn["error"] = error_payload.clone();
                        matched_latest = idx + 1 == self.turns.len();
                    }
                    let thread_id = self.metadata["id"].as_str().unwrap_or("").to_owned();
                    let paused = self
                        .queue
                        .pause_queue_on_terminal_error(&thread_id, turn_id);
                    if paused {
                        self.queue_revision += 1;
                    }
                    if matched_latest {
                        self.metadata["status"] = json!({"type":"idle"});
                        self.unread = true;
                    }
                }
            }
            "turn/started" | "turn/completed" => {
                let raw = &params["turn"];
                let Some(id) = raw["id"].as_str() else {
                    return None;
                };
                if !self.turns.iter().any(|turn| turn["id"] == id) {
                    self.turns.push(json!({"id":id,"items":[]}));
                }
                let turn = self.turns.iter_mut().find(|turn| turn["id"] == id).unwrap();
                let preserved_error = (!turn["error"].is_null() && raw["error"].is_null())
                    .then(|| turn["error"].clone());
                // turn/completed 在当前协议只带摘要 items，不能覆盖已接收的首条输入和工具记录；
                // 若先前已由终态 error 帧记下错误，缺失 error 的 turn/completed 也不得擦除失败状态。
                for key in [
                    "status",
                    "error",
                    "startedAt",
                    "completedAt",
                    "turnStartedAtMs",
                    "turnCompletedAtMs",
                    "durationMs",
                ] {
                    if let Some(value) = raw.get(key) {
                        turn[key] = value.clone();
                    }
                }
                if let Some(err) = preserved_error {
                    turn["error"] = err;
                    turn["status"] = json!("failed");
                }
                let final_failed = !turn["error"].is_null() || turn["status"] == "failed";
                for item in raw["items"].as_array().into_iter().flatten() {
                    self.upsert_item(id, item.clone());
                }
                let completed = frame["method"] == "turn/completed";
                if completed {
                    self.queue.finish_queue(
                        self.metadata["id"].as_str().unwrap_or(""),
                        id,
                        if final_failed {
                            "failed"
                        } else {
                            raw["status"].as_str().unwrap_or("unknown")
                        },
                    );
                } else {
                    self.queue.wait_queue(
                        self.metadata["id"].as_str().unwrap_or(""),
                        Some(id.to_owned()),
                        false,
                    );
                }
                self.queue_revision += 1;
                self.metadata["status"] = json!({"type":if completed {"idle"} else {"active"}});
                self.unread = completed;
            }
            "item/started" | "item/completed" => {
                if let Some(id) = params["turnId"].as_str() {
                    // 手动压缩可能只有独立原生轮次 ID，也可能由新版 Codex 先发 turn/started 再发 contextCompaction；
                    // 均登记至有界压缩轮次表，且不在 turns 中的独立压缩不向 turns 插入伪轮次。
                    if params["item"]["type"] == "contextCompaction" {
                        self.record_compaction_turn(id);
                    }
                    if params["item"]["type"] != "contextCompaction"
                        || self.turns.iter().any(|turn| turn["id"] == id)
                    {
                        self.upsert_item(id, params["item"].clone());
                    }
                    if params["item"]["type"] == "contextCompaction" {
                        let thread = self.metadata["id"].as_str().unwrap_or("");
                        // 用户要求压缩期间可维护侧边队列；只在原生确认正常完成后放行，失败仍暂停待发消息。
                        if frame["method"] == "item/started" {
                            self.queue.wait_queue(thread, Some(id.to_owned()), true);
                        } else {
                            self.queue.finish_queue(
                                thread,
                                id,
                                if matches!(
                                    params["item"]["status"].as_str(),
                                    Some("failed" | "interrupted")
                                ) {
                                    "failed"
                                } else {
                                    "completed"
                                },
                            );
                        }
                        self.queue_revision += 1;
                    }
                }
            }
            method if method.ends_with("/delta") || method.ends_with("Delta") => {
                let Some(turn) = self
                    .turns
                    .iter()
                    .find(|turn| turn["id"] == params["turnId"])
                else {
                    return None;
                };
                let Some(mut item) = turn["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|item| item["id"] == params["itemId"])
                    .cloned()
                else {
                    return None;
                };
                // 阶段 0.6 返工 T16：与主会话共用增量累加函数，返回追加前 UTF-16 偏移。
                let text_offset = super::projection::apply_item_delta(&mut item, method, params);
                if let Some(id) = params["turnId"].as_str() {
                    self.upsert_item(id, item);
                }
                return text_offset;
            }
            _ => {}
        }
        None
    }

    pub fn history(&self, payload: &Value) -> anyhow::Result<Value> {
        if self.incomplete {
            return Err(error(
                503,
                "临时侧边会话的完整记录不可用，请保留当前消息并关闭此侧边会话",
            ));
        }
        let mut turns: Vec<_> = self.turns.iter().rev().cloned().collect();
        // 侧边用量独立存放，历史接口只返回正文。
        // 只展示创建之后的侧边输入；模型继承的主会话上下文不混入侧边聊天区。
        if let Some(id) = payload["turnId"].as_str() {
            let turn = turns
                .iter()
                .find(|turn| turn["id"] == id)
                .ok_or_else(|| error(404, "侧边会话轮次不存在"))?;
            let (items, next) = item_page(turn, &payload["itemCursor"])?;
            return Ok(
                json!({"ok":true,"scope":"items","threadId":payload["threadId"],"turnId":id,
                "data":items,"itemsComplete":next.is_none(),"itemsPageComplete":true,
                "itemsNextCursor":next,"itemOrder":"asc","itemDirection":"older","ephemeral":true,"transcriptEvents":[]}),
            );
        }
        let start = cursor_index(&turns, &payload["cursor"], "side-turn:")?;
        let has_more = start + 3 < turns.len();
        turns = turns.into_iter().skip(start).take(3).collect();
        let next = if has_more {
            turns
                .last()
                .and_then(|turn| turn["id"].as_str())
                .map(|id| format!("side-turn:{id}"))
        } else {
            None
        };
        let mut pagination = serde_json::Map::new();
        for turn in &mut turns {
            let (items, cursor) = item_page(turn, &Value::Null)?;
            turn["items"] = json!(items);
            turn["itemsComplete"] = json!(cursor.is_none());
            turn["itemsPageComplete"] = json!(true);
            turn["itemsView"] = json!(if cursor.is_none() { "full" } else { "summary" });
            turn["itemsNextCursor"] = json!(cursor);
            pagination.insert(turn["id"].as_str().unwrap().to_owned(),
                json!({"complete":cursor.is_none(),"pageComplete":true,"nextCursor":cursor,"hasMore":cursor.is_some()}));
        }
        Ok(
            json!({"ok":true,"scope":"turns","threadId":payload["threadId"],"data":turns,"nextCursor":next,
            "turnOrder":"desc","itemOrder":"asc","turnsPageComplete":true,"turnsComplete":next.is_none(),
            "ephemeral":true,"sideHistoryVersion":1,"inheritedTurnIds":[],"itemsPaginationByTurnId":pagination,
            "transcriptEvents":[],"nativeBridge":"harness"}),
        )
    }
}

fn cursor_index(items: &[Value], cursor: &Value, prefix: &str) -> anyhow::Result<usize> {
    if cursor.is_null() {
        return Ok(0);
    }
    let id = cursor
        .as_str()
        .and_then(|value| value.strip_prefix(prefix))
        .ok_or_else(|| error(400, "侧边会话分页游标无效"))?;
    items
        .iter()
        .position(|item| item["id"] == id)
        .map(|index| index + 1)
        .ok_or_else(|| error(409, "侧边会话记录已变化，请重新读取"))
}

fn item_page(turn: &Value, cursor: &Value) -> anyhow::Result<(Vec<Value>, Option<String>)> {
    let reversed: Vec<_> = turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .cloned()
        .collect();
    let start = cursor_index(&reversed, cursor, "side-item:")?;
    // 执行中的一轮保留全部输入和工具；完成后按 40 条向前翻页，与主会话页面的分页方向一致。
    let limit = if turn["status"] == "inProgress" {
        reversed.len()
    } else {
        40
    };
    let data: Vec<_> = reversed.iter().skip(start).take(limit).cloned().collect();
    let next = if start + data.len() < reversed.len() {
        data.last()
            .and_then(|item| item["id"].as_str())
            .map(|id| format!("side-item:{id}"))
    } else {
        None
    };
    let (mut items, _) = crate::codex_service::normalize_history_items_page(
        &json!({"data":data,"nextCursor":null}),
        None,
    )?;
    if cursor.is_null() && next.is_some() {
        if let Some(first) = turn["items"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| item["type"] == "userMessage")
        {
            if !items.iter().any(|item| item["id"] == first["id"]) {
                let mut first = first.clone();
                first["remoteHistoryContext"] = json!(true);
                items.insert(0, first);
            }
        }
    }
    Ok((items, next))
}

impl SideState {
    pub fn expire(&mut self) {
        for side in self.threads.values_mut() {
            side.expire();
        }
    }

    pub(super) fn observe_frame(
        &mut self,
        frame: &Value,
    ) -> (Option<(String, bool)>, Option<usize>) {
        let Some(id) = frame["params"]["threadId"]
            .as_str()
            .or_else(|| frame["params"]["thread"]["id"].as_str())
        else {
            return (None, None);
        };
        let Some(side) = self.threads.get_mut(id) else {
            return (None, None);
        };
        if side.closed || side.expired {
            return (None, None);
        }
        let text_offset = side.observe(frame);
        let terminal_error = super::steering::is_terminal_error_frame(frame);
        let changed = (terminal_error
            || matches!(
                frame["method"].as_str(),
                Some(
                    "turn/started"
                        | "turn/completed"
                        | "thread/status/changed"
                        | "thread/closed"
                        | "thread/unloaded"
                )
            ))
        .then(|| (side.parent.clone(), side.closed));
        (changed, text_offset)
    }
}

impl CodexHarness {
    pub async fn known_side(&self, id: &str) -> bool {
        self.projection.read().await.sides.threads.contains_key(id)
    }

    pub(super) async fn side_generation(&self, id: &str) -> anyhow::Result<String> {
        let connection = self.runtime.connection().await?;
        let projection = self.projection.read().await;
        let side = projection
            .sides
            .threads
            .get(id)
            .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
        if side.closed || side.expired || side.generation != connection.generation {
            return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
        }
        Ok(side.generation.clone())
    }

    pub(super) async fn side_detail(&self, id: &str) -> anyhow::Result<Value> {
        let projection = self.projection.read().await;
        let side = &projection.sides.threads[id];
        if side.closed {
            return Err(error(410, "侧边会话已关闭，内容已释放"));
        }
        let mut thread = projection.thread(id, side.view()?);
        drop(projection);
        self.decorate_idle_release(id, &mut thread).await;
        Ok(json!({"ok":true,"thread":thread,"nativeBridge":"harness"}))
    }

    pub(super) async fn side_naming_context(
        &self,
        id: &str,
        initial: bool,
    ) -> anyhow::Result<Value> {
        let projection = self.projection.read().await;
        let side = projection
            .sides
            .threads
            .get(id)
            .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
        // 临时侧边不支持原生历史查询；同一快照只读自身默认名来源和已接受输入，
        // 不用父会话历史或内部边界，不把命名输入合成会话正文。
        side.naming_context(initial)
    }

    pub(super) async fn side_history(&self, payload: &Value) -> anyhow::Result<Value> {
        let id = required(payload, "threadId")?;
        let projection = self.projection.read().await;
        let side = &projection.sides.threads[id];
        if side.closed {
            return Err(error(410, "侧边会话已关闭，内容已释放"));
        }
        let mut history = side.history(payload)?;
        attach_side_sent_at_ms(side, &mut history);
        let latest = payload["cursor"].is_null() && payload["itemCursor"].is_null();
        Ok(projection.history(id, history, latest))
    }

    async fn can_short_circuit_unmaterialized_related_sides(&self, parent: &str) -> bool {
        let Some(generation) = self.runtime.newly_started_thread_generation(parent).await else {
            return false;
        };
        let loaded_in_generation = self
            .loaded
            .lock()
            .await
            .get(parent)
            .is_some_and(|loaded_gen| loaded_gen == &generation);
        if !loaded_in_generation {
            return false;
        }
        if self
            .store_read()
            .0
            .persistent_sides
            .values()
            .any(|side| side.parent == parent)
        {
            return false;
        }
        let projection = self.projection.read().await;
        projection.generation == generation
            && !projection.is_deleted(parent)
            && projection.related_version(parent) == 0
            && !projection
                .subagents
                .candidates
                .get(parent)
                .is_some_and(|set| !set.is_empty())
            && !projection
                .persistent_sides
                .values()
                .any(|source| source == parent)
            && !projection
                .sides
                .threads
                .values()
                .any(|side| side.parent == parent && !side.closed)
    }

    pub(super) async fn related_sides(&self, payload: &Value) -> anyhow::Result<Value> {
        let parent = required(payload, "threadId")?;
        if self
            .can_short_circuit_unmaterialized_related_sides(parent)
            .await
        {
            return Ok(json!({
                "ok": true,
                "threadId": parent,
                "subagents": [],
                "completedSubagents": [],
                "completedSubagentCount": 0,
                "subagentsComplete": true,
                "subagentsLoading": false,
                "sideThreadsComplete": true,
                "sideThreadsError": Value::Null,
                "sideThreads": [],
                "canCreateSideThread": true
            }));
        }
        let identity = self
            .runtime
            .read(
                "thread/read",
                json!({"threadId":parent,"includeTurns":false}),
            )
            .await?;
        crate::codex_service::normalize_thread_response(&identity)?;
        // 子智能体发现失败不阻断服务侧边会话创建和查看，也不伪装成完整空列表。
        let mut related = match self.related_subagents(payload).await {
            Ok(value) => value,
            Err(failure) => {
                json!({"ok":true,"threadId":parent,"subagents":[],"completedSubagents":[],
                "completedSubagentCount":0,"subagentsComplete":false,"subagentsLoading":false,
                "subagentsError":failure.to_string()})
            }
        };
        let (persistent_views, persistent_errors) = self.persistent_views(parent).await;
        let owned = self.loaded.lock().await.clone();
        let persistent_ids: Vec<String> = persistent_views
            .iter()
            .filter_map(|row| row["id"].as_str().map(str::to_owned))
            .collect();
        let ownership = self
            .runtime
            .external_thread_writers(persistent_ids.clone(), &owned)
            .await
            .unwrap_or_default();
        let background_tasks = self.sidebar_background_tasks(&persistent_ids, &owned).await;
        related["sideThreadsComplete"] = json!(persistent_errors.is_empty());
        related["sideThreadsError"] = if persistent_errors.is_empty() {
            Value::Null
        } else {
            json!(persistent_errors.join("；"))
        };
        let projection = self.projection.read().await;
        let mut rows = Vec::new();
        for detail in &persistent_views {
            rows.push(json!({"id":detail["id"],"title":detail["title"],"createdAtMs":detail["createdAt"],
                "ephemeral":false,"parentThreadId":parent,
                "running":detail["priority"]["active"] == true && detail["priority"]["attentionState"] != "waiting",
                "hasUnreadTurn":detail["hasUnreadTurn"]}));
            // 侧边列表保留正文真实未读与完整状态，不能把审批合并为蓝点，也不能在执行时丢掉未读记录。
            let row = rows.last_mut().unwrap();
            let detail_id = detail["id"].as_str().unwrap_or("");
            row["externalWriter"] = json!(ownership.get(detail_id));
            if let Some(items) = background_tasks.get(detail_id) {
                row["backgroundTaskItems"] = json!(items);
            }
            for key in ["status", "priority", "lastTurnOutcome"] {
                row[key] = detail[key].clone();
            }
            row["requests"] = json!(
                detail["requests"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|request| json!({"method":request["method"]}))
                    .collect::<Vec<_>>()
            );
        }
        for (id, side) in &projection.sides.threads {
            if side.parent != parent || side.closed {
                continue;
            }
            let detail = projection.thread(id, side.view()?);
            rows.push(json!({"id":id,"title":detail["title"],"createdAtMs":side.metadata["createdAt"],
                "ephemeral":true,"running":detail["priority"]["active"] == true && detail["priority"]["attentionState"] != "waiting",
                "hasUnreadTurn":side.unread}));
            let row = rows.last_mut().unwrap();
            // 临时侧边只存在于当前 Harness 内存，不会被其他客户端持有原生持久写入锁。
            row["externalWriter"] = json!(false);
            row["parentThreadId"] = json!(parent);
            for key in ["status", "priority", "lastTurnOutcome"] {
                row[key] = detail[key].clone();
            }
            row["requests"] = json!(
                detail["requests"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|request| json!({"method":request["method"]}))
                    .collect::<Vec<_>>()
            );
        }
        rows.sort_by_key(|row| row["createdAtMs"].as_u64().unwrap_or(0));
        related["sideThreads"] = json!(rows);
        related["canCreateSideThread"] = json!(true);
        Ok(related)
    }

    pub(super) async fn create_side(
        &self,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let parent = required(payload, "threadId")?;
        let gate = crate::keyed_locks::keyed_lock(&self.locks, "$service-side-create").await;
        let _serial = gate.lock().await;
        let connection = self.runtime.connection().await?;
        let identity = self
            .runtime
            .request(
                "thread/read",
                json!({"threadId":parent,"includeTurns":false}),
                None,
            )
            .await?;
        let main = crate::codex_service::normalize_thread_response(&identity)?;
        let persistent = self.persistent_sides_enabled().await?;
        if persistent {
            self.require_persistent_sides().await?;
            if identity["thread"].get("attachedToThreadId").is_none() {
                return Err(error(
                    409,
                    "当前原生引擎未返回侧边关联字段，持久侧边未创建；请升级独立 Codex CLI",
                ));
            }
        }
        let collaboration_mode = self
            .side_collaboration_mode(parent, &identity["thread"], &connection.generation)
            .await?;
        // 与 App 一样把侧边规则追加到当前项目的开发者指令，不能覆盖用户已有的配置要求。
        let config = self
            .runtime
            .read(
                "config/read",
                json!({"cwd":main["cwd"],"includeLayers":true}),
            )
            .await?;
        if !config["config"].is_object() {
            return Err(error(503, "无法确认侧边会话的开发者指令配置"));
        }
        let configured_instructions = match &config["config"]["developer_instructions"] {
            Value::Null => "",
            Value::String(instructions) => instructions.trim(),
            _ => return Err(error(503, "侧边会话的开发者指令配置格式无效")),
        };
        let instructions = if configured_instructions.is_empty() {
            SIDE_CONVERSATION_INSTRUCTIONS.to_owned()
        } else {
            format!("{configured_instructions}\n\n{SIDE_CONVERSATION_INSTRUCTIONS}")
        };
        let saved = self
            .store
            .lock()
            .await
            .data
            .settings
            .get(parent)
            .cloned()
            .unwrap_or(Value::Null);
        // 用户要求临时侧边不向模型提供目标工具；仅覆盖本次 fork，不修改主会话或实例的 goals 配置。
        let mut params = json!({"threadId":parent,"ephemeral":true,"excludeTurns":true,"threadSource":"user",
            "developerInstructions":instructions,"config":{"thread_unload_delay_secs":0,"features.goals":false}});
        if persistent {
            // 用户要求开启后创建原生持久侧边；保留原生 goals 配置，不继承临时分支的目标工具禁用覆盖。
            params["ephemeral"] = json!(false);
            params["attachToSource"] = json!(true);
            params["config"] = json!({});
        }
        super::super::instance_settings::apply_codex_compaction_default(&config, &mut params);
        // 用户要求继承点击创建时的主会话选择，包括尚未发送的模型/深度；旧客户端再读原生及已保存设置。
        let model = payload["model"]
            .as_str()
            .filter(|model| !model.is_empty())
            .or_else(|| saved["model"].as_str().filter(|model| !model.is_empty()))
            .or_else(|| main["model"].as_str().filter(|model| !model.is_empty()));
        if let Some(model) = model {
            params["model"] = json!(model);
        }
        self.apply_auto_compact(&config, model, &mut params).await;
        let effort = payload.get("reasoningEffort").or_else(|| {
            saved
                .get("reasoningEffort")
                .or_else(|| main.get("reasoningEffort"))
        });
        if let Some(effort) = effort
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
        {
            params["config"]["model_reasoning_effort"] = json!(effort);
        }
        // 主会话在网页保存的后续权限优先；无覆盖时只由独立引擎的原生 fork 继承。
        let permissions = match payload["permissionMode"].as_str() {
            Some("configured") => {
                if let Some(profile) = config["config"]["default_permissions"].as_str() {
                    params["permissions"] = json!(profile);
                    None
                } else {
                    Some(super::super::permissions::codex_config_preset(&config)?)
                }
            }
            Some(mode) => Some(super::super::permissions::codex_preset(
                mode,
                main["cwd"].as_str().unwrap_or(""),
            )?),
            None => None,
        };
        if let Some(permissions) = permissions {
            apply_side_fork_permissions(&mut params, &permissions)?;
        }
        let fork = self
            .runtime
            .request_in_generation(&connection.generation, "thread/fork", params, authorization)
            .await?;
        let raw = &fork["thread"];
        let valid = raw["ephemeral"] == !persistent
            && if persistent {
                raw["path"].is_string() && raw["attachedToThreadId"] == parent
            } else {
                raw["path"].is_null() && raw["attachedToThreadId"].is_null()
            }
            && raw["forkedFromId"] == parent
            && raw["cwd"] == main["cwd"]
            && raw["id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && id != parent)
            && crate::codex_service::subagent_parent_id(raw).is_none();
        if !valid {
            return Err(ApiError::new(
                503,
                "侧边会话已创建，但身份尚未确认；请查询原回执，不要重复创建",
            )
            .with_outcome_unknown(true)
            .into());
        }
        let id = raw["id"].as_str().unwrap().to_owned();
        if persistent {
            return self.finish_persistent_side(parent, &fork, collaboration_mode,
                payload["permissionMode"].clone(), &connection.generation, authorization).await
                .map_err(|failure| ApiError::new(
                    503,
                    format!("持久侧边已创建，但初始化尚未全部确认；请查询原回执，不要重复创建：{failure}"),
                ).with_outcome_unknown(true).into());
        }
        // 必须先确认边界已写入模型上下文，再登记可发送的侧边会话；失败不允许降级为普通 fork。
        let initialized = async {
            let permissions = side_permissions(&fork)?;
            self.runtime
                .request_in_generation(
                    &connection.generation,
                    "thread/inject_items",
                    json!({"threadId":id,"items":side_boundary_items(parent)}),
                    authorization,
                )
                .await?;
            Ok::<_, anyhow::Error>(permissions)
        }
        .await;
        let permissions = match initialized {
            Ok(permissions) => permissions,
            Err(failure) => {
                // 仅释放已验证身份的本次临时分支，不重试结果未知的注入，也不触碰父会话。
                let released = self
                    .runtime
                    .request_in_generation(
                        &connection.generation,
                        "thread/unsubscribe",
                        json!({"threadId":id}),
                        authorization,
                    )
                    .await
                    .is_ok_and(|response| {
                        matches!(
                            response["status"].as_str(),
                            Some("unsubscribed" | "notLoaded" | "notSubscribed")
                        )
                    });
                return Err(ApiError::new(
                    503,
                    if released {
                        format!("侧边会话初始化失败，临时分支已关闭：{failure}")
                    } else {
                        format!("侧边会话初始化失败，关闭结果待核对；请查询原回执，不要重复创建：{failure}")
                    },
                )
                .with_outcome_unknown(!released)
                .into());
            }
        };
        let mut metadata = raw.clone();
        metadata["name"] = json!("侧边聊天");
        metadata["createdAt"] = json!(now_ms());
        for key in ["model", "reasoningEffort", "serviceTier"] {
            metadata[key] = fork[key].clone();
        }
        if let Some(mode) = payload["permissionMode"].as_str() {
            metadata["permissionMode"] = json!(mode);
        }
        let side = SideThread::new(
            parent.to_owned(),
            connection.generation.clone(),
            metadata,
            permissions,
            collaboration_mode,
        );
        let mut projection = self.projection.write().await;
        if projection.generation != connection.generation {
            return Err(
                ApiError::new(503, "创建侧边会话期间服务连接已变化，请查询原回执")
                    .with_outcome_unknown(true)
                    .into(),
            );
        }
        // 只清理已关闭的旧身份记录；过期侧边保留已取得的正文，用户明确关闭时才释放。
        if projection.sides.threads.len() >= 512 {
            if let Some(old) = projection
                .sides
                .threads
                .iter()
                .find(|(_, side)| side.closed)
                .map(|(id, _)| id.clone())
            {
                projection.sides.threads.remove(&old);
            }
        }
        let view = side.view()?;
        projection.register_side(id.clone(), side, view.clone());
        drop(projection);
        self.loaded
            .lock()
            .await
            .insert(id.clone(), connection.generation.clone());
        self.side_idle
            .lock()
            .await
            .loaded(&id, &connection.generation, true);
        Ok(json!({"ok":true,"threadId":id,"parentThreadId":parent,"thread":view}))
    }

    pub(super) async fn side_command(
        &self,
        action: elves_protocol_types::action::CommandAction,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use elves_protocol_types::action::CommandAction;

        let id = required(payload, "threadId")?;
        // 用户要求（OPT-017）：临时侧边恒不支持手动标未读，在连接 runtime / 查 generation 前直接返回 409。
        if action == CommandAction::MarkUnread {
            return Err(error(409, "侧边会话不支持标记为未读"));
        }
        if action == CommandAction::PersistSideThread {
            return Err(error(409, "Codex 原生临时侧边会话不支持转为持久侧边"));
        }
        if matches!(
            action,
            CommandAction::MarkRead | CommandAction::CloseSideThread
        ) {
            let permit = authorization.prepare_dispatch().await?;
            let mut projection = self.projection.write().await;
            let side = projection
                .sides
                .threads
                .get(id)
                .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
            if action == CommandAction::MarkRead {
                if side.closed {
                    return Err(error(410, "侧边会话已关闭，内容已释放"));
                }
                let parent = side.parent.clone();
                // 已读只修改当前保留正文的标记，不依赖已过期的引擎连接，也不恢复临时会话。
                return permit.commit(|| {
                    if let Some(side) = projection.sides.threads.get_mut(id)
                        && side.unread
                    {
                        side.unread = false;
                        projection.side_changed(id);
                        projection.priority_runtime_changed();
                        // 与主会话 markRead 一样通知父会话刷新未读聚合，避免只在下一次菜单操作时清除。
                        projection.push(json!({"method":"remote/sidebarChanged",
                            "params":{"threadId":parent,"reason":"sideRead"}}));
                    }
                    Ok(json!({"ok":true,"threadId":id}))
                });
            }
            let parent = required(payload, "parentThreadId")?;
            if side.parent != parent || parent == id {
                return Err(error(409, "侧边会话父子关系不匹配"));
            }
            if side.closed {
                return Ok(json!({"ok":true,"threadId":id,"parentThreadId":parent,"closed":true}));
            }
            if side.expired {
                drop(projection);
                let (_, side_candidates) = self.collect_side_staged_candidates(id).await;
                let mut projection = self.projection.write().await;
                let committed = permit.commit(|| {
                    projection.close_side(id);
                    Ok(json!({"ok":true,"threadId":id,"parentThreadId":parent,"closed":true}))
                })?;
                drop(projection);
                self.finalize_closed_side_staged_purge(id, parent, &side_candidates)
                    .await;
                return Ok(committed);
            }
        }
        let generation = self.side_generation(id).await?;
        // 穷尽匹配全部 CommandAction（禁止 `_ =>` 通配臂），新增写动作时强制显式决定临时侧边是否支持。
        match action {
            CommandAction::Send => self.send_side(id, payload, authorization).await,
            CommandAction::RetryTurn => self.retry_side(id, payload, authorization).await,
            CommandAction::Rename => self.rename_side(id, payload, authorization).await,
            CommandAction::Queue(queue_action) => {
                if self
                    .projection
                    .read()
                    .await
                    .sides
                    .threads
                    .get(id)
                    .is_some_and(|side| side.closing)
                {
                    return Err(error(409, "此侧边会话正在关闭，不能修改队列"));
                }
                self.edit_queue(id, queue_action.as_str(), payload, authorization)
                    .await
            }
            CommandAction::SteerQueued => {
                let message_id = required(payload, "messageId")?;
                let message = self
                    .projection
                    .read()
                    .await
                    .sides
                    .threads
                    .get(id)
                    .and_then(|side| side.queue.queues.get(id))
                    .and_then(|queue| queue.iter().find(|message| message.id == message_id))
                    .cloned()
                    .ok_or_else(|| error(409, "队列消息已变化"))?;
                // 侧边引导与主会话、AGY 一致，只观察所选原消息的字数和附件数量。
                if let Some(timing) = crate::send_timing::current() {
                    timing.set_input(&message.payload, &message.id);
                }
                self.dispatch_side_queued(id, &message, authorization, true)
                    .await?;
                let mut response = self.queue(id).await;
                if let Some((_, receipt)) = self
                    .projection
                    .read()
                    .await
                    .sides
                    .threads
                    .get(id)
                    .and_then(|side| {
                        side.sent.get(
                            message.payload["clientUserMessageId"]
                                .as_str()
                                .unwrap_or(""),
                        )
                    })
                {
                    for key in [
                        "turnId",
                        "nativeBridge",
                        "executionTransport",
                        "steered",
                        "pendingSteering",
                        "sentAtMs",
                        "clientId",
                    ] {
                        if let Some(value) = receipt.get(key) {
                            response[key] = value.clone();
                        }
                    }
                }
                response["confirmed"] = json!(true);
                response["deliveryState"] = json!("accepted");
                response["messageId"] = json!(message_id);
                response["clientUserMessageId"] = message.payload["clientUserMessageId"].clone();
                Ok(response)
            }
            CommandAction::Stop | CommandAction::CloseSideThread => {
                // OPT-058 MUST-2：必须在设 `side.closing = true` 与发起 `thread/unsubscribe` 之前采集侧边暂存候选，
                // 防止后台事件循环收到 `thread/closed`/`thread/unloaded` 抢先清空 `side.turns`/`queue`/`pending_steerings` 导致漏采。
                let pre_close_staged = if action == CommandAction::CloseSideThread {
                    Some(self.collect_side_staged_candidates(id).await)
                } else {
                    None
                };
                // 用户主动停止只结束当前任务；尚未派发的侧边消息保持暂停，不能被迟到完成事件自动续发。
                let permit = authorization.prepare_dispatch().await?;
                let mut projection = self.projection.write().await;
                let (active, has_pending_steerings) = permit.commit(|| {
                    let (active, has_pending) = projection.mark_stop_requested_for_thread(id);
                    let side = projection
                        .sides
                        .threads
                        .get_mut(id)
                        .ok_or_else(|| error(410, "侧边会话已过期，不能恢复或重新执行"))?;
                    side.queue.pause_queue(id, "消息已暂停");
                    side.queue_revision += 1;
                    projection.side_changed(id);
                    Ok((active, has_pending))
                })?;
                drop(projection);
                if action == CommandAction::CloseSideThread
                    && let Some(side) = self.projection.write().await.sides.threads.get_mut(id)
                {
                    side.closing = true;
                }
                if let Some(turn) = active {
                    self.runtime
                        .request_in_generation(
                            &generation,
                            "turn/interrupt",
                            json!({"threadId":id,"turnId":turn}),
                            authorization,
                        )
                        .await?;
                }
                if action == CommandAction::Stop
                    && has_pending_steerings
                    && !self.projection.read().await.active.contains_key(id)
                {
                    authorization
                        .controller
                        .engines
                        .codex()
                        .schedule_steering_reconcile(
                            id,
                            super::steering::ReconcileTrigger::TurnStoppedOrFailed,
                        )
                        .await;
                }
                if action == CommandAction::CloseSideThread {
                    let (pre_parent, mut side_candidates) = pre_close_staged.unwrap_or_default();
                    let response_res = self
                        .runtime
                        .request_in_generation(
                            &generation,
                            "thread/unsubscribe",
                            json!({"threadId":id}),
                            authorization,
                        )
                        .await;
                    let unsubscribed_ok = matches!(
                        response_res
                            .as_ref()
                            .ok()
                            .and_then(|r| r["status"].as_str()),
                        Some("unsubscribed" | "notLoaded" | "notSubscribed")
                    );
                    if !unsubscribed_ok {
                        // 若 `thread/closed` 通知已先到并关闭了侧边，即便 RPC 回执异常也必须立即完成暂存擦除或写入父侧表兜底。
                        if self
                            .projection
                            .read()
                            .await
                            .sides
                            .threads
                            .get(id)
                            .is_some_and(|s| s.closed)
                        {
                            let parent_id = pre_parent.unwrap_or_else(|| {
                                payload["parentThreadId"].as_str().unwrap_or("").to_owned()
                            });
                            self.finalize_closed_side_staged_purge(
                                id,
                                &parent_id,
                                &side_candidates,
                            )
                            .await;
                        }
                        let _response = response_res?;
                        return Err(ApiError::new(503, "侧边会话关闭结果未确认，请查询原回执")
                            .with_outcome_unknown(true)
                            .into());
                    }
                    // 关闭前再补采一次并入候选集，覆盖 `pre_close_staged` 到 `close_side` 窗口内残余状态。
                    let (post_parent, post_candidates) =
                        self.collect_side_staged_candidates(id).await;
                    side_candidates.extend(post_candidates);
                    self.projection.write().await.close_side(id);
                    self.loaded.lock().await.remove(id);
                    let parent_id = pre_parent.or(post_parent).unwrap_or_else(|| {
                        payload["parentThreadId"].as_str().unwrap_or("").to_owned()
                    });
                    self.finalize_closed_side_staged_purge(id, &parent_id, &side_candidates)
                        .await;
                    return Ok(
                        json!({"ok":true,"threadId":id,"parentThreadId":payload["parentThreadId"],"closed":true}),
                    );
                }
                Ok(json!({"ok":true,"threadId":id}))
            }
            CommandAction::Approve | CommandAction::Answer => {
                if payload["method"] == "remote/requestUserInputAsync" {
                    return self.answer_side_async(id, payload, authorization).await;
                }
                self.respond(id, action.as_str(), payload, authorization)
                    .await
            }
            CommandAction::Compact => self.compact(id, authorization).await,
            CommandAction::WarmSession => {
                self.warm_session_connection(payload, authorization).await
            }
            CommandAction::EditMessage
            | CommandAction::SetGoal
            | CommandAction::UpdateGoal
            | CommandAction::Create
            | CommandAction::ForkThread
            | CommandAction::DeleteThread
            | CommandAction::CreateSideThread
            | CommandAction::PersistSideThread
            | CommandAction::MarkRead
            | CommandAction::MarkUnread
            | CommandAction::PinThread
            | CommandAction::PinProject
            | CommandAction::Sort
            | CommandAction::SetPermissions
            | CommandAction::SetFast
            | CommandAction::StopBackgroundTask
            | CommandAction::ReleaseExternalHolders => {
                Err(error(409, "此操作不适用于临时侧边会话"))
            }
        }
    }

    pub(super) async fn send_side(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 用户拍板（OPT-003，2026-12-08）：临时侧边执行中同步遵循 sendMode；遇压缩或待处理请求时静默降级入队。
        let want_steer = payload["sendMode"] == "steer" && payload["queueOnly"] != true;
        let policy = if want_steer {
            SideSteerRequestPolicy::FallbackOnRestricted
        } else {
            SideSteerRequestPolicy::RejectOnRestricted
        };
        self.submit_side_with_policy(id, payload, authorization, want_steer, policy)
            .await
    }

    async fn retry_side(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let expected_turn_id = required(payload, "expectedFailedTurnId")?.trim();
        if expected_turn_id.is_empty() || expected_turn_id.len() > 256 {
            return Err(error(400, "缺少有效的待重试失败轮次标识"));
        }
        let generation = self.side_generation(id).await?;
        let mut params = {
            let projection = self.projection.read().await;
            if projection.active.contains_key(id) || projection.compactions.contains_key(id) {
                return Err(error(409, "当前会话正在执行或压缩，请等待结束后再重试"));
            }
            if !projection.requests_for(id).is_empty() {
                return Err(error(
                    409,
                    "当前会话存在待处理的审批或提问，请先处理后再重试",
                ));
            }
            let side = projection
                .sides
                .threads
                .get(id)
                .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
            if side.closed || side.expired || side.generation != generation {
                return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
            }
            if side.closing || side.incomplete {
                return Err(error(409, "此侧边会话不能继续重试，请先关闭"));
            }
            if side
                .queue
                .queues
                .get(id)
                .into_iter()
                .flatten()
                .any(|message| {
                    matches!(
                        message.state.as_str(),
                        "sending" | "unknown" | "direct-sending" | "direct-unknown"
                    )
                })
                || side.sent.values().any(|(_, result)| {
                    result["outcomeUnknown"] == true || result["deliveryState"] == "unknown"
                })
            {
                return Err(error(409, "请先核对尚未确认的消息"));
            }
            let latest = side
                .turns
                .last()
                .ok_or_else(|| error(409, "当前会话没有可重试的失败轮次"))?;
            if latest["id"].as_str().unwrap_or("") != expected_turn_id {
                return Err(error(409, "会话已有更新的轮次，当前错误已无需重试"));
            }
            if latest["status"] != "failed" && latest["error"].is_null() {
                return Err(error(409, "当前轮次未处于失败状态，无需重试"));
            }
            if !super::projection::is_retryable_turn_error(&latest["error"]) {
                return Err(error(409, "当前错误类型不支持原位重试"));
            }
            let mut params = json!({"threadId":id,"input":[]});
            for (key, value) in side.permissions.as_object().into_iter().flatten() {
                params[key] = value.clone();
            }
            let model = side.metadata["model"]
                .as_str()
                .filter(|model| !model.is_empty())
                .ok_or_else(|| error(503, "无法确认侧边会话协作模式使用的模型"))?
                .to_owned();
            let effort = side.metadata["reasoningEffort"].clone();
            let mut mode = side.collaboration_mode.clone();
            mode["settings"]["model"] = json!(model);
            mode["settings"]["reasoning_effort"] = effort;
            params["collaborationMode"] = mode;
            params
        };
        self.apply_fast_to_turn_for_retry(id, &mut params).await?;
        let applied_tier = params["serviceTier"].clone();
        let response = self
            .runtime
            .request_in_generation(&generation, "turn/start", params, authorization)
            .await?;
        let turn_id = response["turn"]["id"]
            .as_str()
            .or_else(|| response["turnId"].as_str())
            .ok_or_else(|| error(503, "侧边原位重试结果未确认，请刷新核对"))?
            .to_owned();
        let mut projection = self.projection.write().await;
        if let Some(side) = projection.sides.threads.get_mut(id) {
            if !applied_tier.is_null() {
                side.metadata["serviceTier"] = applied_tier.clone();
            }
            side.queue.wait_queue(id, Some(turn_id.clone()), false);
            side.queue_revision += 1;
        }
        if !applied_tier.is_null()
            && let Some(snapshot) = projection.threads.get_mut(id)
        {
            snapshot["serviceTier"] = applied_tier;
        }
        projection.started(id, &turn_id);
        projection.side_changed(id);
        Ok(json!({
            "ok": true,
            "confirmed": true,
            "threadId": id,
            "turnId": turn_id,
            "retriedTurnId": expected_turn_id,
            "deliveryState": "accepted",
            "status": response["turn"]["status"],
            "nativeBridge": "harness",
            "executionTransport": "app-server-stdio"
        }))
    }

    async fn rename_side(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let title = required(payload, "title")?.trim();
        if title.is_empty() || title.chars().count() > 200 {
            return Err(error(400, "标题需为 1–200 个字符"));
        }
        let expected = payload["expectedName"].as_str().map(str::to_owned);
        let permit = authorization.prepare_dispatch().await?;
        let mut projection = self.projection.write().await;
        let side = projection
            .sides
            .threads
            .get(id)
            .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
        if side.closed || side.expired || side.closing {
            return Err(error(410, "侧边会话已关闭，不能修改名称"));
        }
        let current = side.metadata["name"].as_str().unwrap_or("").to_owned();
        if expected
            .as_deref()
            .is_some_and(|expected| expected != current)
        {
            return Err(error(409, "会话名称已变化，已丢弃自动命名结果"));
        }
        permit.commit(|| {
            let side = projection
                .sides
                .threads
                .get_mut(id)
                .ok_or_else(|| error(409, "此会话不是服务创建的侧边会话"))?;
            side.metadata["name"] = json!(title);
            // 显式或模型改名后不再是系统默认名，即使文字恰好相同也不能由后续发送覆盖。
            side.default_title = false;
            Ok(())
        })?;
        projection.side_changed(id);
        Ok(json!({"ok":true,"threadId":id,"title":title}))
    }

    async fn submit_side(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
        steer: bool,
    ) -> anyhow::Result<Value> {
        self.submit_side_with_policy(
            id,
            payload,
            authorization,
            steer,
            SideSteerRequestPolicy::AllowPendingRequests,
        )
        .await
    }

    async fn submit_side_with_policy(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
        steer: bool,
        policy: SideSteerRequestPolicy,
    ) -> anyhow::Result<Value> {
        super::commands::inputs(payload)?;
        let client = required(payload, "clientUserMessageId")?;
        let fingerprint = super::commands::payload_hash(payload);
        let generation = self.side_generation(id).await?;
        let fallback_on_restricted = policy == SideSteerRequestPolicy::FallbackOnRestricted;
        // 与 Fast/队列编辑共用“授权锁 → 投影锁”顺序，避免不同侧边会话并发操作时交叉等待。
        let permit = authorization.prepare_dispatch().await?;
        let mut projection = self.projection.write().await;
        let active = projection.active.get(id).cloned();
        let compaction = projection.compactions.get(id).cloned();
        let has_requests = projection.is_waiting_interaction(id);
        let mut effective_steer = steer;
        let mut steering_fallback_reason: Option<&'static str> = None;
        if compaction.is_some() && effective_steer {
            if fallback_on_restricted {
                effective_steer = false;
                steering_fallback_reason = Some("压缩期间暂不支持引导，消息已加入排队");
            } else {
                return Err(error(409, "侧边会话压缩期间不能引导消息"));
            }
        } else if active.is_some() && has_requests && effective_steer {
            match policy {
                SideSteerRequestPolicy::FallbackOnRestricted => {
                    effective_steer = false;
                    steering_fallback_reason = Some("当前有待处理审批或问答，消息已加入排队");
                }
                SideSteerRequestPolicy::RejectOnRestricted => {
                    return Err(error(409, "当前有待处理审批或问答，不能引导消息"));
                }
                SideSteerRequestPolicy::AllowPendingRequests => {}
            }
        }
        let side = projection.sides.threads.get_mut(id).unwrap();
        if side.closed || side.expired || side.generation != generation {
            return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
        }
        if side.closing || side.incomplete {
            return Err(error(409, "此侧边会话不能继续发送，请先关闭"));
        }
        // 执行中的普通消息只排队，不携带新模型/深度；引导走 turn/steer 及受限降级入队同样不改写当前轮次模型与深度。
        if active.is_some()
            && !effective_steer
            && !(fallback_on_restricted && steering_fallback_reason.is_some())
            && ["model", "reasoningEffort", "serviceTier"]
                .iter()
                .any(|key| {
                    payload[*key]
                        .as_str()
                        .is_some_and(|value| !value.is_empty())
                        && !side.metadata[*key].is_null()
                        && payload[*key] != side.metadata[*key]
                })
        {
            return Err(error(
                409,
                "侧边任务执行中不能切换模型或思考深度，请先停止任务",
            ));
        }
        if let Some((hash, result)) = side.sent.get(client) {
            return resolve_side_idempotent_receipt(side, hash, result, &fingerprint, true);
        }
        if side.sent.len() >= 4096 {
            return Err(error(429, "临时侧边会话消息已达上限，请新建侧边会话"));
        }
        // 用户要求侧边压缩期间普通消息照常入队；以服务端执行/压缩状态为准，旧 queueOnly 不能让空闲消息滞留。
        if !effective_steer && (active.is_some() || compaction.is_some()) {
            let anchor = compaction
                .as_ref()
                .and_then(|value| value["turnId"].as_str().map(str::to_owned))
                .or_else(|| active.clone());
            let message = build_validated_side_queued_message(side, id, payload, authorization)?;
            let response = permit.commit(|| {
                Ok(commit_side_queue_enqueue(
                    side,
                    id,
                    message,
                    SideQueueEnqueueOptions {
                        client,
                        fingerprint,
                        wait_gate: Some((anchor, compaction.is_some())),
                        steering_fallback_reason,
                    },
                ))
            })?;
            projection.side_changed(id);
            return Ok(response);
        }
        if side
            .queue
            .queues
            .get(id)
            .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
            || side
                .sent
                .values()
                .any(|(_, result)| crate::service_transport::is_unconfirmed_side_receipt(result))
        {
            return Err(error(409, "请先核对尚未确认的消息"));
        }
        // OPT-003 防并发双发：放锁进入 deliver_side_with_policy 前写入 sending 占位，
        // 即使脱离外层 thread_lock 并发调用也绝不会对同一 clientUserMessageId 重复派发；预检失败时统一回收占位。
        side.sent.insert(
            client.to_owned(),
            (
                fingerprint,
                json!({"ok":false,"code":409,"outcomeUnknown":true,"threadId":id,
                    "clientUserMessageId":client,"deliveryState":"sending",
                    "message":"原消息送达状态待核对，不会重复发送"}),
            ),
        );
        drop(projection);
        drop(permit);
        self.deliver_side_with_policy(
            id,
            payload,
            authorization,
            SideDeliverOptions {
                active,
                policy,
                reserved_sending: true,
                queued_origin: None,
            },
        )
        .await
    }

    async fn deliver_side_with_policy(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
        options: SideDeliverOptions,
    ) -> anyhow::Result<Value> {
        let SideDeliverOptions {
            active,
            policy,
            reserved_sending,
            queued_origin,
        } = options;
        let client = required(payload, "clientUserMessageId")?;
        let fallback_on_restricted = policy == SideSteerRequestPolicy::FallbackOnRestricted;
        let enqueue_fallback = |projection: &mut super::projection::Projection,
                                permit: crate::HarnessDispatchPermit,
                                generation: &str,
                                live_compaction: Option<Value>,
                                live_active: Option<String>,
                                reason: &'static str|
         -> anyhow::Result<Value> {
            let fingerprint = super::commands::payload_hash(payload);
            let side = projection
                .sides
                .threads
                .get_mut(id)
                .ok_or_else(|| error(410, "侧边会话已过期，不能恢复或重新执行"))?;
            if side.closed || side.closing || side.expired || side.generation != generation {
                return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
            }
            if let Some((hash, result)) = side.sent.get(client) {
                let is_own_placeholder = reserved_sending
                    && result["deliveryState"] == "sending"
                    && hash == &fingerprint;
                if !is_own_placeholder {
                    return resolve_side_idempotent_receipt(
                        side,
                        hash,
                        result,
                        &fingerprint,
                        false,
                    );
                }
            }
            if !side.sent.contains_key(client) && side.sent.len() >= 4096 {
                return Err(error(429, "临时侧边会话消息已达上限，请新建侧边会话"));
            }
            let anchor = live_compaction
                .as_ref()
                .and_then(|value| value["turnId"].as_str().map(str::to_owned))
                .or_else(|| live_active.clone());
            let message = build_validated_side_queued_message(side, id, payload, authorization)?;
            let response = permit.commit(|| {
                Ok(commit_side_queue_enqueue(
                    side,
                    id,
                    message,
                    SideQueueEnqueueOptions {
                        client,
                        fingerprint,
                        wait_gate: (live_active.is_some() || live_compaction.is_some())
                            .then_some((anchor, live_compaction.is_some())),
                        steering_fallback_reason: Some(reason),
                    },
                ))
            })?;
            projection.side_changed(id);
            Ok(response)
        };
        enum SidePreDispatch {
            Fallback(Value),
            Dispatch {
                generation: String,
                method: &'static str,
                active: Option<String>,
                params: Value,
                input_items: Vec<Value>,
                applied_tier: Value,
            },
        }
        let pre = async {
            // 将 inputs 与 side_generation 纳入 pre 块内，确保任何前置失败都能触发下方 reserved_sending 占位回收。
            let input = super::commands::inputs(payload)?;
            let input_items = input.clone();
            let generation = self.side_generation(id).await?;
            let mut params = json!({"threadId":id,"input":input,"clientUserMessageId":client});
            let mut method = if let Some(turn) = &active {
                params["expectedTurnId"] = json!(turn);
                "turn/steer"
            } else {
                for (from, to) in [
                    ("model", "model"),
                    ("reasoningEffort", "effort"),
                    ("serviceTier", "serviceTier"),
                ] {
                    if payload[from].is_string() {
                        params[to] = payload[from].clone();
                    }
                }
                "turn/start"
            };
            if method == "turn/start" {
                let projection = self.projection.read().await;
                let side = &projection.sides.threads[id];
                apply_side_turn_start_params(side, &mut params)?;
            }
            if method == "turn/start"
                && let Err(failure) = self.apply_fast_to_turn(id, &mut params).await
            {
                // Fast 准备失败发生在轮次写入之前；保留已有入队回执，直接发送尚未登记未知意图。
                return Err(failure);
            }
            let mut applied_tier = params["serviceTier"].clone();
            let mut active = active;
            let mut permit_slot = Some(authorization.prepare_dispatch().await?);
            let mut projection = self.projection.write().await;
            // 二次持锁复核实时执行态、压缩态与待处理审批/问答（含 activeFlags），消除释放锁窗口内的竞态：
            // 若引导派发前夕进入压缩/审批则按策略静默降级入队或报 409；若原轮次刚结束则平滑改走 turn/start。
            let live_compaction = projection.compactions.get(id).cloned();
            let live_has_requests = projection.is_waiting_interaction(id);
            let live_active = projection.active.get(id).cloned();
            if method == "turn/steer" {
                if live_compaction.is_some() {
                    if fallback_on_restricted {
                        let permit = permit_slot.take().unwrap();
                        return Ok(SidePreDispatch::Fallback(enqueue_fallback(
                            &mut projection,
                            permit,
                            &generation,
                            live_compaction,
                            live_active,
                            "压缩期间暂不支持引导，消息已加入排队",
                        )?));
                    }
                    return Err(error(409, "侧边会话压缩期间不能引导消息"));
                }
                if live_active.is_some() && live_has_requests {
                    match policy {
                        SideSteerRequestPolicy::FallbackOnRestricted => {
                            let permit = permit_slot.take().unwrap();
                            return Ok(SidePreDispatch::Fallback(enqueue_fallback(
                                &mut projection,
                                permit,
                                &generation,
                                live_compaction,
                                live_active,
                                "当前有待处理审批或问答，消息已加入排队",
                            )?));
                        }
                        SideSteerRequestPolicy::RejectOnRestricted => {
                            return Err(error(409, "当前有待处理审批或问答，不能引导队列消息"));
                        }
                        SideSteerRequestPolicy::AllowPendingRequests => {}
                    }
                }
                match live_active {
                    Some(turn_id) => {
                        active = Some(turn_id.clone());
                        params["expectedTurnId"] = json!(turn_id);
                    }
                    None => {
                        // 窗口内原轮次刚结束：改走 turn/start，并完整补齐模型/深度、继承的原生权限与 Plan/Default 协作模式。
                        active = None;
                        method = "turn/start";
                        if let Some(obj) = params.as_object_mut() {
                            obj.remove("expectedTurnId");
                        }
                        for (from, to) in [
                            ("model", "model"),
                            ("reasoningEffort", "effort"),
                            ("serviceTier", "serviceTier"),
                        ] {
                            if payload[from].is_string() {
                                params[to] = payload[from].clone();
                            }
                        }
                        {
                            let side = projection
                                .sides
                                .threads
                                .get(id)
                                .ok_or_else(|| error(410, "侧边会话已过期，不能恢复或重新执行"))?;
                            if side.closed || side.closing || side.expired || side.generation != generation {
                                return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
                            }
                            apply_side_turn_start_params(side, &mut params)?;
                        }
                        drop(projection);
                        permit_slot.take();
                        if let Err(failure) = self.apply_fast_to_turn(id, &mut params).await {
                            return Err(failure);
                        }
                        applied_tier = params["serviceTier"].clone();
                        // 严格遵守“授权锁 → 投影锁”顺序重新加锁，并复核 apply_fast_to_turn 窗口期内的新状态变化，
                        // 防止与事件泵新激活轮次、压缩或待审批态并发冲突。
                        permit_slot = Some(authorization.prepare_dispatch().await?);
                        projection = self.projection.write().await;
                        let post_compaction = projection.compactions.get(id).cloned();
                        let post_active = projection.active.get(id).cloned();
                        let post_waiting = projection.is_waiting_interaction(id);
                        if post_compaction.is_some()
                            || post_active.is_some()
                            || (policy != SideSteerRequestPolicy::AllowPendingRequests && post_waiting)
                        {
                            if fallback_on_restricted
                                && (post_compaction.is_some() || post_active.is_some() || post_waiting)
                            {
                                let reason = if post_compaction.is_some() {
                                    "压缩期间暂不支持引导，消息已加入排队"
                                } else if post_waiting {
                                    "当前有待处理审批或问答，消息已加入排队"
                                } else {
                                    "当前任务状态暂不支持引导，消息已加入排队"
                                };
                                let permit = permit_slot.take().unwrap();
                                return Ok(SidePreDispatch::Fallback(enqueue_fallback(
                                    &mut projection,
                                    permit,
                                    &generation,
                                    post_compaction,
                                    post_active,
                                    reason,
                                )?));
                            }
                            return Err(error(
                                409,
                                if post_compaction.is_some() {
                                    "侧边会话压缩期间不能引导消息"
                                } else if post_waiting {
                                    "当前有待处理审批或问答，不能引导队列消息"
                                } else {
                                    "侧边会话已有正在执行的任务，请稍后重试"
                                },
                            ));
                        }
                    }
                }
            }
            let side = projection
                .sides
                .threads
                .get_mut(id)
                .ok_or_else(|| error(410, "侧边会话已过期，不能恢复或重新执行"))?;
            if side.closed || side.closing || side.expired || side.generation != generation {
                return Err(error(410, "侧边会话已过期，不能恢复或重新执行"));
            }
            let unknown = json!({"ok":false,"code":503,"threadId":id,"clientUserMessageId":client,
                "outcomeUnknown":true,"confirmed":false,"deliveryState":"unknown","message":"消息结果待核对，不会重复发送"});
            side.sent
                .entry(client.to_owned())
                .or_insert_with(|| (super::commands::payload_hash(payload), Value::Null))
                .1 = unknown;
            Ok(SidePreDispatch::Dispatch {
                generation,
                method,
                active,
                params,
                input_items,
                applied_tier,
            })
        }
        .await;
        let (generation, method, active, params, input_items, applied_tier) = match pre {
            Ok(SidePreDispatch::Fallback(response)) => return Ok(response),
            Ok(SidePreDispatch::Dispatch {
                generation,
                method,
                active,
                params,
                input_items,
                applied_tier,
            }) => (
                generation,
                method,
                active,
                params,
                input_items,
                applied_tier,
            ),
            Err(failure) => {
                if reserved_sending {
                    let mut projection = self.projection.write().await;
                    if let Some(side) = projection.sides.threads.get_mut(id)
                        && side
                            .sent
                            .get(client)
                            .is_some_and(|(_, result)| result["deliveryState"] == "sending")
                    {
                        side.sent.remove(client);
                    }
                }
                return Err(failure);
            }
        };
        // 阶段 0.6-6：sentAtMs 记为交给 CLI（发起 turn/steer 或 turn/start）的时刻，不是排队时刻。
        let sent_at_ms = now_ms();
        let response = self
            .runtime
            .request_in_generation(&generation, method, params, authorization)
            .await;
        let mut projection = self.projection.write().await;
        let side = projection.sides.threads.get_mut(id).unwrap();
        let response = match response {
            Ok(response) => response,
            Err(failure) => {
                if crate::service_transport::is_confirmed_not_sent(&failure) {
                    if let Some(queued) = side
                        .queue
                        .queues
                        .get(id)
                        .into_iter()
                        .flatten()
                        .find(|queued| queued.payload["clientUserMessageId"] == client)
                    {
                        if let Some(sent) = side.sent.get_mut(client) {
                            sent.1 = json!({"ok":true,"confirmed":true,"threadId":id,
                                "messageId":queued.id,"clientUserMessageId":client,"deliveryState":"queued"});
                        }
                    } else {
                        side.sent.remove(client);
                    }
                }
                return Err(failure);
            }
        };
        let turn = response["turn"]["id"]
            .as_str()
            .or_else(|| response["turnId"].as_str())
            .or(active.as_deref())
            .ok_or_else(|| {
                anyhow::Error::from(
                    ApiError::new(503, "侧边消息轮次尚未确认，请查询原回执")
                        .with_outcome_unknown(true),
                )
            })?
            .to_owned();
        let is_steer = method == "turn/steer";
        let mut result = json!({"ok":true,"confirmed":true,"threadId":id,"turnId":turn,"clientUserMessageId":client,
            "deliveryState":"accepted","nativeBridge":"harness","executionTransport":"app-server-stdio"});
        if is_steer {
            result["steered"] = json!(true);
        }
        super::steering::apply_receipt_fields(
            &mut result,
            client,
            Some(&turn),
            sent_at_ms,
            is_steer,
        );
        if side.closed || side.expired || side.generation != generation {
            return Ok(result);
        }
        if let Some(sent) = side.sent.get_mut(client) {
            sent.1 = result.clone();
        }
        if let Some(origin) = queued_origin.as_ref()
            && let Some(queue) = side.queue.queues.get_mut(id)
        {
            queue.retain(|queued| queued.id != origin.queued.id);
            side.queue_revision += 1;
        }
        // 首条已接受的有效文字取 15 个 Unicode 码点；含引用时取纯提问（空正文回退首条引用摘要），仅在送达确认后登记。
        side.accept_naming_input(
            crate::queue_input::title_prompt(payload)
                .as_str()
                .unwrap_or(""),
        );
        if active.is_none() {
            for key in ["model", "reasoningEffort", "serviceTier"] {
                if payload[key].is_string() {
                    side.metadata[key] = payload[key].clone();
                }
            }
        }
        // 已由 apply_fast_to_turn 归一后的实际出站档位（applied_tier）优先于客户端原始 payload["serviceTier"]。
        if method == "turn/start" && !applied_tier.is_null() {
            side.metadata["serviceTier"] = applied_tier.clone();
        }
        if active.is_none()
            && let Some(snapshot) = projection.threads.get_mut(id)
        {
            for key in ["model", "reasoningEffort", "serviceTier"] {
                if payload[key].is_string() {
                    snapshot[key] = payload[key].clone();
                }
            }
            if method == "turn/start" && !applied_tier.is_null() {
                snapshot["serviceTier"] = applied_tier;
            }
        }
        if !is_steer {
            projection.started(id, &turn);
        }
        if is_steer {
            // 用户要求（阶段 0.6-3）：侧边引导被接收后先登记待生效记录并先推 item/updated，再发队列变更，最后返回回执。
            let item = super::steering::build_pending_steering_item(
                &turn,
                client,
                &input_items,
                sent_at_ms,
            );
            let (queued, after_ids) = match queued_origin {
                Some(origin) => (origin.queued, origin.after_ids),
                None => (Queued::new(payload.clone(), authorization), Vec::new()),
            };
            let pending = super::steering::PendingSteering {
                message_id: queued.id.clone(),
                client_id: client.to_owned(),
                turn_id: turn.clone(),
                sent_at_ms,
                item,
                queued,
                after_ids,
                rollout_path: None,
            };
            projection.publish_pending_steering(id, pending);
        } else {
            projection.record_client_sent_at_ms(id, client, sent_at_ms);
        }
        projection.side_changed(id);
        drop(projection);
        if is_steer {
            self.schedule_steering_reconcile_if_turn_ended(id, &turn, authorization)
                .await;
        }
        Ok(result)
    }

    pub(super) async fn dispatch_side_queued(
        &self,
        id: &str,
        message: &Queued,
        authorization: &HarnessAuthorization,
        manual: bool,
    ) -> anyhow::Result<()> {
        let generation = self.side_generation(id).await?;
        let permit = authorization.prepare_dispatch().await?;
        let mut projection = self.projection.write().await;
        let active = projection.active.get(id).cloned();
        if manual && message.compact && active.is_some() {
            return Err(error(409, "手动压缩需等待当前任务结束，不能引导执行"));
        }
        if projection.compactions.contains_key(id) {
            return if manual {
                Err(error(409, "侧边会话压缩期间不能引导队列消息"))
            } else {
                Ok(())
            };
        }
        if projection.is_waiting_interaction(id) {
            return if manual {
                Err(error(409, "当前有待处理审批或问答，不能引导队列消息"))
            } else {
                Ok(())
            };
        }
        if !manual && (active.is_some() || projection.has_pending_steerings(id)) {
            return Ok(());
        }
        let side = projection.sides.threads.get_mut(id).unwrap();
        if side.closed
            || side.expired
            || side.closing
            || side.incomplete
            || side.generation != generation
        {
            return Err(error(410, "此侧边会话不能继续发送"));
        }
        if !manual
            && !side
                .queue
                .queue_gates
                .get(id)
                .is_some_and(|gate| gate.phase == "ready")
        {
            return Ok(());
        }
        // OPT-003：队列或 side.sent 中存在未确认送达结果的直发/排队项时，禁止自动续发或手动引导后续排队消息。
        if side
            .queue
            .queues
            .get(id)
            .is_some_and(|queue| super::store::has_unconfirmed_message(queue))
            || side
                .sent
                .values()
                .any(|(_, result)| crate::service_transport::is_unconfirmed_side_receipt(result))
        {
            return if manual {
                Err(error(409, "请先核对尚未确认的消息"))
            } else {
                Ok(())
            };
        }
        let after_ids = side
            .queue
            .queues
            .get(id)
            .map(|queue| super::steering::collect_after_ids(queue, &message.id))
            .unwrap_or_default();
        let queued = side
            .queue
            .queues
            .get_mut(id)
            .and_then(|queue| queue.iter_mut().find(|queued| queued.id == message.id))
            .ok_or_else(|| error(409, "队列消息已变化"))?;
        if !["queued", "paused"].contains(&queued.state.as_str())
            || !manual && queued.state != "queued"
        {
            return Err(error(409, "消息正在发送或待核对"));
        }
        let mut clean_queued = queued.clone();
        clean_queued.state = "queued".into();
        clean_queued.manual_paused = false;
        permit.commit(|| {
            queued.state = "sending".into();
            queued.manual_paused = false;
            side.queue_revision += 1;
            Ok(())
        })?;
        projection.side_changed(id);
        drop(projection);
        let result = if message.compact {
            self.start_compaction(id, authorization).await
        } else {
            self.deliver_side_with_policy(
                id,
                &message.payload,
                authorization,
                SideDeliverOptions {
                    active,
                    policy: SideSteerRequestPolicy::RejectOnRestricted,
                    reserved_sending: false,
                    queued_origin: Some(SideQueuedOrigin {
                        queued: clean_queued,
                        after_ids,
                    }),
                },
            )
            .await
        };
        if !message.compact
            && let Ok(response) = &result
            && response["ok"] == true
            && response["deliveryState"] != "queued"
        {
            // 用户要求执行中的侧边首条消息排队后仍触发自动命名；入队回执只表示等待，实际送达成功时补发命名受理。
            self.accept_queued_conversation_naming(&message.payload, response, authorization);
        }
        if result.is_err() || message.compact {
            let mut projection = self.projection.write().await;
            if let Some(side) = projection
                .sides
                .threads
                .get_mut(id)
                .filter(|side| !side.closed && !side.expired && side.generation == generation)
            {
                if result.is_ok() {
                    if let Some(queue) = side.queue.queues.get_mut(id) {
                        queue.retain(|queued| queued.id != message.id);
                    }
                } else {
                    let state = if crate::service_transport::is_confirmed_not_sent(
                        result.as_ref().unwrap_err(),
                    ) {
                        "paused"
                    } else {
                        "unknown"
                    };
                    if let Some(queued) =
                        side.queue.queues.get_mut(id).and_then(|queue| {
                            queue.iter_mut().find(|queued| queued.id == message.id)
                        })
                    {
                        queued.state = state.into();
                        queued.manual_paused = false;
                    }
                    side.queue
                        .pause_queue(id, "侧边消息未确认送达，待发送消息已暂停");
                }
                side.queue_revision += 1;
                projection.side_changed(id);
            }
        }
        result.map(|_| ())
    }

    async fn answer_side_async(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let request_id = required(payload, "requestId")?;
        let request = self
            .projection
            .read()
            .await
            .requests
            .values()
            .find(|request| {
                request["params"]["threadId"] == id
                    && request["id"] == request_id
                    && request["method"] == "remote/requestUserInputAsync"
            })
            .cloned()
            .ok_or_else(|| error(409, "此问题已结束或已回答"))?;
        let message = super::commands::async_reply_message(&request, payload)?;
        if let Some(mut message) = message {
            // 同一问题的回执即使迟到，也复用同一客户端消息 ID，不能因重复回答再次引导模型。
            message["clientUserMessageId"] = json!(format!("side-question-{request_id}"));
            // 提问答案需要补充到等待中的任务；仅普通发送进入 FIFO，避免答案排队造成当前任务一直等待。
            let result = self.submit_side(id, &message, authorization, true).await?;
            if result["ok"] != true || result["confirmed"] != true {
                return Ok(result);
            }
        }
        let permit = authorization.prepare_dispatch().await?;
        let mut projection = self.projection.write().await;
        let key = projection
            .requests
            .iter()
            .find(|(_, request)| request["params"]["threadId"] == id && request["id"] == request_id)
            .map(|(key, _)| key.clone());
        permit.commit(|| {
            if let Some(key) = key {
                projection.resolve(&key);
            }
            Ok(())
        })?;
        Ok(json!({"ok":true,"threadId":id}))
    }
}

/// 临时侧边排队项派发上下文，供 `deliver_side_with_policy` 成功后原子移出队列并保留未生效退回锚点。
struct SideQueuedOrigin {
    queued: Queued,
    after_ids: Vec<String>,
}

/// 阶段 0.6 返工 T14：收拢 `deliver_side_with_policy` 的派发策略与来源上下文，避免超参豁免注释。
struct SideDeliverOptions {
    active: Option<String>,
    policy: SideSteerRequestPolicy,
    reserved_sending: bool,
    queued_origin: Option<SideQueuedOrigin>,
}

/// 阶段 0.6-6：为侧边历史中的原生 `userMessage` 写入 `side.sent` 记录的权威交给 CLI 时刻。
fn attach_side_sent_at_ms(side: &SideThread, history: &mut Value) {
    let apply_items = |items: &mut [Value]| {
        for item in items {
            if item["type"] != "userMessage" {
                continue;
            }
            let Some(cid) = super::steering::item_client_id(item) else {
                continue;
            };
            if let Some(ts) = side
                .sent
                .get(cid)
                .and_then(|(_, receipt)| receipt["sentAtMs"].as_u64())
                .filter(|&v| v > 0)
            {
                crate::item_ref::ItemMut::new(item).set_sent_at_ms(ts);
            }
        }
    };
    if history["scope"] == "items" {
        if let Some(items) = history["data"].as_array_mut() {
            apply_items(items);
        }
    } else if let Some(turns) = history["data"].as_array_mut() {
        for turn in turns {
            if let Some(items) = turn["items"].as_array_mut() {
                apply_items(items);
            }
        }
    }
}

/// OPT-003：临时侧边引导对待处理审批/问答的策略区分，兼顾直发静默降级、手动引导拒绝与异步提问答复放行。
#[derive(Clone, Copy, PartialEq, Eq)]
enum SideSteerRequestPolicy {
    FallbackOnRestricted,
    RejectOnRestricted,
    AllowPendingRequests,
}

fn resolve_side_idempotent_receipt(
    side: &SideThread,
    hash: &str,
    result: &Value,
    fingerprint: &str,
    reject_sending: bool,
) -> anyhow::Result<Value> {
    if hash != fingerprint {
        return Err(error(409, "消息标识已用于其他内容"));
    }
    if reject_sending && result["deliveryState"] == "sending" {
        return Err(error(409, "原消息送达状态待核对，不会重复发送"));
    }
    if result["deliveryState"] == "queued" {
        let mut response = side.queue_snapshot();
        for (key, value) in result.as_object().into_iter().flatten() {
            response[key] = value.clone();
        }
        return Ok(response);
    }
    Ok(result.clone())
}

struct SideQueueEnqueueOptions<'a> {
    client: &'a str,
    fingerprint: String,
    /// `Some((anchor, compacting))` 时写入等待门禁；`None` 时表示无活跃轮次与压缩，将非 paused 门禁保持为 ready。
    wait_gate: Option<(Option<String>, bool)>,
    steering_fallback_reason: Option<&'static str>,
}

fn build_validated_side_queued_message(
    side: &SideThread,
    id: &str,
    payload: &Value,
    authorization: &HarnessAuthorization,
) -> anyhow::Result<Queued> {
    let mut message = Queued::new(payload.clone(), authorization);
    // Fast 在实际派发时读取当前会话档位；队列本身不冻结模型、思考深度或 Fast。
    if let Some(obj) = message.payload.as_object_mut() {
        for key in ["model", "reasoningEffort", "serviceTier"] {
            obj.remove(key);
        }
    }
    if side
        .queue
        .queues
        .get(id)
        .is_some_and(|queue| queue.len() >= 100)
    {
        return Err(error(429, "此会话的待发送消息已达上限"));
    }
    if serde_json::to_vec(&side.queue)?.len() + serde_json::to_vec(&message)?.len()
        > MAX_QUEUE_BYTES
    {
        return Err(error(
            429,
            "侧边会话的待发送内容已达 16 MiB，请先处理现有队列",
        ));
    }
    Ok(message)
}

fn apply_side_turn_start_params(side: &SideThread, params: &mut Value) -> anyhow::Result<()> {
    // 每个新轮次沿用创建时的原生权限；忽略客户端权限覆盖，父会话或全局后续变化不改写侧边快照。
    for (key, value) in side.permissions.as_object().into_iter().flatten() {
        params[key] = value.clone();
    }
    // 用户要求每个新轮次都保留继承的 Plan/Default，包括队列续发和压缩后的发送。
    // collaborationMode 会优先决定模型与深度，因此必须同步侧边自身当前选择，保留源模式的自定义指令。
    let model = params["model"]
        .as_str()
        .filter(|model| !model.is_empty())
        .or_else(|| side.metadata["model"].as_str())
        .ok_or_else(|| error(503, "无法确认侧边会话协作模式使用的模型"))?
        .to_owned();
    let effort = params
        .get("effort")
        .cloned()
        .unwrap_or_else(|| side.metadata["reasoningEffort"].clone());
    let mut mode = side.collaboration_mode.clone();
    mode["settings"]["model"] = json!(model);
    mode["settings"]["reasoning_effort"] = effort;
    params["collaborationMode"] = mode;
    Ok(())
}

fn commit_side_queue_enqueue(
    side: &mut SideThread,
    id: &str,
    message: Queued,
    options: SideQueueEnqueueOptions<'_>,
) -> Value {
    let message_id = message.id.clone();
    let queue = side.queue.queues.entry(id.to_owned()).or_default();
    let insert_idx = crate::queue_input::insert_index_for_anchors(
        queue,
        &message.payload,
        |q| {
            !matches!(
                q.state.as_str(),
                "sending" | "unknown" | "direct-sending" | "direct-unknown"
            )
        },
        |q| q.id.as_str(),
    );
    queue.insert(insert_idx, message);
    if let Some((anchor, compacting)) = options.wait_gate {
        side.queue.wait_queue(id, anchor, compacting);
    } else {
        // 无活跃轮次且无压缩、仅因待处理审批/问答降级入队：避免写入 turn_id=None 的 waiting 门禁导致永不推进；
        // 保持非 paused 门禁为 ready，待审批/问答结束后由 dispatch_side_queued 正常自动续发。
        let gate = side.queue.queue_gates.entry(id.to_owned()).or_default();
        if gate.phase != "paused" {
            gate.kind = "turn".into();
            gate.turn_id = None;
            gate.phase = "ready".into();
            gate.reason.clear();
        }
    }
    side.queue_revision += 1;
    let mut receipt = json!({"ok":true,"threadId":id,"messageId":message_id,
        "clientUserMessageId":options.client,"deliveryState":"queued","confirmed":true});
    if let Some(reason) = options.steering_fallback_reason {
        receipt["steeringFallback"] = json!(true);
        receipt["steeringFallbackReason"] = json!(reason);
    }
    let mut response = side.queue_snapshot();
    for (key, value) in receipt.as_object().unwrap() {
        response[key] = value.clone();
    }
    // 回执只保存消息身份；队列图片和完整快照仅保留一份，避免每次入队重复缓存整条队列。
    side.sent
        .insert(options.client.to_owned(), (options.fingerprint, receipt));
    response
}
