//! `< 8.8 KB` 结构化行号输出蒸馏与溢出落盘（Spill File）管理。
//!
//! 设计依据：
//! 1. Antigravity 等宿主在单次工具输出超过 `10 KB` 时会触发整块外溢截断，导致模型丢失中段关键报错并额外多花
//!    2~4 轮工具调用去盲翻临时日志；
//! 2. 当单次输出超过 [`MAX_INLINE_BYTES`]（8,800 字节）或 [`MAX_INLINE_LINES`]（200 行）时，本模块先将完整原始输出
//!    持久化至 `%TEMP%/elves-cmd-spill/out-<uuid>.txt`（滚动保留最近 64 份防磁盘膨胀），再输出带精确行号的
//!    「首部 + 中段关键报错/诊断锚点 + 尾部 + `slice` 精确按行读取指引」，严格将内联响应控制在 `< 8.8 KB`！

use std::path::{Path, PathBuf};

use uuid::Uuid;

/// 内联输出硬上限（8,800 字节），为 JSON/MCP 包装留出安全余量，严格低于 Antigravity 10 KB 内联阈值。
pub const MAX_INLINE_BYTES: usize = 8_800;
pub const MAX_INLINE_LINES: usize = 200;

const HEAD_KEEP_LINES: usize = 45;
const ANCHOR_KEEP_LINES: usize = 28;
const TAIL_KEEP_LINES: usize = 35;
const MAX_LINE_DISPLAY_CHARS: usize = 220;
const MAX_RETAINED_SPILL_FILES: usize = 64;

#[derive(Debug, Clone)]
pub struct DistilledOutput {
    pub text: String,
    pub truncated: bool,
    pub total_bytes: usize,
    pub total_lines: usize,
    pub spill_path: Option<PathBuf>,
}

pub fn spill_dir() -> PathBuf {
    std::env::temp_dir().join("elves-cmd-spill")
}

fn is_diagnostic_anchor_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("failed")
        || lower.contains("panicked")
        || lower.contains("traceback")
        || lower.contains("exception")
        || lower.contains("warning:")
        || line.contains("-->")
        || line.contains("FAIL")
}

fn clip_single_line(line: &str) -> String {
    let clean = line.trim_end_matches('\r');
    let mut chars = clean.chars();
    let head: String = chars.by_ref().take(MAX_LINE_DISPLAY_CHARS).collect();
    if chars.next().is_some() {
        format!("{head} …")
    } else {
        head
    }
}

fn write_spill_file(raw: &str) -> Option<PathBuf> {
    let dir = spill_dir();
    std::fs::create_dir_all(&dir).ok()?;
    prune_old_spill_files(&dir);
    let path = dir.join(format!("out-{}.txt", Uuid::new_v4().simple()));
    std::fs::write(&path, raw.as_bytes()).ok()?;
    Some(path)
}

fn prune_old_spill_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((mtime, e.path()))
        })
        .collect();
    if files.len() <= MAX_RETAINED_SPILL_FILES {
        return;
    }
    files.sort_by_key(|(mtime, _)| *mtime);
    let remove_count = files.len().saturating_sub(MAX_RETAINED_SPILL_FILES);
    for (_, old_path) in files.into_iter().take(remove_count) {
        let _ = std::fs::remove_file(old_path);
    }
}

