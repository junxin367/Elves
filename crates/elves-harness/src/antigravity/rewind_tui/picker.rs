use super::compact_text;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Focus {
    Current,
    Last,
}

impl Focus {
    #[cfg(test)]
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Last => "last",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum FocusedSlot {
    Current,
    Entry(usize),
}

impl FocusedSlot {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::Entry(_) => "entry",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PageEntry {
    /// 菜单从上到下的 0-based 位置（最旧可见条目为 0，紧邻 `(current)` 的末条为 `entries.len() - 1`）。
    pub(super) index: usize,
    /// 距离 `(current)` 的 1-based 倒序位置（紧邻 `(current)` 的末条为 1）。
    pub(super) offset_from_current: usize,
    pub(super) gutter: usize,
    pub(super) label: String,
    pub(super) has_age: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PageSnapshot {
    pub(super) entries: Vec<PageEntry>,
    pub(super) focused: FocusedSlot,
    pub(super) gutter: usize,
    pub(super) total: Option<usize>,
    pub(super) range_start: Option<usize>,
    pub(super) range_end: Option<usize>,
}

impl PageSnapshot {
    pub(super) fn same_layout(&self, other: &Self) -> bool {
        self.gutter == other.gutter
            && self.total == other.total
            && self.entries.len() == other.entries.len()
            && self
                .entries
                .iter()
                .zip(&other.entries)
                .all(|(a, b)| a.label == b.label && a.has_age == b.has_age)
    }

