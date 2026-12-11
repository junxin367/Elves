//! SQLite WAL 会话存储连接配置与 5 表规范化 Schema 幂等初始化（ARCH-001 后段）。
//!
//! 设计约束：
//! - `init_schema` 仅接受 `&rusqlite::Connection` 并使用 `SAVEPOINT` 嵌套事务保护，
//!   既支持独立测试文件库，也支持直接挂载到 `elves-harness/src/storage.rs` 既有的单写 N 读池连接上。
//! - 5 张核心规范化表职责分离：
//!   1. `session_meta`：会话元数据与旧文件导入水位；
//!   2. `session_turn_index`：轻用户消息目录与轮次索引，供毫秒级全量导航读取；
//!   3. `session_turns`：O(1) 单轮增量落盘轻正文（大输出已拆离为 `deferOutput` 存根）；
//!   4. `session_item_outputs`：gzip 压缩大输出 Blob，默认不参与列表与窗口查询；
//!   5. `session_token_ledger`：持久化 Token 消耗流水账本，完整保留历史真实总消费。

use anyhow::{Context, ensure};
use rusqlite::Connection;
use std::collections::HashSet;

/// 当前规范化会话存储 Schema 版本号。
pub const SCHEMA_VERSION: i64 = 1;

/// 规范化会话存储必需的 5 张核心表。
pub const REQUIRED_TABLES: [&str; 5] = [
    "session_meta",
    "session_turn_index",
    "session_turns",
    "session_item_outputs",
    "session_token_ledger",
];

/// 为独立打开的会话存储连接应用标准 SQLite 忙等待 / WAL / 外键 PRAGMA。
///
/// 必须先设置 `busy_timeout` 再切 `journal_mode = WAL`，避免并发打开磁盘库时
/// 尚未启用忙等待就因写锁竞争立刻触发 `SQLITE_BUSY`。
/// 对内存数据库（`:memory:`），SQLite 会自动保持 `memory` 日志模式且其余 PRAGMA 正常生效。
pub fn configure_connection(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;",
    )
    .context("配置会话存储 SQLite WAL/PRAGMA 失败")
}

/// 在既有 SQLite 连接上幂等初始化 5 张核心规范化表及必要索引。
///
/// 使用 `SAVEPOINT` 而非顶层 `BEGIN`，允许在无外部事务或已有外部事务中安全重复调用。
pub fn init_schema(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "SAVEPOINT elves_session_store_init_schema;

        CREATE TABLE IF NOT EXISTS session_meta (
            session_id TEXT PRIMARY KEY,
            backend TEXT NOT NULL,
            instance_id TEXT NOT NULL,
            native_id TEXT NOT NULL,
            title TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            turn_count INTEGER NOT NULL,
            legacy_source_mtime_ms INTEGER,
            schema_version INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_session_meta_updated
            ON session_meta (updated_at_ms DESC);

        CREATE INDEX IF NOT EXISTS idx_session_meta_identity
            ON session_meta (backend, instance_id, native_id);

        CREATE TABLE IF NOT EXISTS session_turn_index (
            session_id TEXT NOT NULL,
            turn_seq INTEGER NOT NULL,
            turn_id TEXT NOT NULL,
            role TEXT NOT NULL,
            user_preview TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            status TEXT NOT NULL,
            item_count INTEGER NOT NULL,
            has_deferred_output INTEGER NOT NULL,
            PRIMARY KEY (session_id, turn_seq)
        );

        CREATE INDEX IF NOT EXISTS idx_session_turn_index_turn_id
            ON session_turn_index (session_id, turn_id);

        CREATE TABLE IF NOT EXISTS session_turns (
            session_id TEXT NOT NULL,
            turn_seq INTEGER NOT NULL,
            turn_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (session_id, turn_seq)
        );

        CREATE INDEX IF NOT EXISTS idx_session_turns_turn_id
            ON session_turns (session_id, turn_id);

        CREATE TABLE IF NOT EXISTS session_item_outputs (
            session_id TEXT NOT NULL,
            blob_id TEXT NOT NULL,
            turn_seq INTEGER NOT NULL,
            item_id TEXT NOT NULL,
            field_name TEXT NOT NULL,
            codec TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL,
            compressed_blob BLOB NOT NULL,
            PRIMARY KEY (session_id, blob_id)
        );

        CREATE INDEX IF NOT EXISTS idx_session_item_outputs_turn
            ON session_item_outputs (session_id, turn_seq);

        CREATE TABLE IF NOT EXISTS session_token_ledger (
            session_id TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            turn_seq INTEGER,
            source TEXT NOT NULL,
            model TEXT NOT NULL,
            input_tokens INTEGER NOT NULL,
            cached_input_tokens INTEGER NOT NULL,
            cache_creation_tokens INTEGER NOT NULL,
            output_tokens INTEGER NOT NULL,
            reasoning_tokens INTEGER NOT NULL,
            total_tokens INTEGER NOT NULL,
            recorded_at_ms INTEGER NOT NULL,
            active_branch INTEGER NOT NULL DEFAULT 1,
            coverage_status TEXT NOT NULL,
            PRIMARY KEY (session_id, entry_id)
        );

        CREATE INDEX IF NOT EXISTS idx_session_token_ledger_turn
            ON session_token_ledger (session_id, turn_seq);

        RELEASE SAVEPOINT elves_session_store_init_schema;",
    )
    .inspect_err(|_| {
        let _ = conn.execute_batch(
            "ROLLBACK TO SAVEPOINT elves_session_store_init_schema;
             RELEASE SAVEPOINT elves_session_store_init_schema;",
        );
    })
    .context("初始化会话存储 5 表规范化 Schema 失败")
}

/// 校验当前 SQLite 连接上 5 张规范化表是否全部存在。
pub fn verify_schema(conn: &Connection) -> anyhow::Result<()> {
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .context("查询 sqlite_master 表清单失败")?;
    let present: HashSet<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<_, _>>()
        .context("读取 sqlite_master 表清单失败")?;
    for table in REQUIRED_TABLES {
        ensure!(present.contains(table), "会话存储缺少必需规范化表：{table}");
    }
    Ok(())
}

/// 在给定连接上以嵌套 `SAVEPOINT` 执行事务性操作，出错（含 `RELEASE` 失败）自动回滚并释放保存点。
pub(crate) fn with_savepoint<T, F>(conn: &Connection, name: &str, f: F) -> anyhow::Result<T>
where
    F: FnOnce(&Connection) -> anyhow::Result<T>,
{
    conn.execute_batch(&format!("SAVEPOINT {name};"))
        .with_context(|| format!("创建 SQLite 保存点 {name} 失败"))?;
    match f(conn) {
        Ok(value) => {
            // `RELEASE SAVEPOINT` 失败时（如延迟约束违例或写冲突），SQLite 不会自动丢弃保存点，
            // 必须显式回滚并释放，避免共享写连接残留未关闭事务污染后续请求。
            conn.execute_batch(&format!("RELEASE SAVEPOINT {name};"))
                .inspect_err(|_| {
                    let _ = conn.execute_batch(&format!(
                        "ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name};"
                    ));
                })
                .with_context(|| format!("提交 SQLite 保存点 {name} 失败"))?;
            Ok(value)
        }
        Err(err) => {
            let _ = conn.execute_batch(&format!(
                "ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name};"
            ));
            Err(err)
        }
    }
}
