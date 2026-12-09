use super::compact_text;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Focus {
    Current,
    Last,
}

impl Focus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Last => "last",
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(super) struct Candidate {
    pub(super) focus: Focus,
    gutter: usize,
    label: String,
    has_age: bool,
    total: Option<usize>,
}

impl Candidate {
    pub(super) fn has_age(&self) -> bool {
        self.has_age
    }

    pub(super) fn gutter(&self) -> usize {
        self.gutter
    }

    pub(super) fn total(&self) -> Option<usize> {
        self.total
    }

    pub(super) fn label_chars(&self) -> usize {
        self.label.chars().count()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Evidence {
    Matches,
    Different,
    Incomplete,
}

impl Evidence {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Matches => "matches",
            Self::Different => "different",
            Self::Incomplete => "incomplete",
        }
    }
}

/// 终端 `/rewind` 画面与菜单解析的脱敏结构诊断：
/// 仅包含行列号、布尔地标、字符计数与固定枚举，严禁写入消息正文或原始终端文本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PickerScreenDiag {
    pub(super) non_empty_rows: usize,
    pub(super) prompt_bar_rows: usize,
    pub(super) has_bottom_prompt_bar: bool,
    pub(super) is_splash_only: bool,
    pub(super) has_rewind_cmd: bool,
    pub(super) has_statusline_marker: bool,
    pub(super) has_header_anywhere: bool,
    pub(super) has_footer: bool,
    pub(super) has_enter_select: bool,
    pub(super) has_esc_cancel: bool,
    pub(super) has_current_anywhere: bool,
    pub(super) has_selected_current: bool,
    pub(super) has_selected_current_chevron: bool,
    pub(super) has_pagination_bracket: bool,
    pub(super) age_rows: usize,
    pub(super) last_non_empty_row_kind: &'static str,
    pub(super) parse_reject: &'static str,
    pub(super) header_row: Option<usize>,
    pub(super) footer_row: Option<usize>,
    pub(super) prompt_after_footer_row: Option<usize>,
    pub(super) menu_rows: Option<usize>,
    pub(super) menu_chevron_rows: usize,
    pub(super) blank_gap_above_current: Option<usize>,
    pub(super) gutter_cursor_count: Option<usize>,
    pub(super) pagination_range_end: Option<usize>,
    pub(super) pagination_total: Option<usize>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct PickerInspection {
    pub(super) candidate: Option<Candidate>,
    pub(super) diag: PickerScreenDiag,
}

pub(super) struct Target {
    text: String,
    first_line: String,
}

impl Target {
    pub(super) fn new(text: &str) -> Self {
        Self {
            text: compact_text(text),
            first_line: text
                .lines()
                .map(str::trim)
                .find(|s| !s.is_empty())
                .map(compact_text)
                .unwrap_or_default(),
        }
    }

    pub(super) fn text_chars(&self) -> usize {
        self.text.chars().count()
    }

    pub(super) fn first_line_chars(&self) -> usize {
        self.first_line.chars().count()
    }

    #[cfg(test)]
    pub(super) fn compare(&self, candidate: &Candidate) -> Evidence {
        self.compare_detailed(candidate).0
    }

    pub(super) fn compare_detailed(&self, candidate: &Candidate) -> (Evidence, &'static str) {
        let label = candidate.label.as_str();
        if !candidate.has_age {
            return (Evidence::Incomplete, "no_age");
        }
        if self.text.is_empty() {
            // 纯图片没有文字指纹，仍须取得真实候选行，并在上移后核对同一行内容和选中光标。
            return (Evidence::Matches, "empty_target");
        }
        if label.is_empty() {
            return (Evidence::Incomplete, "empty_label");
        }
        if label == self.text {
            return (Evidence::Matches, "exact_text");
        }
        if label == self.first_line {
            return (Evidence::Matches, "exact_first_line");
        }
        if let Some(prefix) = label
            .strip_suffix("...")
            .or_else(|| label.strip_suffix('…'))
        {
            // 原生可只显示首行（含短 /skill），也可折叠多行后截断。不能因前 12 个字相同而忽略后面可见的冲突。
            if self.text.starts_with(prefix) {
                // 短预览须至少包含完整首行（例如 /x）；更长截断至少取 8 个可见字符。
                return if prefix.starts_with(&self.first_line) {
                    (Evidence::Matches, "ellipsis_first_line")
                } else if prefix.chars().count() >= 8 {
                    (Evidence::Matches, "ellipsis_prefix")
                } else {
                    (Evidence::Incomplete, "ellipsis_too_short")
                };
            }
        }
        if self.text.starts_with(label) {
            // 只有半行文字、尚无条目布局或还可能继续补字时，不能据此报告目标不同。
            (Evidence::Incomplete, "partial_prefix")
        } else {
            (Evidence::Different, "text_mismatch")
        }
    }
}

