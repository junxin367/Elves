//! 避免引用里的 `@` 写法被 Claude CLI 当成用户写的。
//!
//! CLI 会解析消息的最后一段文字：`@文件`、`@目录` 附带内容，`@agent-名称` 让模型去调用子代理（`claude 2.1.337` 实测）。
//! 引用和提问能分开时各发一段，引用原样不动，见 `claude_sdk/peer.rs` 的 `message_blocks`；
//! 分不开的（夹在提问里的短引用、跟在 `/技能` 后面的引用、没有提问的引用）才在这里套上反引号。

use std::{collections::HashSet, ops::Range, path::Path};

use crate::quote_refs::validate_workspace_relative_path;

/// 引用里会生效的 `@` 写法，含 `@` 本身。
#[derive(Default)]
pub(crate) struct QuotedMentions(HashSet<String>);

impl QuotedMentions {
    /// 只收真会生效的写法，否则引用代码里的 `@Override`、`@param` 也会被改。要读磁盘，须在阻塞线程里调用。
    pub(crate) fn find(texts: &[String], cwd: Option<&Path>) -> Self {
        Self(
            texts
                .iter()
                .flat_map(|text| mention_ranges(text).map(|range| &text[range]))
                .filter(|mention| takes_effect(&mention[1..], cwd))
                .map(str::to_owned)
                .collect(),
        )
    }

    /// 给会生效的写法套上反引号，CLI 就只当成普通文字；没有时返回 `None`，原文不用改。
    pub(crate) fn escape(&self, text: &str) -> Option<String> {
        let mut escaped = String::new();
        let mut copied = 0;
        for range in mention_ranges(text).filter(|range| self.0.contains(&text[range.clone()])) {
            escaped.push_str(&text[copied..range.start]);
            escaped.push('`');
            escaped.push_str(&text[range.clone()]);
            escaped.push('`');
            copied = range.end;
        }
        (copied > 0).then(|| {
            escaped.push_str(&text[copied..]);
            escaped
        })
    }
}

/// 按 CLI 的规则切出 `@` 写法：`@` 前面是开头、空白或 `。、？！`；`@"…"` 取到右引号，其余取到空白，再去掉末尾的标点和中文。
fn mention_ranges(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let mut scanned = 0;
    text.match_indices('@').filter_map(move |(start, _)| {
        let before = text[..start].chars().next_back();
        if start < scanned || before.is_some_and(|c| !c.is_whitespace() && !"。、？！".contains(c))
        {
            return None;
        }
        let body = &text[start + 1..];
        let quoted = body
            .strip_prefix('"')
            .and_then(|rest| rest.find('"').map(|len| len + 2));
        let word = body.split(char::is_whitespace).next().unwrap_or("");
        let len = quoted.unwrap_or_else(|| {
            word.trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .len()
        });
        scanned = start + 1 + quoted.unwrap_or(word.len());
        (len > 0).then_some(start..start + 1 + len)
    })
}

/// 子代理名、MCP 资源（`服务名:协议://地址`）和项目外的路径直接算会生效；相对路径要真实存在，CLI 才会附带。
fn takes_effect(target: &str, cwd: Option<&Path>) -> bool {
    let target = target.trim_matches('"');
    let path = target.split('#').next().unwrap_or(target);
    let mcp_resource = target
        .split_once("://")
        .is_some_and(|(head, _)| head.contains(':'));
    let drive_path = path.get(1..3).is_some_and(|s| s == ":/" || s == ":\\");
    target.starts_with("agent-")
        || target.ends_with(" (agent)")
        || mcp_resource
        || drive_path
        || path.starts_with(['/', '\\', '~'])
        || path.starts_with("..")
        || cwd.is_some_and(|cwd| {
            validate_workspace_relative_path(path).is_ok_and(|path| cwd.join(path).exists())
        })
}

#[cfg(test)]
mod tests {
    use super::QuotedMentions;

    /// 左边的写法 CLI 会当真，右边是套上反引号后不再当真的写法；`None` 表示 CLI 本来就不理会，引用必须原样保留。
    #[test]
    fn escapes_only_mentions_claude_acts_on() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("docs/my dir")).unwrap();
        std::fs::write(dir.path().join("docs/a.md"), "a").unwrap();
        for (text, expected) in [
            ("看 @docs/a.md 吧", Some("看 `@docs/a.md` 吧")),
            ("@docs", Some("`@docs`")),
            ("先看。@docs/a.md，再说", Some("先看。`@docs/a.md`，再说")),
            ("看\n@docs/a.md#L3-8", Some("看\n`@docs/a.md#L3-8`")),
            ("看 @\"docs/my dir\" 吧", Some("看 `@\"docs/my dir\"` 吧")),
            (
                "让 @agent-Explore 和 @\"helper (agent)\" 去查",
                Some("让 `@agent-Explore` 和 `@\"helper (agent)\"` 去查"),
            ),
            (
                "@/etc/hosts @~/a.md @E:\\a.md @../b.md",
                Some("`@/etc/hosts` `@~/a.md` `@E:\\a.md` `@../b.md`"),
            ),
            ("@github:repo://owner/x", Some("`@github:repo://owner/x`")),
            // 前面是别的字符，或已经有反引号
            ("（@docs/a.md）`@docs/a.md` me@docs/a.md", None),
            // 代码里的写法，以及不存在的路径
            (
                "@Override\n  @param {string} a\n@click=\"x\" @update:model @scope/pkg @https://x",
                None,
            ),
            ("看 @docs/b.md 和 @ 符号", None),
            ("", None),
        ] {
            let mentions = QuotedMentions::find(&[text.to_owned()], Some(dir.path()));
            assert_eq!(mentions.escape(text).as_deref(), expected, "{text:?}");
        }
    }
}
