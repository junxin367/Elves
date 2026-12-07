//! 会话命名更新的事件边界信号与前置免疫过滤器（纯本地零模型开销）。
//! 基于真实多轮会话数据反推：
//! - 纯确认/续跑/审查/提交/过渡查询占非首条消息约 33%，真实换题率为 0%，前置免疫；
//! - 任务硬收口（提交/推送/构建/压缩/过渡查列表）后紧跟的实质需求覆盖 73% 真实换题；
//! - 显式换题转折、新工单编号、真静默 ≥60 分钟与无收口纯讨论 8 轮兜底共同构成四条触发条件。
use std::collections::BTreeSet;

use serde_json::Value;

/// 真空闲静默触发门槛：上一轮 AI `turn/completed` 至本条用户消息发送间隔 ≥ 60 分钟。
pub(super) const IDLE_RESUME_MS: u64 = 60 * 60 * 1000;
/// 无硬收口纯讨论长会话的低频兜底门槛：累积 8 轮非免疫非强追问实质消息后复核一次。
pub(super) const SUBSTANTIVE_BACKSTOP_TURNS: u64 = 8;

fn strip_trailing_punct(text: &str) -> &str {
    text.trim().trim_end_matches(|c: char| {
        matches!(
            c,
            '。' | '.' | '！' | '!' | '？' | '?' | '，' | ',' | '；' | ';' | '：' | ':'
        )
    })
}

/// 判断首条用户消息是否过短、纯数字或纯泛指（常配合截图/引用），
/// 此类首条在 `accepted` 时缺乏有效主题信息，应推迟到第 1 轮 `turn/completed` 后结合助手终态摘要再命名。
pub(super) fn is_weak_initial_prompt(text: &str) -> bool {
    let trimmed = strip_trailing_punct(text);
    if trimmed.is_empty() {
        return true;
    }
    // 纯数字、符号或单字符测试输入（如 "1"、"?"）
    if trimmed
        .chars()
        .all(|c| c.is_ascii_digit() || c.is_ascii_punctuation() || c.is_whitespace())
    {
        return true;
    }
    let char_count = trimmed.chars().count();
    if char_count <= 4 {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "修复这个问题"
            | "修复问题"
            | "修复一下"
            | "帮我修复"
            | "帮我修复这个问题"
            | "排查这个问题"
            | "检查这个问题"
            | "检查下，这个是什么问题"
            | "检查下这个是什么问题"
            | "这个是什么问题"
            | "看看这个问题"
            | "为什么说这个文件不存在"
            | "帮我看看这个问题"
            | "确认下这个问题"
    ) {
        return true;
    }
    char_count < 10
        && (trimmed.contains("这个") || trimmed.contains("这里") || trimmed.contains("图中"))
        && extract_ticket_ids(trimmed).is_empty()
}