    pub(super) fn resolve_target(&self, spec: &TargetSpec) -> TargetResolution {
        let mut matched: Vec<usize> = Vec::new();
        let mut saw_incomplete = false;
        for entry in &self.entries {
            let (evidence, _) = spec
                .target
                .compare_detailed_fields(&entry.label, entry.has_age);
            match evidence {
                Evidence::Matches => matched.push(entry.index),
                Evidence::Incomplete => saw_incomplete = true,
                Evidence::Different => {}
            }
        }
        let has_older_off_page = self.range_start.is_some_and(|start| start > 1);
        #[derive(Clone, Copy, Eq, PartialEq)]
        enum SideAnchor {
            Matched,
            BoundaryMatched,
            OffPage,
            Incomplete,
            Conflict,
        }
        let check_older = |entry_idx: usize| -> SideAnchor {
            match (&spec.older_neighbor, entry_idx.checked_sub(1)) {
                (Some(older), Some(prev_idx)) => {
                    let prev = &self.entries[prev_idx];
                    match older.compare_detailed_fields(&prev.label, prev.has_age).0 {
                        Evidence::Matches => SideAnchor::Matched,
                        Evidence::Incomplete => SideAnchor::Incomplete,
                        Evidence::Different => SideAnchor::Conflict,
                    }
                }
                (Some(_), None) => {
                    if has_older_off_page {
                        SideAnchor::OffPage
                    } else {
                        SideAnchor::Conflict
                    }
                }
                (None, None) if !has_older_off_page => SideAnchor::BoundaryMatched,
                (None, _) => SideAnchor::Conflict,
            }
        };
        let check_newer = |entry_idx: usize| -> SideAnchor {
            match (&spec.newer_neighbor, self.entries.get(entry_idx + 1)) {
                (Some(newer), Some(next)) => {
                    match newer.compare_detailed_fields(&next.label, next.has_age).0 {
                        Evidence::Matches => SideAnchor::Matched,
                        Evidence::Incomplete => SideAnchor::Incomplete,
                        Evidence::Different => SideAnchor::Conflict,
                    }
                }
                // `PageSnapshot` 恒为最后一页且末尾紧邻 `> (current)`，不存在“翻出页尾”的后邻：
                // 预期有后邻却落在末条紧邻 `> (current)`（AGY-017），或预期为末条（后邻应为 `> (current)`）
                // 却在面板后方存在其他条目，均属硬边界冲突；预期后邻为 `> (current)` 且实际紧邻末尾时记为边界命中。
                (Some(_), None) => SideAnchor::Conflict,
                (None, None) => SideAnchor::BoundaryMatched,
                (None, _) => SideAnchor::Conflict,
            }
        };
        let has_expected_offset = |entry_idx: usize| -> bool {
            self.entries[entry_idx].offset_from_current == spec.expected_offset
        };
        // 偏移一致时，若未声明某侧邻域（例如局部历史/单测仅传 `None`），不把未声明侧视为冲突，
        // 仅校验显式声明的邻域是否冲突。
        let has_declared_conflict = |entry_idx: usize| -> bool {
            let older_bad =
                spec.older_neighbor.is_some() && check_older(entry_idx) == SideAnchor::Conflict;
            let newer_bad =
                spec.newer_neighbor.is_some() && check_newer(entry_idx) == SideAnchor::Conflict;
            older_bad || newer_bad
        };
        let has_declared_incomplete = |entry_idx: usize| -> bool {
            let older_inc =
                spec.older_neighbor.is_some() && check_older(entry_idx) == SideAnchor::Incomplete;
            let newer_inc =
                spec.newer_neighbor.is_some() && check_newer(entry_idx) == SideAnchor::Incomplete;
            older_inc || newer_inc
        };
        // 用户要求（2026-12-22 & AGY-017）：当 `!has_expected_offset(idx)` 时不得仅凭单侧匹配盲目放行；
        // 必须两端均无冲突且满足其一：
        // 1) 后邻可见文本命中，且前邻命中/确为未分页首条/确已翻出分页页顶；
        // 2) 目标预期为末条且已核实紧邻 `> (current)`（`BoundaryMatched`），且前邻文本明确命中（`Matched`）。
        let drift_strict_anchors = |entry_idx: usize| -> (bool, bool) {
            let older = check_older(entry_idx);
            let newer = check_newer(entry_idx);
            if older == SideAnchor::Conflict || newer == SideAnchor::Conflict {
                return (false, false);
            }
            if older == SideAnchor::Incomplete || newer == SideAnchor::Incomplete {
                return (false, true);
            }
            let anchored = (newer == SideAnchor::Matched
                && matches!(
                    older,
                    SideAnchor::Matched | SideAnchor::BoundaryMatched | SideAnchor::OffPage
                ))
                || (newer == SideAnchor::BoundaryMatched && older == SideAnchor::Matched);
            (anchored, false)
        };

        if matched.is_empty() {
            if saw_incomplete {
                return TargetResolution::Incomplete("partial_entry");
            }
            if spec.expected_offset > self.entries.len() {
                return TargetResolution::Mismatch("target_not_on_last_page");
            }
            return TargetResolution::Mismatch("text_mismatch");
        }
        if matched.len() == 1 {
            let idx = matched[0];
            if has_expected_offset(idx) {
                return if has_declared_conflict(idx) {
                    TargetResolution::Mismatch("neighbor_mismatch")
                } else if has_declared_incomplete(idx) {
                    TargetResolution::Incomplete("partial_entry")
                } else {
                    TargetResolution::Resolved(idx)
                };
            }
            let (anchored, incomplete) = drift_strict_anchors(idx);
            return if anchored {
                TargetResolution::Resolved(idx)
            } else if incomplete {
                TargetResolution::Incomplete("partial_entry")
            } else {
                TargetResolution::Mismatch("offset_or_neighbor_mismatch")
            };
        }
        // 多条同文候选（如连续两条“继续”）：偏移一致者需显式邻域无冲突且至少一侧命中，
        // 偏移失配者必须满足与单候选同等的严格双侧边界锚定，仍不唯一时拒绝猜测。
        let neighbor_ok: Vec<usize> = matched
            .iter()
            .copied()
            .filter(|&idx| {
                if has_expected_offset(idx) {
                    !has_declared_conflict(idx)
                        && (check_older(idx) == SideAnchor::Matched
                            || check_newer(idx) == SideAnchor::Matched)
                } else {
                    drift_strict_anchors(idx).0
                }
            })
            .collect();
        if neighbor_ok.len() == 1 {
            return TargetResolution::Resolved(neighbor_ok[0]);
        }
        let offset_ok: Vec<usize> = matched
            .iter()
            .copied()
            .filter(|&idx| has_expected_offset(idx) && !has_declared_conflict(idx))
            .collect();
        if offset_ok.len() == 1 {
            return TargetResolution::Resolved(offset_ok[0]);
        }
        TargetResolution::Ambiguous("duplicate_target_text")
    }

