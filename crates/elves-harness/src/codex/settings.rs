//! 设置页通过独立引擎读取用户 Home 下的扩展，不借用当前会话或 Codex App。
use serde_json::{Value, json};

use super::{CodexHarness, error, runtime::UnsupportedMethod};
use crate::{HarnessAuthorization, execution};

impl CodexHarness {
    pub(crate) async fn settings_features(&self, force_reload: bool) -> anyhow::Result<Value> {
        execution::Scope::service(self.audit.clone(), "settings-features", &json!({}), None)
            .run(async {
                if force_reload {
                    self.runtime
                        .invalidate_read("experimentalFeature/list")
                        .await;
                }
                let mut result = json!({});
                let mut cursor = Value::Null;
                let mut visited = std::collections::BTreeSet::new();
                for _ in 0..4 {
                    let page = self
                        .runtime
                        .read(
                            "experimentalFeature/list",
                            json!({"limit":100,"cursor":cursor}),
                        )
                        .await?;
                    let rows = page["data"]
                        .as_array()
                        .ok_or_else(|| error(503, "原生特性目录格式无效"))?;
                    for row in rows {
                        let Some(name) = row["name"]
                            .as_str()
                            .filter(|name| *name == "local_thread_store_compression")
                        else {
                            continue;
                        };
                        // 用户要求移除 Chronicle、实验性上下文管理与原生配置诊断，仅保留本地聊天历史压缩特性核对。
                        result[name] = json!({"stage":row["stage"]});
                    }
                    let Some(next) = page["nextCursor"].as_str() else {
                        return Ok(result);
                    };
                    if next.is_empty() || !visited.insert(next.to_owned()) {
                        return Err(error(503, "原生特性目录分页无效"));
                    }
                    cursor = json!(next);
                }
                Err(error(503, "原生特性目录分页超过限制"))
            })
            .await
    }

    /// 通过独立 Codex CLI app-server 的 `memory/reset` 清空本机 Codex 记忆，不桥接 Codex App。
    pub(crate) async fn reset_memories(
        &self,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<()> {
        execution::Scope::service(self.audit.clone(), "settings-memory-reset", &json!({}), None)
            .run(async {
                match self
                    .runtime
                    .request("memory/reset", json!({}), Some(authorization))
                    .await
                {
                    Ok(_) => Ok(()),
                    Err(failure) if failure.downcast_ref::<UnsupportedMethod>().is_some() => Err(
                        error(
                            409,
                            "当前 Codex CLI 版本暂不支持原生 memory/reset 接口，请在更新 Codex CLI 后重试。",
                        ),
                    ),
                    Err(failure) => Err(failure),
                }
            })
            .await
    }

    pub(crate) async fn invalidate_api_config_caches(&self) {
        self.runtime.invalidate_read("model/list").await;
        self.runtime.invalidate_read("config/read").await;
        self.runtime.invalidate_read("account/read").await;
    }

    pub(crate) async fn invalidate_skills_cache(&self) {
        self.runtime.invalidate_read("skills").await;
    }

    pub(crate) async fn settings_skills(
        &self,
        home: &str,
        change: Option<&Value>,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        execution::Scope::service(self.audit.clone(), "settings-skills", &json!({}), None)
            .run(async {
                let response = self
                    .runtime
                    .request(
                        "skills/list",
                        json!({"cwds":[home],"forceReload":true}),
                        None,
                    )
                    .await?;
                let entry = response["data"]
                    .as_array()
                    .and_then(|entries| entries.iter().find(|entry| entry["cwd"] == home))
                    .ok_or_else(|| error(503, "原生技能列表未返回所选用户目录"))?;
                let rows = entry["skills"]
                    .as_array()
                    .ok_or_else(|| error(503, "原生技能列表格式无效"))?;
                if let Some(change) = change {
                    let path = change["id"]
                        .as_str()
                        .ok_or_else(|| error(400, "请选择原生技能"))?;
                    let enabled = change["enabled"]
                        .as_bool()
                        .ok_or_else(|| error(400, "技能开关必须为布尔值"))?;
                    let row = rows
                        .iter()
                        .find(|row| row["path"] == path)
                        .ok_or_else(|| error(409, "技能已不在当前实例中，请重新读取"))?;
                    if row["scope"] == "admin" {
                        return Err(error(403, "组织管理的技能需由原生策略调整"));
                    }
                    // 用户要求 Skill 设置属于所选实例；路径必须来自该实例刚返回的列表，不接受任意文件路径。
                    self.runtime
                        .request(
                            "skills/config/write",
                            json!({"path":path,"enabled":enabled}),
                            Some(authorization),
                        )
                        .await?;
                    self.runtime.invalidate_read("skills").await;
                    return Ok(json!({"updated":true}));
                }
                let rows = rows
                    .iter()
                    .map(|row| {
                        json!({
                            "id":row["path"],"name":row["name"],"description":row["description"],
                            "enabled":row["enabled"],"canToggle":row["scope"]!="admin"
                        })
                    })
                    .collect::<Vec<_>>();
                // Skills 列表不显示常规说明，保留部分读取失败提示及组织技能的只读限制。
                Ok(json!({"data":rows,"message":
                    if entry["errors"].as_array().is_some_and(|errors|!errors.is_empty()) {
                        "部分技能读取失败，请在原生 CLI 中核对技能文件。"
                    } else {""}}))
            })
            .await
    }

    pub(crate) async fn settings_hooks(&self, home: &str) -> anyhow::Result<Value> {
        execution::Scope::service(self.audit.clone(), "settings-hooks", &json!({}), None)
            .run(async {
                let response = self
                    .runtime
                    .request("hooks/list", json!({"cwds":[home]}), None)
                    .await?;
                let entry = response["data"]
                    .as_array()
                    .and_then(|entries| entries.iter().find(|entry| entry["cwd"] == home))
                    .ok_or_else(|| error(503, "原生钩子列表未返回所选用户目录"))?;
                let rows = entry["hooks"]
                    .as_array()
                    .ok_or_else(|| error(503, "原生钩子列表格式无效"))?
                    .iter()
                    .map(|hook| {
                        json!({
                            "id":hook["key"],"name":hook["eventName"],"enabled":hook["enabled"],
                            "description":format!("{} · {}", match hook["source"].as_str() {
                                Some("plugin")=>"插件",Some("user")=>"用户",Some("project")=>"项目",
                                Some("system")=>"系统",_=>"原生策略"
                            },match hook["trustStatus"].as_str() {
                                Some("managed")=>"组织管理",Some("trusted")=>"已信任",
                                Some("modified")=>"内容已变化",_=>"尚未信任"
                            }),
                            "canToggle":false
                        })
                    })
                    .collect::<Vec<_>>();
                // 只展示状态，不返回命令、提示词、Hash，也不替用户信任新增或已变化的钩子。
                Ok(json!({"data":rows,"message":
                    if entry["errors"].as_array().is_some_and(|errors|!errors.is_empty()) {
                        "部分钩子读取失败，请在原生 CLI 中核对。"
                    } else {"单个钩子的信任与组织策略继续由原生 CLI 管理。"}}))
            })
            .await
    }
}