fn is_english_month_abbr(s: &str) -> bool {
    matches!(
        s.to_ascii_lowercase().as_str(),
        "jan"
            | "feb"
            | "mar"
            | "apr"
            | "may"
            | "jun"
            | "jul"
            | "aug"
            | "sep"
            | "oct"
            | "nov"
            | "dec"
    )
}

fn is_valid_day(s: &str) -> bool {
    (1..=2).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_digit())
        && s.parse::<u8>().is_ok_and(|d| (1..=31).contains(&d))
}

/// 识别官方 `/rewind` 面板条目时间：兼容相对时间（`now` / `just now` / `yesterday` / `* ago`）、
/// 跨天/跨月短日期（`Dec 3`、`Nov 26`、`Dec 3, 2025`）及 ISO 日期（`2026-12-03`）。
/// 用户要求（2026-12-09）：修复多日前旧会话因日期格式为 `(Dec 3)` / `(Nov 26)` 导致整页条目拼接与 `no_age` 超时。
fn is_age_or_date_token(age: &str) -> bool {
    let lower = age.to_ascii_lowercase();
    if lower == "now" || lower == "just now" || lower == "yesterday" || lower.ends_with(" ago") {
        return true;
    }
    let parts: Vec<&str> = age.split_ascii_whitespace().collect();
    match parts.as_slice() {
        [month, day] => return is_english_month_abbr(month) && is_valid_day(day),
        [month, day_comma, year] => {
            let Some(day) = day_comma.strip_suffix(',') else {
                return false;
            };
            return is_english_month_abbr(month)
                && is_valid_day(day)
                && year.len() == 4
                && year.bytes().all(|b| b.is_ascii_digit())
                && year
                    .parse::<u16>()
                    .is_ok_and(|y| (1970..=2999).contains(&y));
        }
        _ => {}
    }
    if age.len() == 10 {
        let b = age.as_bytes();
        if b[4] == b'-' && b[7] == b'-' {
            let y = &age[0..4];
            let m = &age[5..7];
            let d = &age[8..10];
            if y.bytes().all(|c| c.is_ascii_digit())
                && m.bytes().all(|c| c.is_ascii_digit())
                && d.bytes().all(|c| c.is_ascii_digit())
                && y.parse::<u16>().is_ok_and(|v| (1970..=2999).contains(&v))
                && m.parse::<u8>().is_ok_and(|v| (1..=12).contains(&v))
                && d.parse::<u8>().is_ok_and(|v| (1..=31).contains(&v))
            {
                return true;
            }
        }
    }
    false
}

/// 判断屏幕某行是否为底部输入区纯水平边框线（允许 ConPTY 插入空白，排除 Markdown 短分隔线与表格线）。
fn is_prompt_bar_row(row: &str) -> bool {
    let mut count = 0usize;
    for ch in row.chars() {
        if ch == '─' {
            count += 1;
        } else if !ch.is_whitespace() {
            return false;
        }
    }
    count >= 16
}

/// 仅检查终端底部最后 5 条非空行内是否已绘出输入区纯横线，
/// 避免长会话流式渲染历史正文中的 Markdown 横线或表格边框提前触发 `/rewind`。
pub(super) fn has_bottom_prompt_bar(screen: &str) -> bool {
    screen
        .lines()
        .filter(|r| !r.trim().is_empty())
        .rev()
        .take(5)
        .any(is_prompt_bar_row)
}