    pub(super) fn inspect(screen: &str) -> PageInspection {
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
            PageInspection { page: None, diag }
        };

        let Some(footer) = rows.iter().rposition(|r| {
            let s = compact_text(r);
            s.starts_with("keyboard:") && s.contains("enterselect") && s.contains("esccancel")
        }) else {
            return reject(diag, "no_footer");
        };
        diag.has_footer = true;
        diag.footer_row = Some(footer);
        diag.prompt_after_footer_row = rows[footer + 1..]
            .iter()
            .position(|r| r.trim_start().starts_with(['>', '❯']))
            .map(|offset| footer + 1 + offset);

        let Some(header) = (0..footer).rev().find(|&i| {
            compact_text(rows[i]) == "rewindconversation" && {
                let (prefix, has_age) = split_age(rows[i + 1]);
                !has_age || !prefix.trim().is_empty()
            }
        }) else {
            return reject(diag, "no_header");
        };
        diag.header_row = Some(header);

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
        let mut range_start = None;
        let mut range_end = None;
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
                let mut bounds = range.rsplit(['-', '–']);
                let Some(Ok(end)) = bounds.next().map(str::parse::<usize>) else {
                    return reject(diag, "invalid_pagination_format");
                };
                let start = bounds
                    .next()
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(end);
                diag.pagination_range_end = Some(end);
                diag.pagination_total = Some(count);
                // 分页画面只认最后一页；不盲目翻页，防止跳页引起状态失配。
                if count == 0 || end != count {
                    return reject(diag, "pagination_not_last_page");
                }
                total = Some(count);
                range_start = Some(start);
                range_end = Some(end);
                items = trim_blank_end(rest);
            }
        }
        let Some((current, entries_slice)) = items.split_last() else {
            return reject(diag, "no_items");
        };
        let Some(current_prefix) = current.trim_end().strip_suffix("(current)") else {
            return reject(diag, "no_current_row");
        };
        let at_current = match current_prefix.trim() {
            ">" => true,
            "" => false,
            _ => return reject(diag, "bad_current_prefix"),
        };
        let visible = trim_blank_end(entries_slice);
        let blank_gap = entries_slice.len() - visible.len();
        diag.blank_gap_above_current = Some(blank_gap);
        if blank_gap > 1 {
            return reject(diag, "blank_gap_above_current");
        }
        if visible.is_empty() {
            return reject(diag, "no_entry_above_current");
        }

