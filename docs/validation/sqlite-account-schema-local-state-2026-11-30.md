# SQLite 账号与接入方案表改造当前状态与一次性自用切换记录（2026-11-30）

## 1. 原则与边界

- **主代码不堆积开发期兼容代码**：`harness.db`（`FORMAT = 1`）当前为主线纯净 17 表结构，运行时严格校验 17 张正式表与唯一多账号额度键 `binding::scope`，不保留未发布开发期的 13 表补建、旧单键回退、`antigravity-account-*.json` 读取或 `Domain::Quota -> account_profiles` 迁移逻辑。
- **安装包不默认处理开发期过渡数据**：除非正式对外发布（迁移已发布的旧版本用户数据）或用户特意要求保留，否则不在正式安装包流程中追加开发期数据兼容迁移代码。
- **个人自用库过渡方式**：仅在准备切换本机环境时，使用**仅供本人使用的一次性安装包**（安装完成后即放弃，不合入主线），或在停止旧版 Elves 服务并备份后执行一次性离线数据库补表脚本，将本机 44.8 MB 自用库无损升至 17 表结构。

## 2. 当前本机状态快照（2026-11-30 21:30）

| 项目 | 当前本机现状 | 备注 |
| --- | --- | --- |
| `C:\Users\junes\.elves\harness.db` | `44,859,392` 字节，`FORMAT = 1`，**旧 13 张表** | 缺少新 4 张正式表；直接启动纯净 17 表版本会按安全门禁拒绝打开且不破坏原库 |
| `C:\Users\junes\.elves\harness-storage-format.json` | `format = 1` | 与新版 `FORMAT = 1` 一致，无需变更版本号 |
| `quota_observations` 既有行 | 使用旧单键 `record_key = binding` | 需一次性将有效记录的 `record_key` 升级为 `binding || '::' || json_extract(payload, '$.scope')` |
| `C:\Users\junes\.elves\antigravity-account-*.json` | 存在 2 个旧缓存文件 | 纯净版不再读写；切换完成后可直接清理，首次进设置页/会话自动经双通道重建进 SQLite |

## 3. 新版 17 表结构差异清单（供一次性自用安装包 / 离线迁移复用）

在停掉全部旧版 `elves.exe` 进程并备份 `C:\Users\junes\.elves\harness.db` 后，仅需对本机库执行一次以下原子事务即可无损接入纯净版（不改动原有 13 张表中的任何会话与设置数据）：

1. 补建 4 张正式物理表及各自 3 个标准索引：
   - `instance_connections`
   - `account_profiles`
   - `api_profiles`
   - `profile_preferences`
   （表结构统一为 `(domain TEXT NOT NULL, section TEXT NOT NULL, record_key TEXT NOT NULL, ordinal INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL CHECK(json_valid(payload)), instance_id TEXT, thread_id TEXT, state TEXT, observed_at INTEGER, PRIMARY KEY(domain,section,record_key))` 及 `*_thread` / `*_instance` / `*_state` 索引）
2. 将 `quota_observations` 中历史 `domain = 'quota'` 且 `record_key` 尚未包含 `::` 的有效行一次性重键：
   - `record_key = json_extract(payload, '$.binding') || '::' || json_extract(payload, '$.scope')`（仅对 `binding` 与 `scope` 均非空的行执行）。
3. 清理本机残留的两个 `C:\Users\junes\.elves\antigravity-account-*.json` 文件（可选，不影响运行）。

## 4. 下一步触发条件

- 当前主工作区 `crates/elves-core/` 存在另一并行会话的代理架构重构改动，暂不可直接基于主工作区打完整安装包；
- 待主工作区合入稳定且你需要切换到此新版时，可明确指示生成**仅供本机使用的一次性自用安装包**（或直接离线升级本机 `harness.db`），完成过渡后主线继续保持零兼容代码。