/// 判断当前终端是否仍停留在 `agy` 刚启动时的空白欢迎页（仅 logo/提示 + 空输入框，历史对话尚未流式到达）。
/// 实测大/长会话（3MB–19MB）在首次 `statusLine(idle)` 时仍处于此态，此时立即发送 `/rewind`
/// 会打开 0 条或半载的静态残缺面板且不会自动刷新。
pub(super) fn is_splash_only_screen(screen: &str) -> bool {
    let rows: Vec<_> = screen.lines().collect();
    let Some(last_bar) = rows.iter().rposition(|r| is_prompt_bar_row(r)) else {
        return false;
    };
    let prompt_top = (last_bar.saturating_sub(8)..last_bar)
        .rev()
        .find(|&i| is_prompt_bar_row(rows[i]))
        .unwrap_or(last_bar);
    let above: Vec<_> = rows[..prompt_top]
        .iter()
        .copied()
        .filter(|r| !r.trim().is_empty())
        .collect();
    let has_turn_content = above.iter().any(|r| {
        is_prompt_bar_row(r)
            || r.trim_start()
                .starts_with(['>', '❯', '▸', '○', '●', '⎿'])
    });
    !above.is_empty()
        && above.len() <= 8
        && !has_turn_content
        && above
            .iter()
            .any(|r| compact_text(r).contains("antigravitycli"))
}

/// 判断 `/rewind` 面板是否已真正关闭并回到主输入区：
/// 避免直接依赖全屏扫描的 `has_current_anywhere`（历史消息正文可能包含字面 `(current)`），
/// 同时兼容历史正文恰好包含 `Keyboard: ... enter Select ... esc Cancel` 的极端情况。
pub(super) fn is_picker_closed_to_prompt(diag: &PickerScreenDiag) -> bool {
    (!diag.has_footer || diag.prompt_after_footer_row.is_some()) && diag.has_bottom_prompt_bar
}

// 原生新面板把时间放在下一行，旧面板与单行预览可放在同一行；正文自己的括号不是条目边界。
fn split_age(line: &str) -> (&str, bool) {
    for (i, _) in line.rmatch_indices('(') {
        let Some((age, suffix)) = line[i + 1..].split_once(')') else {
            continue;
        };
        let suffix = suffix.trim_start();
        if !(suffix.is_empty() || suffix.starts_with(['·', '•'])) {
            continue;
        }
        let age = age.trim();
        if is_age_or_date_token(age) {
            return (line[..i].trim_end(), true);
        }
    }
    (line, false)
}

fn trim_blank_end<'a>(mut rows: &'a [&'a str]) -> &'a [&'a str] {
    while rows.last().is_some_and(|row| row.trim().is_empty()) {
        rows = &rows[..rows.len() - 1];
    }
    rows
}

fn is_rewind_cmd_row(row: &str) -> bool {
    let trimmed = row.trim_start();
    if trimmed.starts_with("/rewind") {
        return true;
    }
    trimmed
        .strip_prefix(['>', '❯'])
        .map(str::trim_start)
        .is_some_and(|rest| rest.starts_with("/rewind"))
}

fn classify_row_kind(row: &str) -> &'static str {
    let trimmed = row.trim();
    if trimmed.is_empty() {
        return "empty";
    }
    let compact = compact_text(trimmed);
    if compact.contains("elves-rewind") {
        return "statusline";
    }
    if compact.starts_with("keyboard:")
        && compact.contains("enterselect")
        && compact.contains("esccancel")
    {
        return "footer";
    }
    if compact.contains("────") {
        return "prompt_bar";
    }
    if trimmed.ends_with("(current)") {
        return "current";
    }
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        return "pagination";
    }
    if trimmed.starts_with(['>', '❯']) {
        return "prompt_cursor";
    }
    "other"
}

impl Candidate {
    /// 用户要求：只看实际屏幕中 `(current)` 紧邻的候选，不搜索历史正文、上一条或分页脚注。
    #[cfg(test)]
    pub(super) fn read(screen: &str) -> Option<Self> {
        Self::inspect(screen).candidate
    }

