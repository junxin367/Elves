use super::compact_text;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Focus {
    Current,
    Last,
}

#[derive(Debug, Eq, PartialEq)]
pub(super) struct Candidate {
    pub(super) focus: Focus,
    gutter: usize,
    label: String,
    has_age: bool,
    total: Option<usize>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Evidence {
    Matches,
    Different,
    Incomplete,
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

    pub(super) fn compare(&self, candidate: &Candidate) -> Evidence {
        let label = candidate.label.as_str();
        if !candidate.has_age {
            return Evidence::Incomplete;
        }
        if self.text.is_empty() {
            // 纯图片没有文字指纹，仍须取得真实候选行，并在上移后核对同一行内容和选中光标。
            return Evidence::Matches;
        }
        if label.is_empty() {
            return Evidence::Incomplete;
        }
        if label == self.text || label == self.first_line {
            return Evidence::Matches;
        }
        if let Some(prefix) = label
            .strip_suffix("...")
            .or_else(|| label.strip_suffix('…'))
        {
            // 原生可只显示首行（含短 /skill），也可折叠多行后截断。不能因前 12 个字相同而忽略后面可见的冲突。
            if self.text.starts_with(prefix) {
                // 短预览须至少包含完整首行（例如 /x）；更长截断至少取 8 个可见字符。
                return if prefix.starts_with(&self.first_line) || prefix.chars().count() >= 8 {
                    Evidence::Matches
                } else {
                    Evidence::Incomplete
                };
            }
        }
        if self.text.starts_with(label) {
            // 只有半行文字、尚无条目布局或还可能继续补字时，不能据此报告目标不同。
            Evidence::Incomplete
        } else {
            Evidence::Different
        }
    }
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
        if age == "now" || age == "just now" || age.ends_with(" ago") {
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

impl Candidate {
    /// 用户要求：只看实际屏幕中 `(current)` 紧邻的候选，不搜索历史正文、上一条或分页脚注。
    pub(super) fn read(screen: &str) -> Option<Self> {
        let rows: Vec<_> = screen.lines().collect();
        let footer = rows.iter().rposition(|r| {
            let s = compact_text(r);
            s.starts_with("keyboard:") && s.contains("enterselect") && s.contains("esccancel")
        })?;
        // 标题和键盘提示可能有不同缩进。恰好名为 Rewind Conversation 的用户条目后面有自己的时间行。
        let header = (0..footer).rev().find(|&i| {
            compact_text(rows[i]) == "rewindconversation" && {
                let (prefix, has_age) = split_age(rows[i + 1]);
                !has_age || !prefix.trim().is_empty()
            }
        })?;
        // 保留官方底部状态栏和边框；其后已经出现主输入提示符时，不能再把旧面板当作当前菜单。
        if rows[footer + 1..]
            .iter()
            .any(|r| r.trim_start().starts_with(['>', '❯']))
        {
            return None;
        }
        let menu = &rows[header + 1..footer];
        let mut items = trim_blank_end(menu);
        let mut total = None;
        if let Some((last, rest)) = items.split_last() {
            let s = last.trim();
            if s.starts_with('[') {
                let page = s.strip_prefix('[')?.strip_suffix(" items]")?;
                let (range, count) = page.split_once(" of ")?;
                let count: usize = count.parse().ok()?;
                let end: usize = range.rsplit(['-', '–']).next()?.parse().ok()?;
                // 分页画面只认最后一页；上移和确认前总条数也不能中途变化。
                if count == 0 || end != count {
                    return None;
                }
                total = Some(count);
                items = trim_blank_end(rest);
            }
        }
        let (current, entries) = items.split_last()?;
        let prefix = current.trim_end().strip_suffix("(current)")?;
        let at_current = match prefix.trim() {
            ">" => true,
            "" => false,
            _ => return None,
        };
        let visible = trim_blank_end(entries);
        // 原生条目之间至多一行留白；末条整块尚未绘出时不能跨空槽取上一条。
        if entries.len() - visible.len() > 1 {
            return None;
        }
        let (last, earlier) = visible.split_last()?;
        let (title, has_age) = split_age(last);
        let (title, earlier) = if has_age && title.trim().is_empty() {
            // 不跨空行寻找候选：时间已画、标题未画时，上一条绝不能代替末条。
            let (label, earlier) = earlier.split_last()?;
            let (before_age, age_only) = split_age(label);
            if age_only && before_age.trim().is_empty() {
                return None;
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
        let lead = lines.next()?;
        let first_col = lead.len() - lead.trim_start().len();
        let (focus, gutter, label) = if at_current {
            let gutter = prefix.find('>')?;
            if !lead.trim().is_empty() && first_col <= gutter {
                return None;
            }
            (Focus::Current, gutter, lead.trim_start())
        } else {
            // 标记必须在条目内容列左边，不能把引用文本自己的 `>` 认成选中光标。
            if first_col >= prefix.len() {
                return None;
            }
            let label = lead.trim_start().strip_prefix('>')?;
            if !label.is_empty() && !label.starts_with(char::is_whitespace) {
                return None;
            }
            (Focus::Last, first_col, label.trim_start())
        };
        // 光标切换可能分两次重绘。两个 `>` 同时留在光标列时，不能认作上移已完成。
        if menu
            .iter()
            .filter(|row| {
                row.len() - row.trim_start().len() == gutter
                    && row.trim_start().strip_prefix('>').is_some_and(|rest| {
                        rest.is_empty()
                            || rest == "(current)"
                            || rest.starts_with(char::is_whitespace)
                    })
            })
            .count()
            != 1
        {
            return None;
        }
        let mut label = compact_text(label);
        for line in lines {
            label.push_str(&compact_text(line));
        }
        Some(Self {
            focus,
            gutter,
            label,
            has_age,
            total,
        })
    }

    pub(super) fn same_entry(&self, other: &Self) -> bool {
        self.gutter == other.gutter && self.label == other.label && self.total == other.total
    }
}
