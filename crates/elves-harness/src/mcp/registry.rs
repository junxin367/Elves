//! 统一 MCP 仓库持久化（`<state_dir>/mcp-registry.json`）。
//!
//! 架构边界：MCP 服务配置包含 `env`、`headers` 与 URL 查询参数等敏感凭据，
//! 因此与严禁存凭据的 `harness.db` 彻底隔离，采用与 `credentials.rs` 一致的
//! 独占文件锁 + 原子替换 + SHA-256 revision 乐观并发校验，零数据库迁移风险。
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use fs2::FileExt;

use super::model::{MAX_SERVERS, McpError, REGISTRY_VERSION, RegistryDocument, validate_server};
use crate::HarnessAuthorization;

const REGISTRY_FILE: &str = "mcp-registry.json";
const REGISTRY_LOCK: &str = "mcp-registry.lock";
const MAX_REGISTRY_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn registry_path(state_dir: &Path) -> PathBuf {
    state_dir.join(REGISTRY_FILE)
}

fn lock_registry(state_dir: &Path) -> Result<File, McpError> {
    fs::create_dir_all(state_dir).map_err(|_| McpError::new(503, "无法创建统一 MCP 仓库目录"))?;
    let lock_path = state_dir.join(REGISTRY_LOCK);
    if let Ok(meta) = lock_path.symlink_metadata()
        && (!meta.is_file() || elves_core::is_link_metadata(&meta))
    {
        return Err(McpError::new(403, "统一 MCP 仓库锁路径无效"));
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|_| McpError::new(503, "无法打开统一 MCP 仓库锁"))?;
    FileExt::lock_exclusive(&file)
        .map_err(|_| McpError::new(503, "无法锁定统一 MCP 仓库，请稍后重试"))?;
    Ok(file)
}

fn read_unlocked(state_dir: &Path) -> Result<(RegistryDocument, String), McpError> {
    let path = registry_path(state_dir);
    let (bytes, exists) = match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if elves_core::is_link_metadata(&meta)
                || !meta.is_file()
                || meta.len() > MAX_REGISTRY_BYTES as u64
            {
                return Err(McpError::new(
                    403,
                    "统一 MCP 仓库必须为不超过 2 MiB 的普通文件",
                ));
            }
            (
                fs::read(&path).map_err(|_| McpError::new(403, "无法读取统一 MCP 仓库"))?,
                true,
            )
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (Vec::new(), false),
        Err(_) => return Err(McpError::new(403, "无法读取统一 MCP 仓库")),
    };
    if bytes.len() > MAX_REGISTRY_BYTES {
        return Err(McpError::new(413, "统一 MCP 仓库超过 2 MiB 上限"));
    }
    let revision = compute_revision(exists, &bytes);
    if !exists || bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok((RegistryDocument::default(), revision));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| McpError::new(422, "统一 MCP 仓库需要使用 UTF-8 编码"))?;
    let doc: RegistryDocument = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|_| McpError::new(422, "统一 MCP 仓库格式损坏，未覆盖原文件"))?;
    validate_document(&doc)?;
    Ok((doc, revision))
}

fn validate_document(doc: &RegistryDocument) -> Result<(), McpError> {
    if doc.version != REGISTRY_VERSION {
        return Err(McpError::new(
            422,
            format!("统一 MCP 仓库版本（{}）不受支持，未覆盖原文件", doc.version),
        ));
    }
    if doc.servers.len() > MAX_SERVERS {
        return Err(McpError::new(
            400,
            format!("统一 MCP 仓库最多支持 {MAX_SERVERS} 个服务"),
        ));
    }
    for (key, server) in &doc.servers {
        if key != &server.id {
            return Err(McpError::new(422, "统一 MCP 仓库条目键名与 ID 不一致"));
        }
        validate_server(server)?;
    }
    Ok(())
}

pub(crate) fn compute_revision(exists: bool, bytes: &[u8]) -> String {
    elves_core::sha256_hex(&format!(
        "{exists}:{}",
        elves_core::sha256_hex(String::from_utf8_lossy(bytes).as_ref())
    ))
}

pub(crate) fn read(state_dir: &Path) -> Result<(RegistryDocument, String), McpError> {
    let _lock = lock_registry(state_dir)?;
    read_unlocked(state_dir)
}

fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), McpError> {
    let parent = path
        .parent()
        .ok_or_else(|| McpError::new(400, "统一 MCP 仓库目录无效"))?;
    fs::create_dir_all(parent).map_err(|_| McpError::new(503, "无法创建统一 MCP 仓库目录"))?;
    let temp = parent.join(format!(".mcp-registry-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace_file(&temp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map_err(|_| McpError::new(503, "保存统一 MCP 仓库失败"))
}

fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
    match fs::rename(temp, target) {
        Ok(()) => Ok(()),
        #[cfg(windows)]
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            // Windows 上 std::fs::rename 对已有目标可能返回 AlreadyExists，回退 atomic_write 替换策略。
            let bytes = fs::read(temp)?;
            let _ = fs::remove_file(temp);
            crate::settings::atomic_write(target, &bytes)
                .map_err(|err| std::io::Error::other(err.to_string()))
        }
        Err(error) => Err(error),
    }
}

/// 持锁校验 `expected_revision` 后执行变换并原子落盘，返回 `(新文档, 新修订号)`。
pub(crate) async fn mutate_checked<F>(
    state_dir: &Path,
    expected_revision: &str,
    authorization: &HarnessAuthorization,
    mutate: F,
) -> Result<(RegistryDocument, String), McpError>
where
    F: FnOnce(&mut RegistryDocument) -> Result<(), McpError>,
{
    let permit = authorization
        .prepare_dispatch()
        .await
        .map_err(super::super::authorization_error)?;
    let result = permit.commit(
        || -> anyhow::Result<Result<(RegistryDocument, String), McpError>> {
            let _lock = match lock_registry(state_dir) {
                Ok(lock) => lock,
                Err(err) => return Ok(Err(err)),
            };
            let (mut doc, current_rev) = match read_unlocked(state_dir) {
                Ok(pair) => pair,
                Err(err) => return Ok(Err(err)),
            };
            if expected_revision.is_empty() || current_rev != expected_revision {
                return Ok(Err(McpError::revision_conflict(
                    None,
                    "统一 MCP 仓库已被其他窗口更新，请重新读取后再保存",
                )));
            }
            if let Err(err) = mutate(&mut doc) {
                return Ok(Err(err));
            }
            if let Err(err) = validate_document(&doc) {
                return Ok(Err(err));
            }
            let mut encoded = match serde_json::to_vec_pretty(&doc) {
                Ok(bytes) => bytes,
                Err(_) => return Ok(Err(McpError::new(500, "序列化统一 MCP 仓库失败"))),
            };
            encoded.push(b'\n');
            if encoded.len() > MAX_REGISTRY_BYTES {
                return Ok(Err(McpError::new(413, "统一 MCP 仓库超过 2 MiB 上限")));
            }
            let new_rev = compute_revision(true, &encoded);
            if let Err(err) = write_atomic_private(&registry_path(state_dir), &encoded) {
                return Ok(Err(err));
            }
            Ok(Ok((doc, new_rev)))
        },
    );
    match result {
        Ok(inner) => inner,
        Err(err) => Err(super::super::authorization_error(err).into()),
    }
}