    /// 解析当前屏幕中的候选条目，同时产出脱敏结构诊断以便排查未确认/误判原因。
    pub(super) fn inspect(screen: &str) -> PickerInspection {
        let rows: Vec<_> = screen.lines().collect();
        let mut diag = PickerScreenDiag {
            non_empty_rows: 0,
            prompt_bar_rows: 0,
            has_bottom_prompt_bar: has_bottom_prompt_bar(screen),
            is_splash_only: is_splash_only_screen(screen),
            has_rewind_cmd: false,
            has_statusline_marker: false,
            has_header_anywhere: false,
            has_footer: false,
            has_enter_select: false,
            has_esc_cancel: false,
            has_current_anywhere: false,
            has_selected_current: false,
            has_selected_current_chevron: false,
            has_pagination_bracket: false,
            age_rows: 0,
            last_non_empty_row_kind: "empty",
            parse_reject: "ok",
            header_row: None,
            footer_row: None,
            prompt_after_footer_row: None,
            menu_rows: None,
            menu_chevron_rows: 0,
            blank_gap_above_current: None,
            gutter_cursor_count: None,
            pagination_range_end: None,
            pagination_total: None,
        };
        for row in &rows {
            if row.trim().is_empty() {
                continue;
            }
            diag.non_empty_rows += 1;
            diag.last_non_empty_row_kind = classify_row_kind(row);
            if is_rewind_cmd_row(row) {
                diag.has_rewind_cmd = true;
            }
            if split_age(row).1 {
                diag.age_rows += 1;
            }
            let compact = compact_text(row);
            if compact.contains("────") {
                diag.prompt_bar_rows += 1;
            }
            if compact.contains("elves-rewind") {
                diag.has_statusline_marker = true;
            }
            if compact.contains("rewindconversation") {
                diag.has_header_anywhere = true;
            }
            let trimmed = row.trim();
            if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.contains(" of ") {
                diag.has_pagination_bracket = true;
            }
            if compact.contains("enterselect") {
                diag.has_enter_select = true;
            }
            if compact.contains("esccancel") {
                diag.has_esc_cancel = true;
            }
            if compact.contains("(current)") {
                diag.has_current_anywhere = true;
            }
            if compact.contains(">(current)") {
                diag.has_selected_current = true;
            }
            if compact.contains("❯(current)") {
                diag.has_selected_current_chevron = true;
            }
        }
        let reject = |mut diag: PickerScreenDiag, reason: &'static str| {
            diag.parse_reject = reason;
            PickerInspection {
                candidate: None,
                diag,
            }
        };

        let Some(footer) = rows.iter().rposition(|r| {
            let s = compact_text(r);
            s.starts_with("keyboard:") && s.contains("enterselect") && s.contains("esccancel")
        }) else {
            return reject(diag, "no_footer");
        };
        diag.has_footer = true;
        diag.footer_row = Some(footer);
        // 先行探测底栏下方是否已出现主输入提示符，避免 `no_header` 提前返回时漏填该字段影响 `is_picker_closed_to_prompt`。
        diag.prompt_after_footer_row = rows[footer + 1..]
            .iter()
            .position(|r| r.trim_start().starts_with(['>', '❯']))
            .map(|offset| footer + 1 + offset);

        // 标题和键盘提示可能有不同缩进。恰好名为 Rewind Conversation 的用户条目后面有自己的时间行。
        let Some(header) = (0..footer).rev().find(|&i| {
            compact_text(rows[i]) == "rewindconversation" && {
                let (prefix, has_age) = split_age(rows[i + 1]);
                !has_age || !prefix.trim().is_empty()
            }
        }) else {
            return reject(diag, "no_header");
        };
        diag.header_row = Some(header);

        // 保留官方底部状态栏和边框；其后已经出现主输入提示符时，不能再把旧面板当作当前菜单。
        if diag.prompt_after_footer_row.is_some() {
            return reject(diag, "prompt_after_footer");
        }

