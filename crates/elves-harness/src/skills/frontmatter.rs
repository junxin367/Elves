//! `SKILL.md` YAML Frontmatter 解析与无损更新（纯函数，零 I/O）。
//!
//! 编辑已有 Skill 的名称、描述或正文时，保留原 YAML Frontmatter 中的其他未知扩展键
//! （例如 `author`、`license`、`allowed-tools`），避免二次保存丢失用户自定义元数据。

/// 从 `SKILL.md` 提取 `(name, description)`，兼容 UTF-8 BOM、CRLF/LF、引号及块标量。
pub(crate) fn parse_skill_frontmatter(text: &str) -> (String, String) {
    let (name, desc, _) = split_skill_md(text);
    (name, desc)
}

/// 将 `SKILL.md` 拆分为 `(name, description, body)`；若无 frontmatter，description 回退为正文首行摘要。
pub(crate) fn split_skill_md(text: &str) -> (String, String, String) {
    let clean = text.trim_start_matches('\u{feff}');
    let normalized = clean.replace("\r\n", "\n");
    let mut name = String::new();
    let mut description = String::new();
    let body: String;

    if let Some((fm_lines, rest)) = extract_frontmatter_block(&normalized) {
        let mut idx = 0;
        while idx < fm_lines.len() {
            let line = fm_lines[idx];
            if line.starts_with(' ') || line.starts_with('\t') || line.trim().is_empty() {
                idx += 1;
                continue;
            }
            if let Some((raw_key, raw_val)) = line.split_once(':') {
                let key = raw_key.trim();
                let val_trimmed = raw_val.trim();
                let (value, next_idx) =
                    if matches!(val_trimmed, "|" | ">" | "|-" | ">-" | "|+" | ">+") {
                        let fold = val_trimmed.starts_with('>');
                        let mut collected = Vec::new();
                        let mut j = idx + 1;
                        while j < fm_lines.len() {
                            let sub = fm_lines[j];
                            if sub.starts_with(' ') || sub.starts_with('\t') {
                                collected.push(sub.trim());
                                j += 1;
                            } else if sub.trim().is_empty() {
                                collected.push("");
                                j += 1;
                            } else {
                                break;
                            }
                        }
                        let joined = if fold {
                            collected
                                .into_iter()
                                .filter(|s| !s.is_empty())
                                .collect::<Vec<_>>()
                                .join(" ")
                        } else {
                            collected.join("\n").trim().to_owned()
                        };
                        (joined, j)
                    } else {
                        (unquote_yaml_scalar(val_trimmed), idx + 1)
                    };
                if key == "name" {
                    name = value;
                } else if key == "description" {
                    description = value;
                }
                idx = next_idx;
            } else {
                idx += 1;
            }
        }
        body = rest.trim_start_matches('\n').to_owned();
    } else {
        body = normalized;
    }

    if description.is_empty() {
        description = fallback_summary_from_body(&body);
    }

    (name.trim().to_owned(), description.trim().to_owned(), body)
}

/// 生成或无损更新 `SKILL.md`：保留原 frontmatter 中除 `name`/`description` 外的其余键。
pub(crate) fn update_skill_md_fields(
    original_md: Option<&str>,
    name: &str,
    description: &str,
    body: &str,
) -> String {
    let mut preserved_extra_lines: Vec<String> = Vec::new();
    let use_crlf = original_md.is_some_and(|t| t.contains("\r\n"));
    if let Some(orig) = original_md {
        let clean = orig.trim_start_matches('\u{feff}').replace("\r\n", "\n");
        if let Some((fm_lines, _)) = extract_frontmatter_block(&clean) {
            let mut idx = 0;
            while idx < fm_lines.len() {
                let line = fm_lines[idx];
                if !line.starts_with(' ')
                    && !line.starts_with('\t')
                    && let Some((raw_key, raw_val)) = line.split_once(':')
                {
                    let key = raw_key.trim();
                    let is_managed = matches!(key, "name" | "description");
                    let val_trimmed = raw_val.trim();
                    let is_block = matches!(val_trimmed, "|" | ">" | "|-" | ">-" | "|+" | ">+");
                    let mut end = idx + 1;
                    if is_block {
                        while end < fm_lines.len() {
                            let sub = fm_lines[end];
                            if sub.starts_with(' ')
                                || sub.starts_with('\t')
                                || sub.trim().is_empty()
                            {
                                end += 1;
                            } else {
                                break;
                            }
                        }
                    } else {
                        while end < fm_lines.len()
                            && (fm_lines[end].starts_with(' ') || fm_lines[end].starts_with('\t'))
                        {
                            end += 1;
                        }
                    }
                    if !is_managed {
                        for item in &fm_lines[idx..end] {
                            preserved_extra_lines.push((*item).to_owned());
                        }
                    }
                    idx = end;
                    continue;
                }
                if !line.trim().is_empty() {
                    preserved_extra_lines.push(line.to_owned());
                }
                idx += 1;
            }
        }
    }

    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("name: {}\n", format_yaml_scalar(name.trim())));
    if !description.trim().is_empty() {
        out.push_str(&format!(
            "description: {}\n",
            format_yaml_scalar(description.trim())
        ));
    }
    for extra in preserved_extra_lines {
        out.push_str(&extra);
        out.push('\n');
    }
    out.push_str("---\n\n");
    let clean_body = body.replace("\r\n", "\n");
    out.push_str(clean_body.trim_start_matches('\n'));
    if !out.ends_with('\n') {
        out.push('\n');
    }
    if use_crlf {
        out.replace('\n', "\r\n")
    } else {
        out
    }
}

fn extract_frontmatter_block(normalized: &str) -> Option<(Vec<&str>, &str)> {
    let rest_after_open = normalized
        .strip_prefix("---\n")
        .or_else(|| normalized.strip_prefix("--- \n"))?;
    let mut offset = 0;
    let mut lines = Vec::new();
    for segment in rest_after_open.split_inclusive('\n') {
        let line = segment.trim_end_matches('\n');
        offset += segment.len();
        if line.trim() == "---" {
            return Some((lines, &rest_after_open[offset..]));
        }
        lines.push(line);
    }
    if rest_after_open.trim_end() == "---" {
        return Some((lines, ""));
    }
    None
}

fn unquote_yaml_scalar(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        let inner = &raw[1..raw.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
        return raw[1..raw.len() - 1].replace("''", "'");
    }
    raw.to_owned()
}

fn format_yaml_scalar(value: &str) -> String {
    let single_line = value.replace('\r', "").replace('\n', " ");
    let needs_quote = single_line.is_empty()
        || single_line.starts_with([
            ' ', '-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"',
            '%', '@', '`',
        ])
        || single_line.ends_with(' ')
        || single_line.contains(": ")
        || single_line.contains(" #")
        || single_line.contains('"')
        || matches!(
            single_line.to_ascii_lowercase().as_str(),
            "true" | "false" | "null" | "yes" | "no" | "~"
        );
    if !needs_quote {
        return single_line;
    }
    let escaped = single_line.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

fn fallback_summary_from_body(body: &str) -> String {
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("```") {
            continue;
        }
        let cleaned = trimmed.trim_start_matches(['-', '*', '>']).trim();
        if !cleaned.is_empty() {
            return cleaned.chars().take(160).collect();
        }
    }
    String::new()
}