/// 判断用户消息是否为纯流程/确认/审查/提交/过渡查询消息（真实换题率 0%，永不触发命名更新）。
pub(super) fn is_workflow_or_transition(text: &str) -> bool {
    let trimmed = strip_trailing_punct(text);
    if trimmed.is_empty() {
        return true;
    }
    if is_transition_list_query(trimmed) {
        return true;
    }
    let char_count = trimmed.chars().count();
    let lower = trimmed.to_ascii_lowercase();

    // 单字/纯数字方案选择（如 "1"、"2"、"方案a"）
    if char_count <= 4
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c.is_whitespace())
    {
        return true;
    }
    if char_count <= 24 {
        for exact in [
            "继续",
            "确定",
            "好的",
            "好",
            "是的",
            "是得",
            "需要",
            "不需要",
            "希望",
            "补跑",
            "修复",
            "修复问题",
            "直接修复",
            "按推荐",
            "按推荐处理",
            "按推荐继续",
            "按照推荐",
            "按照推荐处理",
            "按照推荐方式处理",
            "按照推荐方案处理",
            "按照建议处理",
            "按方案推进",
            "方案a",
            "方案b",
            "方案 a",
            "方案 b",
            "方案1",
            "方案2",
            "确定落地",
            "可以落地",
            "没有问题",
            "没有问题，可以落地",
            "可以规划进行落地了",
            "进度怎么样了",
            "还没好吗",
            "这次执行了多少轮",
            "本来修复了多少个bug",
            "重构后测试了几轮",
            "编译代码",
            "先编译代码",
            "编译安装包",
            "提交相关代码",
            "提交变更里的代码",
            "提交剩余变更",
            "提交所有变更内容",
            "提交代码",
            "提交代码并推送",
            "推送代码",
        ] {
            if lower == exact {
                return true;
            }
        }
        if (lower.starts_with("提交") || lower.starts_with("推送") || lower.starts_with("先提交"))
            && (lower.contains("代码") || lower.contains("变更"))
            && !lower.contains("然后")
            && !lower.contains("回答")
            && !has_explicit_shift_text(trimmed)
            && extract_ticket_ids(trimmed).is_empty()
        {
            return true;
        }
    }

    // 纯代码审查 / subagent 排查修复模板（不包含独立新需求描述或新工单号）
    let review_prefix = lower.starts_with("启动")
        || lower.starts_with("请启动")
        || lower.starts_with("继续启动")
        || lower.starts_with("使用")
        || lower.starts_with("进行")
        || lower.starts_with("让subagent")
        || lower.starts_with("等当前测试");
    let has_review_target = lower.contains("subagent")
        || lower.contains("子代理")
        || lower.contains("代码审查")
        || lower.contains("代码检查");
    if review_prefix
        && has_review_target
        && !has_explicit_shift_text(trimmed)
        && extract_ticket_ids(trimmed).is_empty()
    {
        return true;
    }

    false
}

/// 纯过渡性待跟进列表查询（如“查看待跟进问题未跟进的还有哪些”）：不作为新主任务，但标记前序收口。
pub(super) fn is_transition_list_query(text: &str) -> bool {
    let trimmed = strip_trailing_punct(text);
    let char_count = trimmed.chars().count();
    if char_count > 40 {
        return false;
    }
    let asks_remaining = trimmed.contains("还有哪些")
        || trimmed.contains("未跟进")
        || trimmed.contains("未处理")
        || trimmed.contains("未完成");
    let targets_list =
        trimmed.contains("待跟进") || trimmed.contains("待处理") || trimmed.contains("问题");
    asks_remaining
        && targets_list
        && !trimmed.contains("排序")
        && !trimmed.contains("验证")
        && !trimmed.contains("分派")
}