        let menu = &rows[header + 1..footer];
        diag.menu_rows = Some(menu.len());
        diag.menu_chevron_rows = menu
            .iter()
            .filter(|r| r.trim_start().starts_with(['❯', '›', '▸']))
            .count();
        let mut items = trim_blank_end(menu);
        let mut total = None;
        if let Some((last, rest)) = items.split_last() {
            let s = last.trim();
            if s.starts_with('[') {
                diag.has_pagination_bracket = true;
                let Some(page) = s.strip_prefix('[').and_then(|v| v.strip_suffix(" items]")) else {
                    return reject(diag, "invalid_pagination_format");
                };
                let Some((range, count)) = page.split_once(" of ") else {
                    return reject(diag, "invalid_pagination_format");
                };
                let Ok(count) = count.parse::<usize>() else {
                    return reject(diag, "invalid_pagination_format");
                };
                let Some(Ok(end)) = range.rsplit(['-', '–']).next().map(str::parse::<usize>) else {
                    return reject(diag, "invalid_pagination_format");
                };
                diag.pagination_range_end = Some(end);
                diag.pagination_total = Some(count);
                // 分页画面只认最后一页；上移和确认前总条数也不能中途变化。
                if count == 0 || end != count {
                    return reject(diag, "pagination_not_last_page");
                }
                total = Some(count);
                items = trim_blank_end(rest);
            }
        }
        let Some((current, entries)) = items.split_last() else {
            return reject(diag, "no_items");
        };
        let Some(prefix) = current.trim_end().strip_suffix("(current)") else {
            return reject(diag, "no_current_row");
        };
        let at_current = match prefix.trim() {
            ">" => true,
            "" => false,
            _ => return reject(diag, "bad_current_prefix"),
        };
        let visible = trim_blank_end(entries);
        let blank_gap = entries.len() - visible.len();
        diag.blank_gap_above_current = Some(blank_gap);
        // 原生条目之间至多一行留白；末条整块尚未绘出时不能跨空槽取上一条。
        if blank_gap > 1 {
            return reject(diag, "blank_gap_above_current");
        }
        let Some((last, earlier)) = visible.split_last() else {
            return reject(diag, "no_entry_above_current");
        };
        let (title, has_age) = split_age(last);
        let (title, earlier) = if has_age && title.trim().is_empty() {
            // 不跨空行寻找候选：时间已画、标题未画时，上一条绝不能代替末条。
            let Some((label, earlier)) = earlier.split_last() else {
                return reject(diag, "age_without_title");
            };
            let (before_age, age_only) = split_age(label);
            if age_only && before_age.trim().is_empty() {
                return reject(diag, "double_age_row");
            }
            (*label, earlier)
        } else {
            (title, earlier)
        };
        // 软换行已由终端模型合并。上一条的时间才是边界，不要把长消息内的空行误切成另一条。
        let first = if title.trim().is_empty() {
            earlier.len()
        } else {
            earlier
                .iter()
                .rposition(|r| split_age(r).1)
                .map_or(0, |i| i + 1)
        };
        let mut lines = earlier[first..]
            .iter()
            .copied()
            .skip_while(|r| r.trim().is_empty())
            .chain(std::iter::once(title));
        let Some(lead) = lines.next() else {
            return reject(diag, "no_lead_line");
        };
        let first_col = lead.len() - lead.trim_start().len();
        let (focus, gutter, label) = if at_current {
            let Some(gutter) = prefix.find('>') else {
                return reject(diag, "missing_current_gutter");
            };
            if !lead.trim().is_empty() && first_col <= gutter {
                return reject(diag, "entry_indent_not_right_of_gutter");
            }
            (Focus::Current, gutter, lead.trim_start())
        } else {
            // 标记必须在条目内容列左边，不能把引用文本自己的 `>` 认成选中光标。
            if first_col >= prefix.len() {
                return reject(diag, "selected_cursor_not_left_of_current");
            }
            let Some(label) = lead.trim_start().strip_prefix('>') else {
                return reject(diag, "selected_missing_cursor");
            };
            if !label.is_empty() && !label.starts_with(char::is_whitespace) {
                return reject(diag, "selected_cursor_no_space");
            }
            (Focus::Last, first_col, label.trim_start())
        };
        // 光标切换可能分两次重绘。两个 `>` 同时留在光标列时，不能认作上移已完成。
        let gutter_cursors = menu
            .iter()
            .filter(|row| {
                row.len() - row.trim_start().len() == gutter
                    && row.trim_start().strip_prefix('>').is_some_and(|rest| {
                        rest.is_empty()
                            || rest == "(current)"
                            || rest.starts_with(char::is_whitespace)
                    })
            })
            .count();
        diag.gutter_cursor_count = Some(gutter_cursors);
        if gutter_cursors != 1 {
            return reject(diag, "cursor_count_not_one");
        }
        let mut label = compact_text(label);
        for line in lines {
            label.push_str(&compact_text(line));
        }
        PickerInspection {
            candidate: Some(Self {
                focus,
                gutter,
                label,
                has_age,
                total,
            }),
            diag,
        }
    }

    pub(super) fn same_entry(&self, other: &Self) -> bool {
        self.gutter == other.gutter && self.label == other.label && self.total == other.total
    }
}
