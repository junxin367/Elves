//! Codex 的运行终端列表包含普通前台命令，不能作为产品后台任务的确认凭据。
use super::{CodexHarness, error};
use crate::HarnessAuthorization;
use serde_json::{Value, json};

const UNAVAILABLE: &str = "当前 Codex 引擎无法可靠区分后台任务与普通命令，暂不提供后台任务列表和记录；请在会话正文查看命令执行记录。";

impl CodexHarness {
    pub(super) async fn read_background_tasks(
        &self,
        action: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let thread = super::required(payload, "threadId")?;
        if self.known_side(thread).await {
            return Err(error(409, "临时侧边会话不保留后台任务记录"));
        }
        // 用户要求只有明确转后台的原生任务才进入列表和历史。当前公开协议只有运行终端身份，
        // 普通同步命令也会短暂出现，不能按 processId、执行时间或轮次结束推定后台身份。
        // 旧 taskRecords 已由安装程序归档，业务不读取或展示；读取也不再查询终端或补写记录。
        let mut result = json!({
            "ok":true,"threadId":thread,"supported":false,"reason":UNAVAILABLE
        });
        if action == "backgroundTasks" {
            result["items"] = json!([]);
        } else if action == "backgroundTaskDetail" {
            result["taskId"] = payload["taskId"].clone();
            result["task"] = Value::Null;
        } else {
            result["records"] = json!([]);
        }
        Ok(result)
    }

    pub(super) async fn stop_background_task(
        &self,
        _thread: &str,
        _payload: &Value,
        _auth: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 旧页面即使持有先前生成的停止 token，也不能把普通执行中的命令当后台任务终止。
        // Codex 未结束命令的保活、退出和升级保护仍由 observe_open_commands 独立维护。
        Err(error(409, UNAVAILABLE))
    }

    #[cfg(test)]
    pub(crate) async fn seed_test_background_records(
        &self,
        thread: &str,
        records: Vec<Value>,
    ) -> anyhow::Result<()> {
        let directory = self.store.lock().await.directory.clone();
        let path = directory.join("migrations/test-background-records.json");
        let mut archive: Value = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(error) => return Err(error.into()),
        };
        archive[thread] = json!(records);
        crate::settings::atomic_write(&path, &serde_json::to_vec(&archive)?)
    }
}