/// 用户文本层硬收口信号（提交/推送/打包/发版/放弃前题/查剩余列表）。
pub(super) fn has_hard_closure_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    if is_transition_list_query(trimmed) {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    [
        "提交相关代码",
        "提交变更",
        "提交所有",
        "提交剩余",
        "提交代码",
        "推送代码",
        "git push",
        "编译安装包",
        "打包成压缩包",
        "发布0.",
        "发布v0.",
        "发布 0.",
        "发布 v0.",
        "这个问题不在处理",
        "这个问题不再处理",
        "先不要处理下一个",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn is_unsuccessful_status(status: Option<&str>) -> bool {
    matches!(
        status.map(str::to_ascii_lowercase).as_deref(),
        Some("failed" | "error" | "declined" | "interrupted" | "cancelled" | "aborted")
    )
}

/// 排除失败、中断、进行中及未知状态：仅真正完成的成功终态项才可作为运行时硬收口。
fn is_non_success_status(status: Option<&str>) -> bool {
    is_unsuccessful_status(status)
        || matches!(
            status.map(str::to_ascii_lowercase).as_deref(),
            Some("inprogress" | "in_progress" | "pending" | "running" | "active" | "unknown")
        )
}

/// 判断单条 item 是否为已成功完成的上下文压缩项（供三端独立手动 `/compact` 边界识别复用）。
pub(crate) fn item_is_completed_compaction(item: &Value) -> bool {
    item["type"].as_str() == Some("contextCompaction")
        && !is_non_success_status(item["status"].as_str())
        && item["completed"] != Value::Bool(false)
}

/// 判断状态字符串是否表示已结束的终态回合（completed/failed/interrupted/error/cancelled/aborted）。
pub(crate) fn is_terminal_turn_status(status: Option<&str>) -> bool {
    matches!(
        status.map(str::to_ascii_lowercase).as_deref(),
        Some("completed" | "failed" | "interrupted" | "error" | "cancelled" | "aborted")
    )
}

/// 判断单条 item 是否为非 commentary、非 async 且包含非空正文的有效终态助手回复。
pub(super) fn item_is_terminal_agent_reply(item: &Value) -> bool {
    item["type"].as_str() == Some("agentMessage")
        && item["phase"].as_str() != Some("commentary")
        && item["delivery"].as_str() != Some("async")
        && !super::item_text(item).trim().is_empty()
}

/// 判断该回合是否为失败/中断且没有有效助手终态答复的空回合（不应用于唤醒弱首条或判定收口）。
pub(super) fn turn_is_unsuccessful_empty(turn: &Value) -> bool {
    if !is_unsuccessful_status(turn["status"].as_str()) {
        return false;
    }
    let has_terminal_reply = turn["items"]
        .as_array()
        .into_iter()
        .flatten()
        .any(item_is_terminal_agent_reply);
    !has_terminal_reply
}

/// 运行时 `turn` 对象客观收口信号（已完成的压缩项、成功执行 git commit/push 命令、或终态提交完成答复）。
pub(super) fn turn_has_runtime_closure(turn: &Value) -> bool {
    if turn_is_unsuccessful_empty(turn) {
        return false;
    }
    let Some(items) = turn["items"].as_array() else {
        return false;
    };
    for item in items {
        if item_is_runtime_closure(item) {
            return true;
        }
    }
    false
}

/// 单条流式/完成 `item` 是否构成客观任务收口事件（供 `item/completed`、`turn/completed` 与 Claude 共享快照共用）。
pub(super) fn item_is_runtime_closure(item: &Value) -> bool {
    match item["type"].as_str() {
        Some("contextCompaction") => item_is_completed_compaction(item),
        Some("commandExecution") => {
            if is_non_success_status(item["status"].as_str()) {
                return false;
            }
            if item["background"] == Value::Bool(true)
                && matches!(
                    item["backgroundStatus"]
                        .as_str()
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("running" | "unknown" | "pending" | "inprogress" | "in_progress")
                )
            {
                return false;
            }
            let exit_code = item["exitCode"]
                .as_i64()
                .or_else(|| item["exit_code"].as_i64())
                .or_else(|| item["result"]["exitCode"].as_i64());
            if exit_code.is_some_and(|code| code != 0) {
                return false;
            }
            let cmd = item["command"]
                .as_str()
                .or_else(|| item["input"]["command"].as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            cmd.contains("git commit") || cmd.contains("git push")
        }
        Some("agentMessage") => {
            if item["phase"].as_str() == Some("commentary")
                || item["delivery"].as_str() == Some("async")
            {
                return false;
            }
            let text = super::item_text(item);
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return false;
            }
            [
                "已完成本地提交",
                "已完成本次需求的本地提交",
                "已仅将本次修复提交到本地",
                "已将本次需求的相关代码精准提交",
                "已提交两个独立的本地提交",
                "已仅提交本次需求的相关改动",
                "GitHub Release 已实时更新",
                "压缩包位于",
            ]
            .iter()
            .any(|marker| trimmed.contains(marker))
        }
        _ => false,
    }
}

/// 条件 2：显式换题转折词或明确新需求入口锚点（纯放弃前题归属硬收口边界，避免孤立放弃句或“先不要处理下一个”误触发）。
pub(super) fn has_explicit_shift_text(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    [
        "处理另外一个",
        "换一个需求",
        "接下来",
        "现在做",
        "【功能】",
        "需求链接",
        "tapd.cn/",
        "docs/待跟进/",
        "请针对",
        "我希望为项目增加",
        "帮我设计新版",
        "按照同样的设计",
        "按同样的设计",
        "帮我制作一个",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

/// 提取文本中的工单/事项编号（如 `AGY-003`、`UI-005`、`OPT-011`、`MEM-001`、`TOKEN-001`、`CLAUDE-001`）。
/// 要求前缀全大写，避免把 CSS 类名（`bg-gray-500`）、日期文件名（`elves-2026-12-07.log`）或小写技术词
/// （`port-3000`、`err-502`）误判为新工单；同时放行路径/分支/日期前缀中的全大写工单（如 `2026-12-07-AGY-003.md`、`feat/OPT-011-refactor`）。
pub(super) fn extract_ticket_ids(text: &str) -> BTreeSet<String> {
    let mut tickets = BTreeSet::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_uppercase() {
            i += 1;
            continue;
        }
        // 避免在长单词/标识符中间截取半截前缀；若前导为 '-' 且更前方紧邻大写字母（如 FOO-BAR-123）也跳过。
        if i > 0
            && (bytes[i - 1].is_ascii_alphanumeric()
                || bytes[i - 1] == b'_'
                || (bytes[i - 1] == b'-' && i >= 2 && bytes[i - 2].is_ascii_uppercase()))
        {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_uppercase() {
            i += 1;
        }
        let alpha_len = i - start;
        if !(2..=8).contains(&alpha_len) || i >= bytes.len() || bytes[i] != b'-' {
            continue;
        }
        let dash = i;
        i += 1;
        let digit_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        let digit_len = i - digit_start;
        // 要求 3~4 位数字（如 AGY-003 / OPT-011），过滤 UTF-8、HTTP-1、GPT-5 等非工单标识符
        if !(3..=4).contains(&digit_len) {
            continue;
        }
        // 尾部排除紧邻字母/数字/下划线，以及 `-数字` 连续数字编码（如 SHA-256-512 / UTC-2026-12），
        // 但放行 `OPT-011-refactor` 等带小写分支描述的合法工单。
        if i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric()
                || bytes[i] == b'_'
                || (bytes[i] == b'-'
                    && i + 1 < bytes.len()
                    && (bytes[i + 1].is_ascii_digit() || bytes[i + 1].is_ascii_uppercase())))
        {
            continue;
        }
        let prefix = &text[start..dash];
        if matches!(
            prefix,
            "UTF"
                | "ISO"
                | "SHA"
                | "RFC"
                | "HTTP"
                | "HTTPS"
                | "AES"
                | "RSA"
                | "ERR"
                | "PORT"
                | "TCP"
                | "UDP"
                | "TLS"
                | "SSL"
                | "CPU"
                | "GPU"
                | "RAM"
                | "PNG"
                | "JPG"
                | "JPEG"
                | "SVG"
                | "CSS"
                | "HTML"
                | "JSON"
                | "YAML"
                | "TOML"
                | "SQL"
                | "UTC"
                | "GMT"
        ) {
            continue;
        }
        tickets.insert(format!("{prefix}-{}", &text[digit_start..i]));
    }
    tickets
}

/// 强追问/衔接开头（如“但是当前…”、“上面…”、“这个…”、“对比稿…”），用于阻止同任务追问误触发更新。
pub(super) fn is_strong_followup(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    [
        "但是",
        "不过",
        "另外",
        "同时",
        "还有",
        "那",
        "所以",
        "为什么",
        "不对",
        "不是",
        "没有理解",
        "理解了",
        "关于这个",
        "关于上面",
        "上面",
        "上述",
        "前面",
        "上一轮",
        "这个",
        "这里",
        "图中",
        "对比稿",
        "节点",
        "方案a",
        "方案b",
        "方案 a",
        "方案 b",
        "q1",
        "q2",
        "q3",
        "q4",
        "右侧",
        "左侧",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}