        // 自底向上逐块切分当前页全部可见条目，保持与旧版 `Candidate::inspect` 完全一致的边界判定。
        let mut cursor_slice = visible;
        let mut parsed_rev: Vec<(usize, String, bool, bool)> = Vec::new();
        while !cursor_slice.is_empty() {
            let trimmed = trim_blank_end(cursor_slice);
            if trimmed.is_empty() {
                break;
            }
            let Some((last, earlier)) = trimmed.split_last() else {
                break;
            };
            let (title, has_age) = split_age(last);
            let (title, earlier) = if has_age && title.trim().is_empty() {
                let Some((label, earlier)) = earlier.split_last() else {
                    if parsed_rev.is_empty() {
                        return reject(diag, "age_without_title");
                    }
                    break;
                };
                let (before_age, age_only) = split_age(label);
                if age_only && before_age.trim().is_empty() {
                    if parsed_rev.is_empty() {
                        return reject(diag, "double_age_row");
                    }
                    break;
                }
                (*label, earlier)
            } else {
                (title, earlier)
            };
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
                if parsed_rev.is_empty() {
                    return reject(diag, "no_lead_line");
                }
                break;
            };
            let first_col = lead.len() - lead.trim_start().len();
            let (is_selected, raw_label) = if !at_current && first_col < current_prefix.len() {
                if let Some(after_cursor) = lead.trim_start().strip_prefix('>') {
                    if after_cursor.is_empty() || after_cursor.starts_with(char::is_whitespace) {
                        (true, after_cursor.trim_start())
                    } else {
                        (false, lead.trim_start())
                    }
                } else {
                    (false, lead.trim_start())
                }
            } else {
                (false, lead.trim_start())
            };
            let mut label = compact_text(raw_label);
            for line in lines {
                label.push_str(&compact_text(line));
            }
            parsed_rev.push((first_col, label, has_age, is_selected));
            cursor_slice = &earlier[..first];
        }

        if parsed_rev.is_empty() {
            return reject(diag, "no_lead_line");
        }
        let (focused, gutter) = if at_current {
            let Some(gutter) = current_prefix.find('>') else {
                return reject(diag, "missing_current_gutter");
            };
            let (last_col, ref last_label, _, _) = parsed_rev[0];
            if !last_label.is_empty() && last_col <= gutter {
                return reject(diag, "entry_indent_not_right_of_gutter");
            }
            (FocusedSlot::Current, gutter)
        } else {
            let selected_positions: Vec<usize> = parsed_rev
                .iter()
                .enumerate()
                .filter_map(|(rev_idx, (_, _, _, sel))| sel.then_some(rev_idx))
                .collect();
            if selected_positions.len() != 1 {
                // 保持与旧解析器一致的拒绝原因，便于现有诊断与测试对齐。
                let (last_col, _, _, _) = parsed_rev[0];
                if selected_positions.is_empty() {
                    if last_col >= current_prefix.len() {
                        return reject(diag, "selected_cursor_not_left_of_current");
                    }
                    return reject(diag, "selected_missing_cursor");
                }
                return reject(diag, "cursor_count_not_one");
            }
            let rev_idx = selected_positions[0];
            let entry_idx = parsed_rev.len() - 1 - rev_idx;
            (FocusedSlot::Entry(entry_idx), parsed_rev[rev_idx].0)
        };

        // 光标切换可能分两次重绘：全菜单光标列必须恰好只有 1 个 `>`，否则视为中间帧拒绝。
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

        let count = parsed_rev.len();
        let entries = parsed_rev
            .into_iter()
            .rev()
            .enumerate()
            .map(|(index, (col, label, has_age, _))| PageEntry {
                index,
                offset_from_current: count - index,
                gutter: if matches!(focused, FocusedSlot::Entry(sel) if sel == index) {
                    col
                } else {
                    gutter
                },
                label,
                has_age,
            })
            .collect();

