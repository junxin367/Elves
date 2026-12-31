//! 避免 Elves 拼进 AGY 消息的文字（引用、侧边提示等）被当成命令执行。
//!
//! AGY 会执行消息里任何位置的内置命令，不只看开头：按空白切词，整个词正好等于 `/命令名`（区分大小写）就执行，
//! 引用行和代码块里也一样，例如引用一句提到 `/goal` 的话会进入目标模式、反复自查（`agy 1.6.3` 本机与 WSL 实测）。

use std::{borrow::Cow, collections::HashSet};

use super::Antigravity;

/// 内置命令兜底名单，AGY 公布的命令清单还没拿到时使用；`boost`、`swarm`、`teamwork` 只对部分账号开放。
const BUILT_IN: [&str; 11] = [
    "boost",
    "browser",
    "goal",
    "grill-me",
    "learn",
    "plan",
    "run-workflow",
    "schedule",
    "swarm",
    "teamwork",
    "teamwork-preview",
];

pub(crate) struct CommandNames(HashSet<String>);

impl CommandNames {
    pub(crate) fn new<'a>(advertised: impl Iterator<Item = &'a str>) -> Self {
        Self(
            BUILT_IN
                .into_iter()
                .chain(advertised)
                .map(str::to_owned)
                .collect(),
        )
    }

    /// 给单独成词的命令套上反引号，AGY 就只当成普通文字；没有命令时返回 `None`，原文不用改。
    ///
    /// 只处理 Elves 拼进去的内容，用户亲手输入的命令必须原样发送。只认真实命令名，不能放宽成“以 `/` 开头的词”，
    /// 否则引用代码里的 `/**`、`/tmp`、`cmd /c` 也会被改。也不要改用看不见的字符隔开：AGY 会把它们从转录里去掉，送达核对会对不上。
    pub(crate) fn escape(&self, text: &str) -> Option<String> {
        let mut found = false;
        let escaped = text
            .split_inclusive(char::is_whitespace)
            .map(|piece| {
                let word = piece.trim_end();
                match word.strip_prefix('/') {
                    Some(name) if self.0.contains(name) => {
                        found = true;
                        Cow::Owned(format!("`{word}`{}", &piece[word.len()..]))
                    }
                    _ => Cow::Borrowed(piece),
                }
            })
            .collect();
        found.then_some(escaped)
    }
}