/// 对输出文本执行结构化行号蒸馏：未超阈值时零改动原样返回；超阈值时落盘完整输出并生成 `< 8.8 KB` 摘要。
pub fn distill_output(raw: &str, disable_distill: bool) -> DistilledOutput {
    let total_bytes = raw.len();
    let lines: Vec<&str> = raw.lines().collect();
    let total_lines = lines.len();

    if disable_distill || (total_bytes <= MAX_INLINE_BYTES && total_lines <= MAX_INLINE_LINES) {
        return DistilledOutput {
            text: raw.to_owned(),
            truncated: false,
            total_bytes,
            total_lines,
            spill_path: None,
        };
    }

    let spill_path = write_spill_file(raw);
    let footer = match spill_path {
        Some(ref p) => format!(
            "\n[elves-cmd 已蒸馏输出：共 {total_lines} 行 / {total_bytes} 字节；完整日志已保存至 {}，可用 `slice {}:起始行-结束行` 精确按行读取]",
            p.display(),
            p.display()
        ),
        None => format!("\n[elves-cmd 已蒸馏输出：共 {total_lines} 行 / {total_bytes} 字节]"),
    };

    let budget = MAX_INLINE_BYTES.saturating_sub(footer.len() + 128);
    let mut out = String::with_capacity(MAX_INLINE_BYTES);

    // 1. 当行数极少但单行超长（如压缩后的单行巨型 JSON / webpack bundle）时，直接安全按 UTF-8 字符边界截取首尾。
    if total_lines <= HEAD_KEEP_LINES + TAIL_KEEP_LINES {
        for (idx, line) in lines.iter().enumerate() {
            let formatted = format!("L{:04}: {}\n", idx + 1, clip_single_line(line));
            if out.len() + formatted.len() > budget {
                out.push_str("... [超长内容已折叠] ...\n");
                break;
            }
            out.push_str(&formatted);
        }
        out.push_str(&footer);
        return DistilledOutput {
            text: out,
            truncated: true,
            total_bytes,
            total_lines,
            spill_path,
        };
    }

    // 2. 多行输出：保留首部 + 中段关键报错锚点 + 尾部
    let head_end = HEAD_KEEP_LINES.min(total_lines);
    let tail_start = total_lines.saturating_sub(TAIL_KEEP_LINES).max(head_end);

    for (idx, line) in lines[..head_end].iter().enumerate() {
        let formatted = format!("L{:04}: {}\n", idx + 1, clip_single_line(line));
        if out.len() + formatted.len() <= budget / 2 {
            out.push_str(&formatted);
        }
    }

    let mut anchors = Vec::new();
    for (offset, line) in lines[head_end..tail_start].iter().enumerate() {
        if is_diagnostic_anchor_line(line) {
            anchors.push((head_end + offset + 1, *line));
            if anchors.len() >= ANCHOR_KEEP_LINES {
                break;
            }
        }
    }

    let omitted = tail_start.saturating_sub(head_end);
    out.push_str(&format!(
        "... [中段省略 {omitted} 行（L{:04}..L{:04}），提取关键诊断锚点 {} 条] ...\n",
        head_end + 1,
        tail_start,
        anchors.len()
    ));

    for (line_no, line) in anchors {
        let formatted = format!("L{line_no:04}: {}\n", clip_single_line(line));
        if out.len() + formatted.len() <= (budget * 3) / 4 {
            out.push_str(&formatted);
        }
    }

    if tail_start < total_lines {
        out.push_str("--- [尾部输出] ---\n");
        for (offset, line) in lines[tail_start..].iter().enumerate() {
            let line_no = tail_start + offset + 1;
            let formatted = format!("L{line_no:04}: {}\n", clip_single_line(line));
            if out.len() + formatted.len() <= budget {
                out.push_str(&formatted);
            }
        }
    }

    out.push_str(&footer);
    DistilledOutput {
        text: out,
        truncated: true,
        total_bytes,
        total_lines,
        spill_path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_output_passes_through_while_large_output_stays_under_8800_bytes_with_anchors_and_spill()
     {
        let small = "hello\nworld\n";
        let d_small = distill_output(small, false);
        assert!(!d_small.truncated);
        assert_eq!(d_small.text, small);
        assert!(d_small.spill_path.is_none());

        let mut big = String::new();
        for i in 1..=600 {
            if i == 250 {
                big.push_str("error[E0425]: cannot find value `missing_symbol` in this scope\n");
            } else {
                big.push_str(&format!(
                    "normal build log line number {i} with padding text\n"
                ));
            }
        }
        let d_big = distill_output(&big, false);
        assert!(d_big.truncated);
        assert!(
            d_big.text.len() <= MAX_INLINE_BYTES,
            "蒸馏后字节数 {} 必须严格 <= {}",
            d_big.text.len(),
            MAX_INLINE_BYTES
        );
        assert!(
            d_big
                .text
                .contains("L0250: error[E0425]: cannot find value `missing_symbol`")
        );
        assert!(d_big.text.contains("L0001: normal build log line number 1"));
        assert!(
            d_big
                .text
                .contains("L0600: normal build log line number 600")
        );
        let spill = d_big.spill_path.expect("必须落盘完整输出到 spill 文件");
        let saved = std::fs::read_to_string(&spill).expect("读取 spill 文件");
        assert_eq!(saved.len(), big.len());
        let _ = std::fs::remove_file(spill);
    }
}