        PageInspection {
            page: Some(PageSnapshot {
                entries,
                focused,
                gutter,
                total,
                range_start,
                range_end,
            }),
            diag,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct PageInspection {
    pub(super) page: Option<PageSnapshot>,
    pub(super) diag: PickerScreenDiag,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TargetResolution {
    Resolved(usize),
    Mismatch(&'static str),
    Incomplete(&'static str),
    Ambiguous(&'static str),
}

impl TargetResolution {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Resolved(_) => "resolved",
            Self::Mismatch(detail) | Self::Incomplete(detail) | Self::Ambiguous(detail) => detail,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum NavigationAction {
    Confirm,
    MoveUp(usize),
    MoveDown(usize),
}

/// 闭环导航决策：根据当前真实聚焦位置与目标下标计算下一步按键，
/// 首轮允许批量上移（减少多条编辑延迟），纠偏阶段按偏差反向移动，第 2 轮起退回单步防止按键连发震荡。
pub(super) fn plan_navigation_step(
    focused: FocusedSlot,
    entries_len: usize,
    target_idx: usize,
    correction_round: u8,
) -> NavigationAction {
    let cur_pos = match focused {
        FocusedSlot::Current => entries_len,
        FocusedSlot::Entry(idx) => idx,
    };
    if cur_pos == target_idx {
        return NavigationAction::Confirm;
    }
    if cur_pos > target_idx {
        let delta = cur_pos - target_idx;
        let step = if correction_round >= 2 { 1 } else { delta };
        NavigationAction::MoveUp(step)
    } else {
        let delta = target_idx - cur_pos;
        let step = if correction_round >= 2 { 1 } else { delta };
        NavigationAction::MoveDown(step)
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
    #[cfg(test)]
    pub(super) fn has_age(&self) -> bool {
        self.has_age
    }

    #[cfg(test)]
    pub(super) fn gutter(&self) -> usize {
        self.gutter
    }

    #[cfg(test)]
    pub(super) fn total(&self) -> Option<usize> {
        self.total
    }

    #[cfg(test)]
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

#[derive(Clone, Debug)]
pub(in crate::antigravity) struct Target {
    text: String,
    first_line: String,
}

#[derive(Clone, Debug)]
pub(in crate::antigravity) struct TargetSpec {
    #[cfg(test)]
    raw_text: String,
    pub(super) target: Target,
    /// 距离 `(current)` 的 1-based 倒序预期位置（末条为 1）。
    pub(in crate::antigravity) expected_offset: usize,
    pub(in crate::antigravity) older_neighbor: Option<Target>,
    pub(in crate::antigravity) newer_neighbor: Option<Target>,
}

impl TargetSpec {
    pub(in crate::antigravity) fn new(
        expected_text: &str,
        expected_offset: usize,
        older_neighbor: Option<&str>,
        newer_neighbor: Option<&str>,
    ) -> Self {
        Self {
            #[cfg(test)]
            raw_text: expected_text.to_owned(),
            target: Target::new(expected_text),
            expected_offset: expected_offset.max(1),
            older_neighbor: older_neighbor.map(Target::new),
            newer_neighbor: newer_neighbor.map(Target::new),
        }
    }

    #[cfg(test)]
    pub(in crate::antigravity) fn raw_text(&self) -> &str {
        &self.raw_text
    }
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

    #[cfg(test)]
    pub(super) fn compare_detailed(&self, candidate: &Candidate) -> (Evidence, &'static str) {
        self.compare_detailed_fields(&candidate.label, candidate.has_age)
    }

    pub(super) fn compare_detailed_fields(
        &self,
        label: &str,
        has_age: bool,
    ) -> (Evidence, &'static str) {
        if !has_age {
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
        is_prompt_bar_row(r) || r.trim_start().starts_with(['>', '❯', '▸', '○', '●', '⎿'])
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

    /// 解析当前屏幕中的候选条目，复用 `PageSnapshot::inspect` 保持单源解析口径。
    pub(super) fn inspect(screen: &str) -> PickerInspection {
        let PageInspection { page, diag } = PageSnapshot::inspect(screen);
        let candidate = page.and_then(|page| {
            let last = page.entries.last()?;
            let focus = match page.focused {
                FocusedSlot::Current => Focus::Current,
                FocusedSlot::Entry(idx) if idx + 1 == page.entries.len() => Focus::Last,
                FocusedSlot::Entry(_) => return None,
            };
            Some(Self {
                focus,
                gutter: page.gutter,
                label: last.label.clone(),
                has_age: last.has_age,
                total: page.total,
            })
        });
        PickerInspection { candidate, diag }
    }

    #[cfg(test)]
    pub(super) fn same_entry(&self, other: &Self) -> bool {
        self.gutter == other.gutter && self.label == other.label && self.total == other.total
    }
}