impl Antigravity {
    /// 各实例公布过的命令名加上内置兜底名单，AGY 更新后新增的命令也能覆盖。
    /// 公布的清单里还有技能；技能只在消息开头生效，多套一层反引号不影响含义。
    /// OPT-061（MUST-2）：同时纳入经 `model_catalog_cache` 持久化恢复的有效实例级内置命令，
    /// 并过滤已登出或与当前账号/CLI 版本失配的陈旧缓存条目。
    pub(crate) async fn command_names(&self) -> CommandNames {
        let visible_inst_cfgs: Vec<(String, super::acp::EnvConfig)> = {
            let saved = self.saved.read_snapshot();
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for c in saved.conversations.values().filter(|c| !c.deleted) {
                let inst_id = c.config.instance_id();
                if seen.insert(inst_id.clone()) {
                    out.push((inst_id, c.config.clone()));
                }
            }
            out
        };
        let mut identities = self.quota_identities.lock().await.clone();
        for (inst_id, cfg) in &visible_inst_cfgs {
            if !identities.contains_key(inst_id) {
                let acc = self.quota_identity(cfg).await;
                identities.insert(inst_id.clone(), acc);
            }
        }
        let catalog_versions = self
            .catalog_store
            .collect_non_stale_map(|cat| {
                cat.agent_info["version"]
                    .as_str()
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
            })
            .await;
        // OPT-061（复验 F3）：冷启动预热尚未覆盖的已登录可见实例，按当前账号与版本尝试从磁盘补读持久化命令快照。
        for (inst_id, _) in &visible_inst_cfgs {
            let Some(identity) = identities.get(inst_id) else {
                continue;
            };
            if identity.signed_out {
                continue;
            }
            let has_mem = self
                .instance_command_catalogs
                .lock()
                .await
                .contains_key(inst_id);
            if !has_mem {
                let scope_hash = Self::hash_account_scope(&identity.scope);
                let expected_ver_val = catalog_versions
                    .get(inst_id)
                    .and_then(Option::as_deref)
                    .map(|v| serde_json::json!(v));
                let _ = self
                    .restore_instance_commands_from_disk(
                        inst_id,
                        expected_ver_val.as_ref(),
                        Some(scope_hash),
                    )
                    .await;
            }
        }
        let mut names: Vec<String> = Vec::new();
        let usable_instances: std::collections::HashSet<String> = {
            let inst_catalogs = self.instance_command_catalogs.lock().await;
            let mut usable = std::collections::HashSet::new();
            for (inst_id, catalog) in inst_catalogs.iter() {
                if !catalog.has_usable_snapshot()
                    || !catalog.matches_epoch(self.current_command_epoch(inst_id))
                {
                    continue;
                }
                match identities.get(inst_id) {
                    Some(identity) => {
                        if identity.signed_out
                            || !catalog.matches_account(Self::hash_account_scope(&identity.scope))
                        {
                            continue;
                        }
                    }
                    None if catalog.account_scope_hash.is_some() => continue,
                    None => {}
                }
                let expected_ver = catalog_versions.get(inst_id).and_then(Option::as_deref);
                if !catalog.matches_version(expected_ver) {
                    continue;
                }
                usable.insert(inst_id.clone());
                for command in &catalog.commands {
                    if let Some(name) = command["name"].as_str() {
                        names.push(name.to_owned());
                    }
                }
            }
            usable
        };
        {
            let catalogs = self.command_catalogs.lock().await;
            let meta = self.command_catalog_meta.lock().await;
            for (key, catalog) in catalogs.iter() {
                let entry_meta = meta.get(key);
                let scope_hash = match identities.get(&key.0) {
                    Some(identity) => {
                        if identity.signed_out {
                            continue;
                        }
                        Some(Self::hash_account_scope(&identity.scope))
                    }
                    None if entry_meta.is_some_and(|m| m.account_scope_hash.is_some()) => {
                        continue;
                    }
                    None => None,
                };
                let expected_ver = catalog_versions.get(&key.0).and_then(Option::as_deref);
                if !self.is_workspace_command_entry_trusted(
                    &key.0,
                    catalog,
                    entry_meta,
                    expected_ver,
                    scope_hash,
                    usable_instances.contains(&key.0),
                ) {
                    continue;
                }
                for command in &catalog.commands {
                    if let Some(name) = command["name"].as_str() {
                        names.push(name.to_owned());
                    }
                }
            }
        }
        CommandNames::new(names.iter().map(String::as_str))
    }
}

#[cfg(test)]
mod tests {
    use super::CommandNames;

    /// 每一行都是 `agy 1.6.3` 的实测结果：左边会被执行，右边是套上反引号后不再执行的写法；`None` 表示 AGY 本来就不执行。
    #[test]
    fn escapes_exactly_the_spellings_agy_executes() {
        let names = CommandNames::new(["review"].into_iter());
        for (text, expected) in [
            ("看 /goal 用法", Some("看 `/goal` 用法")),
            ("/goal", Some("`/goal`")),
            ("> /plan 旧内容", Some("> `/plan` 旧内容")),
            ("```\n    /plan\n```", Some("```\n    `/plan`\n```")),
            ("看\t/plan\r\n下一行", Some("看\t`/plan`\r\n下一行")),
            ("看\u{3000}/plan\u{a0}看", Some("看\u{3000}`/plan`\u{a0}看")),
            ("/grill-me 和 /learn", Some("`/grill-me` 和 `/learn`")),
            // AGY 公布的清单里新增的命令
            ("用 /review 检查", Some("用 `/review` 检查")),
            // 前后带标点、大小写不同、已有反引号
            ("（/goal）「/goal」\"/goal\" `/goal` ：/goal", None),
            ("/goal，/goal。 /goal, /goals /goal-x", None),
            ("/Goal /GOAL //goal / goal \\/goal", None),
            // 代码和路径
            (
                "/** 注释 */ <br /> cmd /c taskkill /F /tmp /plan/a.md",
                None,
            ),
            ("", None),
        ] {
            assert_eq!(names.escape(text).as_deref(), expected, "{text:?}");
        }
    }
}
