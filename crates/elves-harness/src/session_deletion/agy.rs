//! Antigravity 本机原生历史清理；原生关联树决定范围，绝不删除工作区或子代理 worktree。
use anyhow::{Context, ensure};
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs::{self, File, OpenOptions},
    path::{Component, Path, PathBuf},
    sync::{OnceLock, mpsc},
    time::{Duration, UNIX_EPOCH},
};

const PRODUCTS: [&str; 3] = ["antigravity-cli", "antigravity", "antigravity-ide"];
const MAX_INDEX: u64 = 64 * 1024 * 1024;
const MAX_WAL_INSPECT_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 100_000;
const TRASH_ROOT_DIR: &str = ".elves-deleting";
// 低于该阈值的文件数同步删除仅耗时数毫秒，直接当场清完不留后台任务；
// 达到该阈值（如含大量 steps/logs 的会话或子会话树）且调用方允许异步清理时，
// 在核心索引/数据库与原子隔离全部确认后移交单通道后台线程清扫，避免阻塞删除请求 5–12 秒。
const DEFER_TRASH_FILE_THRESHOLD: usize = 64;

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    len: u64,
    modified: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Index {
    path: String,
    kind: String,
    stamp: Stamp,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct TreeDigest {
    files: usize,
    directories: usize,
    sha256: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Plan {
    root: PathBuf,
    ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", rename = "extraIds")]
    extra_ids: Vec<String>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    files: BTreeMap<String, Stamp>,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        rename = "brainTrees"
    )]
    brain_trees: BTreeMap<String, TreeDigest>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    directories: Vec<String>,
    #[serde(default)]
    indexes: Vec<Index>,
    #[serde(default)]
    databases: Vec<String>,
    #[serde(rename = "busyIds")]
    busy_ids: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        rename = "stepCounts"
    )]
    step_counts: BTreeMap<String, i64>,
    #[serde(default, skip_serializing_if = "is_false", rename = "discoverOnly")]
    discover_only: bool,
}

fn identity(id: &str) -> anyhow::Result<()> {
    ensure!(uuid::Uuid::parse_str(id).is_ok(), "原生会话 ID 无效");
    Ok(())
}

fn link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn safe(root: &Path, relative: &str) -> anyhow::Result<PathBuf> {
    let mut result = root.to_path_buf();
    for part in Path::new(relative).components() {
        let Component::Normal(part) = part else {
            anyhow::bail!("删除路径越界");
        };
        result.push(part);
        match fs::symlink_metadata(&result) {
            Ok(meta) => ensure!(!link(&meta), "会话数据包含链接或重解析点，未删除"),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    ensure!(result.starts_with(root), "删除路径越界");
    Ok(result)
}

fn stamp_meta(meta: &fs::Metadata) -> anyhow::Result<Stamp> {
    Ok(Stamp {
        len: meta.len(),
        modified: meta
            .modified()?
            .duration_since(UNIX_EPOCH)?
            .as_nanos()
            .try_into()?,
    })
}

fn stamp(path: &Path) -> anyhow::Result<Stamp> {
    stamp_meta(&fs::metadata(path)?)
}

fn sqlite_immutable_uri(path: &Path) -> anyhow::Result<String> {
    let raw = path.to_str().context("会话数据库路径编码无效")?;
    #[cfg(windows)]
    let normalized = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.replace('\\', "/")
    } else {
        raw.replace('\\', "/")
    };
    #[cfg(not(windows))]
    let normalized = raw.to_owned();
    let mut encoded = String::with_capacity(normalized.len() + 32);
    if normalized.starts_with("//") {
        encoded.push_str("file:");
    } else if normalized.starts_with('/') {
        encoded.push_str("file://");
    } else {
        encoded.push_str("file:///");
    }
    for ch in normalized.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            '?' => encoded.push_str("%3F"),
            '#' => encoded.push_str("%23"),
            _ => encoded.push(ch),
        }
    }
    encoded.push_str("?mode=ro&immutable=1");
    Ok(encoded)
}

#[cfg(windows)]
fn file_unoccupied(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    // 与 local_store 本机占用探测共用同一按路径分片锁，避免删除预检与侧栏/详情探测在 share_mode(0) 上互相撞锁。
    let _stripe_guard = crate::antigravity::local_store::local_occupancy_stripe_for_path(path)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
        .is_ok()
}

#[cfg(not(windows))]
fn file_unoccupied(path: &Path) -> bool {
    let Ok(file) = OpenOptions::new().read(true).open(path) else {
        return false;
    };
    if fs2::FileExt::try_lock_exclusive(&file).is_err() {
        return false;
    }
    let _ = fs2::FileExt::unlock(&file);
    true
}

fn presence_unoccupied(root: &Path, id: &str) -> bool {
    for product in PRODUCTS {
        let Ok(path) = safe(root, &format!("{product}/presence/{id}.lock")) else {
            return false;
        };
        match path.try_exists() {
            Ok(false) => continue,
            Err(_) => return false,
            Ok(true) => {}
        }
        let Ok(file) = OpenOptions::new().read(true).open(&path) else {
            return false;
        };
        // 预检阶段使用共享锁探测，与外部排他锁互斥、与 Elves 自身只读占用探测兼容不互撞；
        // execute 阶段仍按排他锁 try_lock_exclusive 守护真实删盘窗口。
        if file.try_lock_shared().is_err() {
            return false;
        }
        let _ = file.unlock();
    }
    true
}

fn steps_all_terminal(db: &Connection) -> bool {
    // 经 agy 1.5.20 原生 protobuf 描述符与本地会话库核对的 CortexStepStatus 终态白名单：
    // 3=DONE, 4=INVALID, 5=CLEARED, 6=CANCELED, 7=ERROR, 12=INTERRUPTED；
    // 其余（含 0=UNSPECIFIED, 1=PENDING, 2=RUNNING, 8=GENERATING, 9=WAITING, 11=QUEUED、NULL 及未知类型/值）一律按非终态拦截。
    let result: rusqlite::Result<(i64, i64)> = db.query_row(
        "SELECT COUNT(*), COALESCE(SUM(CASE WHEN typeof(status) = 'integer' AND status IN (3, 4, 5, 6, 7, 12) THEN 0 ELSE 1 END), 0) FROM steps",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    );
    matches!(result, Ok((total, 0)) if total > 0)
}

/// 当原生 `agy 1.5.20` 的 `ListConversations` 将所属目录摘要的 `status` 刷为空字符串（`not_fully_idle=0`）
/// 但会话已有历史步数时，不能仅凭空状态放行（运行中会话同样可能被刷空），必须联合核验三项本地事实：
/// 1) 所有产品目录的 `presence/<id>.lock` 均未被锁定；
/// 2) 所属目录 `conversations/<id>.db`（及并存的 `-wal`/`-shm`）无任何进程占用句柄；
/// 3) 无目录副作用地只读核验该 `.db`（含非空未 checkpoint 的 `-wal`）的 `steps` 表非空且全部步骤为已确认终态。
fn native_db_idle(root: &Path, product: &str, id: &str) -> bool {
    if !presence_unoccupied(root, id) {
        return false;
    }
    let Ok(db_path) = safe(root, &format!("{product}/conversations/{id}.db")) else {
        return false;
    };
    let Ok(db_meta) = fs::metadata(&db_path) else {
        return false;
    };
    if !db_meta.is_file() || !file_unoccupied(&db_path) {
        return false;
    }
    for suffix in [".db-wal", ".db-shm"] {
        let Ok(side) = safe(root, &format!("{product}/conversations/{id}{suffix}")) else {
            return false;
        };
        match side.try_exists() {
            Ok(true) => {
                let Ok(meta) = fs::metadata(&side) else {
                    return false;
                };
                if !meta.is_file() || !file_unoccupied(&side) {
                    return false;
                }
            }
            Ok(false) => {}
            Err(_) => return false,
        }
    }
    let Ok(wal_path) = safe(root, &format!("{product}/conversations/{id}.db-wal")) else {
        return false;
    };
    let wal_len = match wal_path.try_exists() {
        Ok(true) => match fs::metadata(&wal_path) {
            Ok(meta) if meta.is_file() => meta.len(),
            _ => return false,
        },
        Ok(false) => 0,
        Err(_) => return false,
    };
    if wal_len > 0 {
        if db_meta.len().saturating_add(wal_len) > MAX_WAL_INSPECT_BYTES {
            return false;
        }
        let Ok(temp) = tempfile::tempdir() else {
            return false;
        };
        let temp_db = temp.path().join("session.db");
        let temp_wal = temp.path().join("session.db-wal");
        if fs::copy(&db_path, &temp_db).is_err() || fs::copy(&wal_path, &temp_wal).is_err() {
            return false;
        }
        // 仅在临时副本目录以读写模式打开，使 SQLite 能安全重放复制来的 `-wal`（无需触碰原库或预置 `-shm`）。
        let Ok(db) = Connection::open_with_flags(
            &temp_db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) else {
            return false;
        };
        let ok = steps_all_terminal(&db);
        drop(db);
        return ok;
    }
    let Ok(uri) = sqlite_immutable_uri(&db_path) else {
        return false;
    };
    let Ok(db) = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    ) else {
        return false;
    };
    let ok = steps_all_terminal(&db);
    drop(db);
    ok
}

fn read(path: &Path) -> anyhow::Result<Vec<u8>> {
    ensure!(
        fs::metadata(path)?.len() <= MAX_INDEX,
        "原生会话索引过大，未删除"
    );
    Ok(fs::read(path)?)
}

fn varint(bytes: &[u8], offset: &mut usize) -> anyhow::Result<u64> {
    let mut value = 0u64;
    for shift in (0..70).step_by(7) {
        let byte = *bytes.get(*offset).context("原生摘要 protobuf 损坏")?;
        *offset += 1;
        ensure!(shift < 63 || byte <= 1, "原生摘要 protobuf 整数溢出");
        value |= ((byte & 127) as u64) << shift;
        if byte & 128 == 0 {
            return Ok(value);
        }
    }
    anyhow::bail!("原生摘要 protobuf 损坏")
}

fn fields(bytes: &[u8]) -> anyhow::Result<Vec<(u64, u64, &[u8], &[u8])>> {
    let mut result = Vec::new();
    let mut offset = 0;
    while offset < bytes.len() {
        let start = offset;
        let tag = varint(bytes, &mut offset)?;
        let mut data_start = offset;
        match tag & 7 {
            0 => {
                varint(bytes, &mut offset)?;
            }
            1 => offset = offset.checked_add(8).context("原生摘要溢出")?,
            5 => offset = offset.checked_add(4).context("原生摘要溢出")?,
            2 => {
                let len: usize = varint(bytes, &mut offset)?.try_into()?;
                data_start = offset;
                offset = offset.checked_add(len).context("原生摘要溢出")?;
            }
            _ => anyhow::bail!("原生摘要 protobuf 格式不支持"),
        }
        ensure!(
            tag >> 3 != 0 && offset <= bytes.len(),
            "原生摘要 protobuf 损坏"
        );
        result.push((
            tag >> 3,
            tag & 7,
            &bytes[data_start..offset],
            &bytes[start..offset],
        ));
    }
    Ok(result)
}

fn filter_index(kind: &str, bytes: &[u8], ids: &[String]) -> anyhow::Result<Vec<u8>> {
    let id_set: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if kind == "proto" {
        let mut output = Vec::new();
        let mut seen = BTreeSet::new();
        for (number, wire, value, raw) in fields(bytes)? {
            ensure!(number == 1 && wire == 2, "原生摘要字段发生变化，未删除");
            let mut keys = Vec::new();
            for (field, kind, data, _) in fields(value)? {
                if field == 1 && kind == 2 {
                    keys.push(std::str::from_utf8(data)?);
                }
            }
            ensure!(
                keys.len() == 1 && seen.insert(keys[0]),
                "原生摘要身份不明确"
            );
            // 保留其他 map entry 的原始字节，不重编码其他会话或未知字段。
            if !id_set.contains(keys[0]) {
                output.extend_from_slice(raw);
            }
        }
        return Ok(output);
    }
    let mut value: Value = serde_json::from_slice(bytes)?;
    let rows = value["conversations"]
        .as_object_mut()
        .context("原生会话缓存格式无效")?;
    rows.retain(|id, _| !id_set.contains(id.as_str()));
    Ok(serde_json::to_vec(&value)?)
}

struct Row {
    product: &'static str,
    parent: String,
    busy: bool,
    status: String,
    steps: i64,
    source: String,
}

fn rows(root: &Path) -> anyhow::Result<(BTreeMap<String, Vec<Row>>, Vec<String>)> {
    let mut rows: BTreeMap<String, Vec<Row>> = BTreeMap::new();
    let mut databases = Vec::new();
    for product in PRODUCTS {
        let relative = format!("{product}/conversation_summaries.db");
        let path = safe(root, &relative)?;
        if !path.try_exists()? {
            continue;
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_millis(1500))?;
        let mut query = db.prepare("SELECT conversation_id,parent_conversation_id,not_fully_idle,status,step_count,app_data_dir FROM conversation_summaries")?;
        let entries = query.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
            ))
        })?;
        for entry in entries {
            let (id, parent, busy, status, steps, source) = entry?;
            identity(&id)?;
            ensure!(
                source.is_empty() || PRODUCTS.contains(&source.as_str()),
                "原生会话归属不明"
            );
            ensure!(
                matches!(busy, 0 | 1) && steps >= 0,
                "原生会话执行状态字段无效"
            );
            // 用户要求跨 CLI/桌面/IDE 删除同一原生会话；摘要副本可异步更新，
            // 保留各自来源，不能把步数或缺省状态不同当成全局身份冲突。
            rows.entry(id).or_default().push(Row {
                product,
                parent,
                busy: busy != 0,
                status,
                steps,
                source,
            });
        }
        databases.push(relative);
    }
    Ok((rows, databases))
}

/// 任一产品目录下是否仍有该会话的对话文件（`.db`、`-wal`、`-shm`、`.pb`）。
/// 有对话文件说明原生会话仍可能存在或运行，不能当作“仅剩残留”处理。
fn native_data_exists(root: &Path, id: &str) -> anyhow::Result<bool> {
    for product in PRODUCTS {
        for suffix in [".db", ".db-wal", ".db-shm", ".pb"] {
            if safe(root, &format!("{product}/conversations/{id}{suffix}"))?.try_exists()? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// 任一产品目录下是否有该会话的 `brain/<id>`、`annotations/<id>.pbtxt` 或 `conversations_precompact/<id>.*` 残留。
fn residue_exists(root: &Path, id: &str) -> anyhow::Result<bool> {
    for product in PRODUCTS {
        for relative in [
            format!("{product}/brain/{id}"),
            format!("{product}/annotations/{id}.pbtxt"),
            format!("{product}/conversations_precompact/{id}.db"),
            format!("{product}/conversations_precompact/{id}.db-wal"),
            format!("{product}/conversations_precompact/{id}.db-shm"),
        ] {
            if safe(root, &relative)?.try_exists()? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(windows)]
fn scan_brain_tree(root_dir: &Path, total_files: &mut usize) -> anyhow::Result<TreeDigest> {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, HANDLE, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY,
            FILE_ATTRIBUTE_REPARSE_POINT, FIND_FIRST_EX_LARGE_FETCH, FindClose, FindExInfoBasic,
            FindExSearchNameMatch, FindFirstFileExW, FindNextFileW, WIN32_FIND_DATAW,
        },
    };
    use windows::core::PCWSTR;

    struct SearchHandle(HANDLE);
    impl Drop for SearchHandle {
        fn drop(&mut self) {
            if self.0 != INVALID_HANDLE_VALUE && !self.0.is_invalid() {
                unsafe {
                    let _ = FindClose(self.0);
                }
            }
        }
    }

    fn walk(
        dir: &Path,
        rel_prefix: &str,
        dir_readonly: bool,
        hasher: &mut Sha256,
        tree_files: &mut usize,
        tree_dirs: &mut usize,
        total_files: &mut usize,
    ) -> anyhow::Result<()> {
        *tree_dirs += 1;
        hasher.update(b"D");
        hasher.update((rel_prefix.len() as u64).to_le_bytes());
        hasher.update(rel_prefix.as_bytes());
        hasher.update([u8::from(dir_readonly)]);

        let mut pattern: Vec<u16> = dir.as_os_str().encode_wide().collect();
        if pattern.last().copied() != Some('\\' as u16) {
            pattern.push('\\' as u16);
        }
        pattern.push('*' as u16);
        pattern.push(0);

        let mut data = WIN32_FIND_DATAW::default();
        let raw = unsafe {
            FindFirstFileExW(
                PCWSTR(pattern.as_ptr()),
                FindExInfoBasic,
                (&mut data as *mut WIN32_FIND_DATAW).cast(),
                FindExSearchNameMatch,
                None,
                FIND_FIRST_EX_LARGE_FETCH,
            )
        };
        let handle = match raw {
            Ok(h) => SearchHandle(h),
            Err(err) if err.code() == ERROR_FILE_NOT_FOUND.into() => return Ok(()),
            Err(err) => return Err(anyhow::Error::new(err).context("无法扫描会话目录")),
        };

        let mut child_dirs: Vec<(String, bool)> = Vec::new();
        let mut child_files: Vec<(String, u64, u64, bool)> = Vec::new();

        loop {
            let name_len = data
                .cFileName
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(data.cFileName.len());
            let name = String::from_utf16(&data.cFileName[..name_len])
                .map_err(|_| anyhow::anyhow!("会话文件名编码无效"))?;
            if name != "." && name != ".." {
                ensure!(
                    !name.contains('/') && !name.contains('\\'),
                    "会话文件名包含非法路径分隔符"
                );
                let attrs = data.dwFileAttributes;
                ensure!(
                    attrs & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
                    "会话数据包含链接或重解析点，未删除"
                );
                ensure!(
                    attrs & FILE_ATTRIBUTE_DEVICE.0 == 0,
                    "会话记录不是可清理的普通文件"
                );
                let is_readonly = attrs & FILE_ATTRIBUTE_READONLY.0 != 0;
                if attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
                    child_dirs.push((name, is_readonly));
                } else {
                    // 对齐 agy 1.5.24 与 WSL 实现：允许清理 brain/<id> 内既有只读普通 artifact 文件
                    // （清扫阶段由 remove_isolated_file 解除只读位，仍严禁符号链接/重解析点/设备文件），
                    // 并将只读标志位计入 TreeDigest 哈希，确保 prepare 至 delete 期间的只读篡改仍触发回滚。
                    let len = ((data.nFileSizeHigh as u64) << 32) | (data.nFileSizeLow as u64);
                    let ft = ((data.ftLastWriteTime.dwHighDateTime as u64) << 32)
                        | (data.ftLastWriteTime.dwLowDateTime as u64);
                    child_files.push((name, len, ft, is_readonly));
                }
            }
            if let Err(err) = unsafe { FindNextFileW(handle.0, &mut data) } {
                if err.code() == ERROR_NO_MORE_FILES.into() {
                    break;
                }
                return Err(anyhow::Error::new(err).context("无法继续扫描会话目录"));
            }
        }
        // 先关闭当前目录枚举句柄再向下递归，保持同时打开句柄数为 O(1)。
        drop(handle);

        child_files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, len, ft, is_readonly) in child_files {
            *total_files += 1;
            ensure!(*total_files < MAX_FILES, "会话文件数量过多");
            *tree_files += 1;
            let child_rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            hasher.update(b"F");
            hasher.update((child_rel.len() as u64).to_le_bytes());
            hasher.update(child_rel.as_bytes());
            hasher.update(len.to_le_bytes());
            hasher.update(ft.to_le_bytes());
            hasher.update([u8::from(is_readonly)]);
        }

        child_dirs.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        for (name, child_readonly) in child_dirs {
            let child_path = dir.join(&name);
            let child_rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            walk(
                &child_path,
                &child_rel,
                child_readonly,
                hasher,
                tree_files,
                tree_dirs,
                total_files,
            )?;
        }
        Ok(())
    }

    let root_meta = fs::symlink_metadata(root_dir)?;
    ensure!(!link(&root_meta), "会话数据包含链接或重解析点，未删除");
    ensure!(root_meta.is_dir(), "会话目录状态异常，未删除");
    let root_readonly = root_meta.permissions().readonly();
    let mut hasher = Sha256::new();
    let mut tree_files = 0usize;
    let mut tree_dirs = 0usize;
    walk(
        root_dir,
        "",
        root_readonly,
        &mut hasher,
        &mut tree_files,
        &mut tree_dirs,
        total_files,
    )?;
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(TreeDigest {
        files: tree_files,
        directories: tree_dirs,
        sha256: hex,
    })
}

#[cfg(not(windows))]
fn scan_brain_tree(root_dir: &Path, total_files: &mut usize) -> anyhow::Result<TreeDigest> {
    use sha2::{Digest, Sha256};
    use std::fmt::Write as _;

    fn walk(
        dir: &Path,
        rel_prefix: &str,
        dir_readonly: bool,
        hasher: &mut Sha256,
        tree_files: &mut usize,
        tree_dirs: &mut usize,
        total_files: &mut usize,
    ) -> anyhow::Result<()> {
        *tree_dirs += 1;
        hasher.update(b"D");
        hasher.update((rel_prefix.len() as u64).to_le_bytes());
        hasher.update(rel_prefix.as_bytes());
        hasher.update([u8::from(dir_readonly)]);

        let mut entries = fs::read_dir(dir)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(|entry| entry.file_name());
        let mut child_dirs = Vec::new();
        for entry in entries {
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("会话文件名编码无效"))?;
            ensure!(
                !name.contains('/') && !name.contains('\\'),
                "会话文件名包含非法路径分隔符"
            );
            let child_path = entry.path();
            let meta = fs::symlink_metadata(&child_path)?;
            ensure!(!link(&meta), "会话数据包含链接或重解析点，未删除");
            let child_rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            if meta.is_dir() {
                child_dirs.push((child_path, child_rel, meta.permissions().readonly()));
            } else {
                ensure!(meta.is_file(), "会话记录不是可清理的普通文件");
                *total_files += 1;
                ensure!(*total_files < MAX_FILES, "会话文件数量过多");
                *tree_files += 1;
                let s = stamp_meta(&meta)?;
                hasher.update(b"F");
                hasher.update((child_rel.len() as u64).to_le_bytes());
                hasher.update(child_rel.as_bytes());
                hasher.update(s.len.to_le_bytes());
                hasher.update(s.modified.to_le_bytes());
                hasher.update([u8::from(meta.permissions().readonly())]);
            }
        }
        for (child_path, child_rel, child_readonly) in child_dirs {
            walk(
                &child_path,
                &child_rel,
                child_readonly,
                hasher,
                tree_files,
                tree_dirs,
                total_files,
            )?;
        }
        Ok(())
    }

    let root_meta = fs::symlink_metadata(root_dir)?;
    ensure!(!link(&root_meta), "会话数据包含链接或重解析点，未删除");
    ensure!(root_meta.is_dir(), "会话目录状态异常，未删除");
    let root_readonly = root_meta.permissions().readonly();
    let mut hasher = Sha256::new();
    let mut tree_files = 0usize;
    let mut tree_dirs = 0usize;
    walk(
        root_dir,
        "",
        root_readonly,
        &mut hasher,
        &mut tree_files,
        &mut tree_dirs,
        total_files,
    )?;
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(TreeDigest {
        files: tree_files,
        directories: tree_dirs,
        sha256: hex,
    })
}

struct Scope {
    root: PathBuf,
    ids: Vec<String>,
    extra_ids: Vec<String>,
    paths: Vec<String>,
    databases: Vec<String>,
    indexes: Vec<Index>,
    busy_ids: Vec<String>,
    step_counts: BTreeMap<String, i64>,
}

/// 解析关联会话范围与忙闲状态；`include_indexes = false` 用于轻量 `discover`，
/// 跳过数千个 `brain/` 文件的扫描与摘要索引预解析，消除删前重复全树遍历。
fn resolve_scope(
    root: &Path,
    id: &str,
    extra_ids: &[String],
    check_idle: bool,
    include_indexes: bool,
) -> anyhow::Result<Scope> {
    identity(id)?;
    let mut normalized_extras = Vec::new();
    for extra in extra_ids {
        identity(extra)?;
        if extra != id && !normalized_extras.contains(extra) {
            normalized_extras.push(extra.clone());
        }
    }
    normalized_extras.sort();
    ensure!(
        !link(&fs::symlink_metadata(root)?),
        "原生数据根目录是链接，未删除"
    );
    let root = root.canonicalize()?;
    let (rows, databases) = rows(&root)?;
    // 「仅剩残留」的原生会话：摘要库已无该 ID 的行，且三个产品目录都没有对话 `.db`/`-wal`/`-shm`/`.pb`，
    // 只可能剩 `brain/<id>`、`annotations/<id>.pbtxt` 或什么都没有。
    // 用户要求（AGY-001）：扫描导入的 AGY 会话在原生索引与对话文件已缺失时仍须能被永久删除，
    // 不能因缺索引永远停在 409。必须保留的约束：
    // 1) 至少读到一个摘要库才能断言“索引缺失”，否则可能是环境/用户目录错误，仍拒绝；
    // 2) 仍有对话文件却缺摘要行时无法确认是否在运行，仍拒绝（本分支不覆盖）；
    // 3) 子会话由其他摘要行的 parent 字段发现，不依赖目标自身的行，仍按下方既有规则逐个核验；
    // 4) 清理范围只限 `brain/<id>`、`annotations/<id>.pbtxt` 与索引文件中该 ID 的条目，占用以 presence 锁为准。
    // 同步修改位置：`native_delete.py` 的 `prepare`（WSL 实现须保持同一规则）与产品规范“各实例统一永久删除”。
    let mut orphans: Vec<String> = Vec::new();
    if !rows.contains_key(id) {
        ensure!(
            !databases.is_empty() && !native_data_exists(&root, id)?,
            "缺少原生会话索引，无法核对关联子会话"
        );
        orphans.push(id.to_owned());
    }
    let mut ids = vec![id.to_owned()];
    // 单轮 `/rewind` 清空重建新原生会话后，被替代的旧原生 ID 一并纳入同一删除计划：
    // 有索引的按正常会话处理；缺索引时与目标同一规则——仍有对话文件则 Fail-Closed 拦截，
    // 仅剩 brain/注释残留则按“仅剩残留”一并清理，磁盘上什么都没有则跳过。
    for extra in &normalized_extras {
        if rows.contains_key(extra) {
            if !ids.contains(extra) {
                ensure!(ids.len() < 4096, "原生子会话关联重复、循环或过多");
                ids.push(extra.clone());
            }
        } else {
            ensure!(
                !native_data_exists(&root, extra)?,
                "被替代的旧原生会话缺少索引，无法确认状态，本次未删除"
            );
            if residue_exists(&root, extra)? && !ids.contains(extra) {
                ensure!(ids.len() < 4096, "原生子会话关联重复、循环或过多");
                ids.push(extra.clone());
                orphans.push(extra.clone());
            }
        }
    }
    let mut cursor = 0;
    while cursor < ids.len() {
        let parent = ids[cursor].clone();
        for (child, copies) in &rows {
            // 发现阶段取全部副本的关联，避免选一个副本后漏掉它尚未同步的子会话。
            if copies.iter().any(|row| row.parent == parent) {
                ensure!(
                    !ids.contains(child) && ids.len() < 4096,
                    "原生子会话关联重复、循环或过多"
                );
                ids.push(child.clone());
            }
        }
        cursor += 1;
    }
    let mut paths = Vec::new();
    let mut busy_ids = Vec::new();
    let mut step_counts: BTreeMap<String, i64> = BTreeMap::new();
    for id in &ids {
        if let Some(copies) = rows.get(id)
            && let Some(max_steps) = copies.iter().map(|r| r.steps).max()
        {
            step_counts.insert(id.clone(), max_steps);
        }
        if orphans.contains(id) {
            // 仅剩残留没有摘要行与对话库可核验执行状态，只能以 presence 锁判断是否仍被原生客户端持有；
            // 被占用按忙碌处理，execute 阶段还会再独占一次 presence 锁。
            let idle = presence_unoccupied(&root, id);
            if !idle {
                busy_ids.push(id.clone());
            }
            ensure!(!check_idle || idle, "会话或关联子会话仍在执行或状态未知");
            if include_indexes {
                // 路径对三个产品目录全部列出（不存在的在 prepare 时跳过），保证 prepare 与 execute 重算结果一致。
                // 对齐 agy 1.5.20 `agy conversations compact`：同步清理 `conversations_precompact/` 下的预压缩备份库。
                for product in PRODUCTS {
                    paths.push(format!("{product}/brain/{id}"));
                    paths.push(format!("{product}/annotations/{id}.pbtxt"));
                    for suffix in [".db", ".db-wal", ".db-shm"] {
                        paths.push(format!("{product}/conversations_precompact/{id}{suffix}"));
                    }
                }
            }
            continue;
        }
        let mut owners = Vec::new();
        for product in PRODUCTS {
            if safe(&root, &format!("{product}/conversations/{id}.db"))?.try_exists()?
                || safe(&root, &format!("{product}/conversations/{id}.pb"))?.try_exists()?
            {
                owners.push(product);
            }
        }
        if owners.is_empty() {
            // 共享 `conversation_summaries.db` 可能被同实例其他活跃 `agy` 进程回写已删会话的幽灵摘要行
            //（如临时侧边闲置退订清盘后的残留索引）：必须先核验连 `.db-wal`/`.db-shm` 在内的全部原生会话文件均已不存在，
            // 且全部摘要副本 `parent` 一致、均非忙碌且 presence 锁空闲，才按孤儿摘要清理摘要行及残留目录。
            ensure!(
                !native_data_exists(&root, id)?,
                "无法唯一定位原生会话数据目录"
            );
            let copies = &rows[id];
            if let Some(first_parent) = copies.first().map(|copy| copy.parent.as_str()) {
                ensure!(
                    copies.iter().all(|copy| copy.parent == first_parent),
                    "目标或关联子会话的父子关联索引互相冲突，本次未删除"
                );
            }
            let summaries_clean = copies.iter().all(|copy| {
                !copy.busy && (copy.status.is_empty() || copy.status == "CASCADE_RUN_STATUS_IDLE")
            });
            let idle = summaries_clean && presence_unoccupied(&root, id);
            if !idle {
                busy_ids.push(id.clone());
            }
            ensure!(!check_idle || idle, "会话或关联子会话仍在执行或状态未知");
            if include_indexes {
                for product in PRODUCTS {
                    paths.push(format!("{product}/brain/{id}"));
                    paths.push(format!("{product}/annotations/{id}.pbtxt"));
                    for suffix in [".db", ".db-wal", ".db-shm"] {
                        paths.push(format!("{product}/conversations_precompact/{id}{suffix}"));
                    }
                }
            }
            continue;
        }
        ensure!(owners.len() == 1, "无法唯一定位原生会话数据目录");
        let product = owners[0];
        let copies = &rows[id];
        let row = copies
            .iter()
            .find(|row| row.product == product)
            .context("原生会话所属目录缺少索引，无法确认状态，本次未删除")?;
        ensure!(
            row.source.is_empty() || row.source == product,
            "原生会话所属目录与索引归属不符，本次未删除"
        );
        ensure!(
            copies.iter().all(|copy| copy.parent == row.parent),
            "目标或关联子会话的父子关联索引互相冲突，本次未删除"
        );
        // 只对本次删除范围校验关联；执行状态以实际数据所属目录为基础，
        // 任何副本明确忙碌或返回未知状态仍阻止删除。副本的空状态不能替代所属目录的空闲证据；
        // 若所属目录自身因原生 `ListConversations` 同步而为空状态且已有步数，则必须经原生 `.db` 占用锁与 `steps` 终态联合核验。
        let replicas_clean = copies.iter().all(|copy| {
            !copy.busy && (copy.status.is_empty() || copy.status == "CASCADE_RUN_STATUS_IDLE")
        });
        let owner_idle = !row.busy
            && (row.status == "CASCADE_RUN_STATUS_IDLE"
                || row.status.is_empty() && (row.steps == 0 || native_db_idle(&root, product, id)));
        let idle = owner_idle && replicas_clean;
        if !idle {
            busy_ids.push(id.clone());
        }
        ensure!(!check_idle || idle, "会话或关联子会话仍在执行或状态未知");
        if include_indexes {
            for suffix in [".db", ".db-wal", ".db-shm", ".pb"] {
                paths.push(format!("{product}/conversations/{id}{suffix}"));
            }
            // 对齐 agy 1.5.20 `agy conversations compact`：删除会话时一并清理预压缩备份库，避免残留孤立备份。
            for suffix in [".db", ".db-wal", ".db-shm"] {
                paths.push(format!("{product}/conversations_precompact/{id}{suffix}"));
            }
            paths.push(format!("{product}/brain/{id}"));
            paths.push(format!("{product}/annotations/{id}.pbtxt"));
        }
    }
    let mut indexes = Vec::new();
    if include_indexes {
        for product in PRODUCTS {
            for (tail, kind) in [
                ("jetbox_summaries_proto.pb", "proto"),
                ("cache/conversation_metadata.json", "json"),
            ] {
                let relative = format!("{product}/{tail}");
                let path = safe(&root, &relative)?;
                if path.try_exists()? {
                    filter_index(kind, &read(&path)?, &ids)?;
                    indexes.push(Index {
                        path: relative,
                        kind: kind.into(),
                        stamp: stamp(&path)?,
                    });
                }
            }
        }
    }
    Ok(Scope {
        root,
        ids,
        extra_ids: normalized_extras,
        paths,
        databases,
        indexes,
        busy_ids,
        step_counts,
    })
}

fn prepare(root: &Path, id: &str, extra_ids: &[String], check_idle: bool) -> anyhow::Result<Plan> {
    if !check_idle {
        // 轻量 discover 仅需返回 ids/busyIds/databases/stepCounts，不扫描 brain 目录或解析大索引；
        // discover_only=true 会阻止该计划直接进入 execute()。
        let scope = resolve_scope(root, id, extra_ids, false, false)?;
        return Ok(Plan {
            root: scope.root,
            ids: scope.ids,
            extra_ids: scope.extra_ids,
            paths: Vec::new(),
            files: BTreeMap::new(),
            brain_trees: BTreeMap::new(),
            directories: Vec::new(),
            indexes: Vec::new(),
            databases: scope.databases,
            busy_ids: scope.busy_ids,
            step_counts: scope.step_counts,
            discover_only: true,
        });
    }
    let scope = resolve_scope(root, id, extra_ids, true, true)?;
    let mut plan = Plan {
        root: scope.root.clone(),
        ids: scope.ids,
        extra_ids: scope.extra_ids,
        paths: scope.paths.clone(),
        files: BTreeMap::new(),
        brain_trees: BTreeMap::new(),
        directories: Vec::new(),
        indexes: scope.indexes,
        databases: scope.databases,
        busy_ids: scope.busy_ids,
        step_counts: scope.step_counts,
        discover_only: false,
    };
    let mut total_files = 0usize;
    for relative in &scope.paths {
        let path = safe(&plan.root, relative)?;
        if !path.try_exists()? {
            continue;
        }
        let meta = fs::symlink_metadata(&path)?;
        ensure!(!link(&meta), "会话数据包含链接或重解析点，未删除");
        if meta.is_dir() {
            let digest = scan_brain_tree(&path, &mut total_files)?;
            plan.brain_trees.insert(relative.clone(), digest);
        } else {
            ensure!(
                meta.is_file() && !meta.permissions().readonly(),
                "会话记录不是可清理的普通文件"
            );
            total_files += 1;
            ensure!(total_files < MAX_FILES, "会话文件数量过多");
            plan.files.insert(relative.clone(), stamp_meta(&meta)?);
        }
    }
    Ok(plan)
}

struct Lease {
    file: File,
    #[cfg(not(windows))]
    path: PathBuf,
}
impl Lease {
    fn acquire(path: PathBuf) -> anyhow::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 同时请求 DELETE，之后经同一排他句柄删除，不能在关句柄与删除之间放开抢占窗口。
            options.access_mode(0x8000_0000 | 0x0001_0000).share_mode(0);
        }
        let file = options
            .open(&path)
            .context("会话文件仍被其他进程占用或无法核对权限，未删除")?;
        #[cfg(not(windows))]
        fs2::FileExt::try_lock_exclusive(&file)?;
        Ok(Self {
            file,
            #[cfg(not(windows))]
            path,
        })
    }
    fn delete(self) -> anyhow::Result<()> {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::{
                Foundation::{BOOLEAN, HANDLE},
                Storage::FileSystem::{
                    FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
                },
            };
            let info = FILE_DISPOSITION_INFO {
                DeleteFile: BOOLEAN(1),
            };
            unsafe {
                SetFileInformationByHandle(
                    HANDLE(self.file.as_raw_handle()),
                    FileDispositionInfo,
                    (&info as *const FILE_DISPOSITION_INFO).cast(),
                    std::mem::size_of_val(&info) as u32,
                )?;
            }
        }
        #[cfg(not(windows))]
        fs::remove_file(&self.path)?;
        drop(self);
        Ok(())
    }
}

/// 只读核对 `plan.paths` 中目标及关联子会话的实体原生文件与目录是否已全部删除；
/// 返回 `Ok(None)` 表示实体数据已清空，返回 `Ok(Some(relative))` 表示首个仍存在的残留路径。
///
/// 用户要求（2026-12-07）：点击删除 Antigravity 会话必须能稳定完成且速度正常，不能因本机同时运行的其他 `agy`
/// 进程持续将内存全量 `SummariesState` 写回共享 `conversation_summaries.db` / `jetbox_summaries_proto.pb`
/// 而导致 `verify` 误报失败或永久卡死在 `pending/unknown`。
/// 必须保留的约束：
/// 1) 仍严格逐项核对 `plan.paths`（主会话与全部后代的 `conversations/*.db/.db-wal/.db-shm/.pb`、
///    `conversations_precompact/*`、`brain/<id>`、`annotations/<id>.pbtxt`），任一实体文件/目录尚存均判定未删除；
/// 2) 共享摘要库与 proto/json 索引在 `execute` 阶段仍尽力清理，Elves 会话发现另由 `deletion_guards` 阻断幽灵摘要重导入；
/// 3) 本函数保持纯只读无副作用；同步核对 `native_delete.py` 的 `verify_remaining`（Antigravity 分支）与产品规范“各实例统一永久删除”。
fn verify_remaining(plan: &Plan) -> anyhow::Result<Option<String>> {
    ensure!(!plan.discover_only, "仅发现计划不能用于删除结果核对");
    for relative in &plan.paths {
        if safe(&plan.root, relative)?.try_exists()? {
            return Ok(Some(relative.clone()));
        }
    }
    Ok(None)
}

/// 尽力从共享原生索引（`jetbox_summaries_proto.pb`、`cache/conversation_metadata.json`）移除本次删除的会话 ID：
/// 每次尝试读取最新文件并按 CAS 原子写回，既不因其他活跃 `agy` 进程并发更新无关会话而丢失他人写入或中断删除，
/// 也不在目标条目本就不存在时做无效磁盘写。同步核对 `native_delete.py` 的 `clean_agy_index_best_effort`。
fn clean_shared_index_best_effort(root: &Path, index: &Index, ids: &[String]) {
    let Ok(path) = safe(root, &index.path) else {
        return;
    };
    for attempt in 0..3 {
        let retry = || {
            if attempt < 2 {
                std::thread::sleep(Duration::from_millis(20 * (attempt as u64 + 1)));
            }
        };
        match path.try_exists() {
            Ok(false) => return,
            Ok(true) => {}
            Err(_) => {
                retry();
                continue;
            }
        }
        let (Ok(before), Ok(bytes)) = (stamp(&path), read(&path)) else {
            retry();
            continue;
        };
        let Ok(filtered) = filter_index(&index.kind, &bytes, ids) else {
            retry();
            continue;
        };
        let unchanged = if index.kind == "proto" {
            filtered == bytes
        } else {
            serde_json::from_slice::<Value>(&bytes).ok()
                == serde_json::from_slice::<Value>(&filtered).ok()
        };
        if unchanged {
            return;
        }
        if stamp(&path).ok().as_ref() == Some(&before)
            && crate::settings::atomic_write(&path, &filtered).is_ok()
        {
            return;
        }
        retry();
    }
}

fn retry_fs_op<F>(mut op: F) -> std::io::Result<()>
where
    F: FnMut() -> std::io::Result<()>,
{
    let mut last = None;
    for attempt in 0..4 {
        match op() {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) if attempt < 3 => {
                // Windows 实时防护过滤驱动可能短暂持有刚扫描的文件句柄，做极短退避重试。
                last = Some(err);
                std::thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last.unwrap())
}

/// 进程内协调 `.elves-deleting` 目录与 `.lock` 文件的元操作（仅在建批次、收锁、删空目录时短时持有），
/// 消除启动兜底线程 `sweep_stale_trash`、前台 `StagingGuard::create` 与后台 `cleanup_trash_batch` 之间的竞态。
fn trash_coord_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn remove_isolated_file(path: &Path, meta: &fs::Metadata) -> anyhow::Result<()> {
    if meta.permissions().readonly() {
        let mut perms = meta.permissions();
        perms.set_readonly(false);
        let _ = fs::set_permissions(path, perms);
    }
    retry_fs_op(|| fs::remove_file(path))?;
    Ok(())
}

/// 解除已隔离非链接目录的只读限制，避免 Windows `RemoveDirectoryW` 对 `FILE_ATTRIBUTE_READONLY` 目录报
/// `ERROR_ACCESS_DENIED` 或 Unix 对 `0o555` 目录删除子项报 `EACCES` 导致 `.elves-deleting/` 永久残留。
fn clear_isolated_dir_readonly(dir: &Path, meta: &fs::Metadata) {
    #[cfg(windows)]
    {
        if meta.permissions().readonly() {
            let mut perms = meta.permissions();
            perms.set_readonly(false);
            let _ = fs::set_permissions(dir, perms);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        if (mode & 0o700) != 0o700 {
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode | 0o700));
        }
    }
}

/// 递归删除已隔离暂存目录，绝不跟随符号链接或重解析点。
fn remove_tree_no_follow(dir: &Path) -> anyhow::Result<()> {
    let meta = match fs::symlink_metadata(dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    ensure!(!link(&meta), "暂存清理目录包含链接或重解析点，停止清理");
    if !meta.is_dir() {
        remove_isolated_file(dir, &meta)?;
        return Ok(());
    }
    clear_isolated_dir_readonly(dir, &meta);
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let child = entry.path();
        let child_meta = match fs::symlink_metadata(&child) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
        };
        ensure!(
            !link(&child_meta),
            "暂存清理目录包含链接或重解析点，停止清理"
        );
        if child_meta.is_dir() {
            remove_tree_no_follow(&child)?;
        } else {
            remove_isolated_file(&child, &child_meta)?;
        }
    }
    retry_fs_op(|| fs::remove_dir(dir))?;
    Ok(())
}

struct TrashJob {
    trash_root: PathBuf,
    batch_dir: PathBuf,
    lock_path: PathBuf,
    lock_file: File,
}

fn cleanup_trash_batch(job: TrashJob) -> anyhow::Result<()> {
    let TrashJob {
        trash_root,
        batch_dir,
        lock_path,
        lock_file,
    } = job;
    let res = remove_tree_no_follow(&batch_dir);
    let _coord = trash_coord_lock().lock().unwrap_or_else(|e| e.into_inner());
    let _ = fs2::FileExt::unlock(&lock_file);
    drop(lock_file);
    if res.is_ok() {
        let _ = retry_fs_op(|| fs::remove_file(&lock_path));
        let _ = fs::remove_dir(&trash_root);
    }
    res
}

fn enqueue_trash_cleanup(job: TrashJob) {
    static WORKER: OnceLock<mpsc::Sender<TrashJob>> = OnceLock::new();
    let tx = WORKER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<TrashJob>();
        let _ = std::thread::Builder::new()
            .name("elves-agy-trash-cleanup".into())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    if let Err(err) = cleanup_trash_batch(job) {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "antigravity.trash_cleanup_failed",
                            json!({"error": format!("{err:#}")}),
                        );
                    }
                }
            });
        tx
    });
    if let Err(mpsc::SendError(job)) = tx.send(job) {
        let _ = cleanup_trash_batch(job);
    }
}

/// 清扫上次进程异常退出时遗留在 `<root>/.elves-deleting/` 下的已隔离目录。
/// 通过 `<nonce>.lock` 排他锁跳过任何正在执行或正在后台清扫的活跃批次，
/// 并经 `trash_coord_lock` 与 `StagingGuard::create` / `cleanup_trash_batch` 协同避免目录与锁竞态。
pub(crate) fn sweep_stale_trash(root: &Path) {
    let Ok(root_meta) = fs::symlink_metadata(root) else {
        return;
    };
    if !root_meta.is_dir() || link(&root_meta) {
        return;
    }
    let Ok(canonical_root) = root.canonicalize() else {
        return;
    };
    let Ok(trash_root) = safe(&canonical_root, TRASH_ROOT_DIR) else {
        return;
    };

    // 第一阶段：在短时协调锁下枚举候选批次并抢占可清理批次的排他锁，不阻塞大目录递归删除。
    let claimed: Vec<(PathBuf, PathBuf, File)> = {
        let _coord = trash_coord_lock().lock().unwrap_or_else(|e| e.into_inner());
        let Ok(trash_meta) = fs::symlink_metadata(&trash_root) else {
            return;
        };
        if !trash_meta.is_dir() || link(&trash_meta) {
            return;
        }
        let Ok(entries) = fs::read_dir(&trash_root) else {
            return;
        };
        let mut nonces: BTreeSet<String> = BTreeSet::new();
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let candidate = name.strip_suffix(".lock").unwrap_or(&name);
            if uuid::Uuid::parse_str(candidate).is_ok() {
                nonces.insert(candidate.to_owned());
            }
        }
        let mut claimed = Vec::new();
        for nonce in nonces {
            let lock_path = trash_root.join(format!("{nonce}.lock"));
            let batch_dir = trash_root.join(&nonce);
            // 优先打开已有 .lock；仅在存在无锁遗留 batch_dir 时才新建 .lock，避免重建刚删完的锁文件。
            let lock_file = match OpenOptions::new().read(true).write(true).open(&lock_path) {
                Ok(file) => file,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    if !batch_dir.exists() {
                        continue;
                    }
                    match OpenOptions::new()
                        .create_new(true)
                        .read(true)
                        .write(true)
                        .open(&lock_path)
                    {
                        Ok(file) => file,
                        Err(_) => continue,
                    }
                }
                Err(_) => continue,
            };
            if fs2::FileExt::try_lock_exclusive(&lock_file).is_err() {
                continue;
            }
            claimed.push((batch_dir, lock_path, lock_file));
        }
        claimed
    };

    // 第二阶段：在协调锁外递归删除已锁定批次目录，避免阻塞前台新删除创建暂存区。
    let mut results = Vec::with_capacity(claimed.len());
    for (batch_dir, lock_path, lock_file) in claimed {
        let res = if batch_dir.exists() {
            remove_tree_no_follow(&batch_dir)
        } else {
            Ok(())
        };
        results.push((res.is_ok(), lock_path, lock_file));
    }

    // 第三阶段：重新持有短时协调锁释放锁文件并尝试删除空的 `.elves-deleting`。
    let _coord = trash_coord_lock().lock().unwrap_or_else(|e| e.into_inner());
    for (ok, lock_path, lock_file) in results {
        let _ = fs2::FileExt::unlock(&lock_file);
        drop(lock_file);
        if ok {
            let _ = retry_fs_op(|| fs::remove_file(&lock_path));
        }
    }
    let _ = fs::remove_dir(&trash_root);
}

struct StagingGuard {
    trash_root: PathBuf,
    batch_dir: PathBuf,
    lock_path: PathBuf,
    lock_file: Option<File>,
    moved: Vec<(PathBuf, PathBuf)>,
    committed: bool,
}

impl StagingGuard {
    fn create(root: &Path) -> anyhow::Result<Self> {
        let _coord = trash_coord_lock().lock().unwrap_or_else(|e| e.into_inner());
        let trash_root = safe(root, TRASH_ROOT_DIR)?;
        fs::create_dir_all(&trash_root)?;
        ensure!(
            !link(&fs::symlink_metadata(&trash_root)?),
            "暂存清理目录包含链接或重解析点，未删除"
        );
        let nonce = uuid::Uuid::new_v4().to_string();
        let lock_path = trash_root.join(format!("{nonce}.lock"));
        let lock_file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&lock_path)?;
        fs2::FileExt::try_lock_exclusive(&lock_file).context("无法锁定删除暂存批次")?;
        let batch_dir = trash_root.join(&nonce);
        fs::create_dir(&batch_dir)?;
        Ok(Self {
            trash_root,
            batch_dir,
            lock_path,
            lock_file: Some(lock_file),
            moved: Vec::new(),
            committed: false,
        })
    }

    fn stage_dir(&mut self, src: PathBuf, index: usize) -> anyhow::Result<PathBuf> {
        let dst = self.batch_dir.join(format!("tree-{index}"));
        fs::rename(&src, &dst).context("会话目录仍被其他进程占用或无法隔离，未删除")?;
        self.moved.push((src, dst.clone()));
        Ok(dst)
    }

    /// 预提交阶段任一核验失败时，按逆序把已移入暂存区的 `brain/<id>` 原子还原回原路径。
    /// 若还原全部成功则磁盘零残留变化；若任一还原失败则强制标记 `changed = true`（Fail-Closed），
    /// 并标记 `committed = true` 阻止 `Drop` 二次误删锁文件。
    fn rollback(&mut self, changed: &mut bool) {
        if self.committed {
            return;
        }
        let mut all_restored = true;
        for (src, dst) in self.moved.drain(..).rev() {
            if retry_fs_op(|| fs::rename(&dst, &src)).is_err() {
                all_restored = false;
            }
        }
        self.committed = true;
        if !all_restored {
            *changed = true;
            if let Some(lock_file) = self.lock_file.take() {
                let _ = fs2::FileExt::unlock(&lock_file);
                drop(lock_file);
            }
            return;
        }
        let _coord = trash_coord_lock().lock().unwrap_or_else(|e| e.into_inner());
        let _ = fs::remove_dir(&self.batch_dir);
        if let Some(lock_file) = self.lock_file.take() {
            let _ = fs2::FileExt::unlock(&lock_file);
            drop(lock_file);
        }
        let _ = fs::remove_file(&self.lock_path);
        let _ = fs::remove_dir(&self.trash_root);
    }

    fn commit(mut self) -> TrashJob {
        self.committed = true;
        TrashJob {
            trash_root: self.trash_root.clone(),
            batch_dir: self.batch_dir.clone(),
            lock_path: self.lock_path.clone(),
            lock_file: self.lock_file.take().expect("staging lock already taken"),
        }
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        if !self.committed {
            let mut ignored = false;
            self.rollback(&mut ignored);
        }
    }
}

fn execute(plan: &Plan, defer_trash_cleanup: bool, changed: &mut bool) -> anyhow::Result<bool> {
    ensure!(!plan.discover_only, "删除计划未完整准备，本次未删除");
    let scope = resolve_scope(&plan.root, &plan.ids[0], &plan.extra_ids, true, true)?;
    fn index_targets(indexes: &[Index]) -> Vec<(&str, &str)> {
        indexes
            .iter()
            .map(|item| (item.path.as_str(), item.kind.as_str()))
            .collect()
    }
    // 共享索引（`jetbox_summaries_proto.pb`、`cache/conversation_metadata.json`）由同机全部活跃 `agy` 进程共用，
    // 这里仍经 `resolve_scope` 校验索引格式未损坏且目标路径列表一致，但不因无关会话更新了共享索引 mtime/len 而中止删除。
    // 同步核对 `native_delete.py` 的 `execute`（Antigravity 分支）。
    ensure!(
        scope.root == plan.root
            && scope.ids == plan.ids
            && scope.extra_ids == plan.extra_ids
            && scope.paths == plan.paths
            && scope.databases == plan.databases
            && index_targets(&scope.indexes) == index_targets(&plan.indexes)
            && scope.busy_ids.is_empty(),
        "删除前会话数据已变化，本次未删除"
    );

    // 核对 plan.paths 中当前存在的文件/目录集合与 plan.files / plan.brain_trees 完全一致，
    // 防止在 prepare 到 execute 之间出现新文件（如新生成的 -wal/-shm）、新目录或类型变更。
    let mut existing_files = BTreeSet::new();
    let mut existing_dirs = BTreeSet::new();
    for relative in &plan.paths {
        let path = safe(&plan.root, relative)?;
        if !path.try_exists()? {
            continue;
        }
        let meta = fs::symlink_metadata(&path)?;
        ensure!(!link(&meta), "会话数据包含链接或重解析点，未删除");
        if meta.is_dir() {
            existing_dirs.insert(relative.clone());
        } else {
            ensure!(
                meta.is_file() && !meta.permissions().readonly(),
                "会话记录不是可清理的普通文件"
            );
            existing_files.insert(relative.clone());
        }
    }
    ensure!(
        existing_files.len() == plan.files.len()
            && existing_files
                .iter()
                .all(|rel| plan.files.contains_key(rel))
            && existing_dirs.len() == plan.brain_trees.len()
            && existing_dirs
                .iter()
                .all(|rel| plan.brain_trees.contains_key(rel)),
        "删除前会话数据已变化，本次未删除"
    );

    let mut presence = Vec::new();
    for product in PRODUCTS {
        for id in &plan.ids {
            let path = safe(&plan.root, &format!("{product}/presence/{id}.lock"))?;
            if path.try_exists()? {
                let file = OpenOptions::new().read(true).write(true).open(path)?;
                fs2::FileExt::try_lock_exclusive(&file).context("原生会话仍被其他客户端占用")?;
                presence.push(file);
            }
        }
    }

    let mut leases = Vec::with_capacity(plan.files.len());
    for (relative, expected) in &plan.files {
        let path = safe(&plan.root, relative)?;
        ensure!(&stamp(&path)? == expected, "会话文件已变化，未删除");
        let lease = Lease::acquire(path)?;
        // 持有排他句柄后再核对文件元数据，消除 prepare 核验至加锁之间的并发写入窗口。
        ensure!(
            &stamp_meta(&lease.file.metadata()?)? == expected,
            "会话文件已变化，未删除"
        );
        leases.push(lease);
    }
    for relative in &plan.paths {
        if (relative.ends_with(".db-wal") || relative.ends_with(".db-shm"))
            && !plan.files.contains_key(relative)
            && safe(&plan.root, relative)?.try_exists()?
        {
            anyhow::bail!("会话文件已变化，未删除");
        }
    }

    // 针对 `brain/<id>` 采用同盘原子改名隔离 + 隔离后单遍快速摘要复核：
    // 先于 `conversation_summaries.db` 写事务执行，避免持有共享摘要库写锁扫描数千个文件导致其他活跃 `agy` 进程积压抢写；
    // 预提交阶段任一核验（含下方数据库空闲复核）失败均原子回滚原目录（`changed = false`）。
    let mut staging: Option<StagingGuard> = None;
    let mut staged_files = 0usize;
    if !plan.brain_trees.is_empty() {
        let mut guard = StagingGuard::create(&plan.root)?;
        let mut total_files = plan.files.len();
        let stage_result: anyhow::Result<()> = (|| {
            for (idx, (relative, expected_digest)) in plan.brain_trees.iter().enumerate() {
                let src = safe(&plan.root, relative)?;
                let dst = guard.stage_dir(src, idx)?;
                let actual = scan_brain_tree(&dst, &mut total_files)?;
                ensure!(actual == *expected_digest, "会话文件已变化，未删除");
                staged_files += actual.files;
            }
            Ok(())
        })();
        if let Err(err) = stage_result {
            guard.rollback(changed);
            return Err(err);
        }
        staging = Some(guard);
    }

    // 对共享 `conversation_summaries.db` 设置短等待超时（1500ms），避免因其他活跃 `agy` 进程毫秒级摘要提交误报 SQLITE_BUSY；
    // 仍严格在 `BEGIN IMMEDIATE` 内复核本次删除目标全部空闲，任一失败先回滚已暂存 `brain/` 目录再返回 `changed = false`。
    let db_prepare_result: anyhow::Result<Vec<Connection>> = (|| {
        let mut databases = Vec::new();
        for relative in &plan.databases {
            let db = Connection::open_with_flags(
                safe(&plan.root, relative)?,
                OpenFlags::SQLITE_OPEN_READ_WRITE,
            )?;
            db.busy_timeout(Duration::from_millis(1500))?;
            db.execute_batch("BEGIN IMMEDIATE")?;
            for id in &plan.ids {
                let mut stmt = db.prepare(
                    "SELECT not_fully_idle,status FROM conversation_summaries WHERE conversation_id=?",
                )?;
                let mut rows = stmt.query([id])?;
                if let Some(row) = rows.next()? {
                    let busy: i64 = row.get(0)?;
                    let status: String = row.get(1)?;
                    ensure!(
                        busy == 0 && (status.is_empty() || status == "CASCADE_RUN_STATUS_IDLE"),
                        "会话或关联子会话仍在执行或状态未知"
                    );
                }
            }
            databases.push(db);
        }
        Ok(databases)
    })();
    let databases = match db_prepare_result {
        Ok(databases) => databases,
        Err(err) => {
            if let Some(mut guard) = staging {
                guard.rollback(changed);
            }
            return Err(err);
        }
    };

    *changed = true;
    let trash_job = staging.map(StagingGuard::commit);

    for db in &databases {
        for id in &plan.ids {
            db.execute(
                "DELETE FROM conversation_summaries WHERE conversation_id=?",
                params![id],
            )?;
        }
        db.execute_batch("COMMIT")?;
    }
    drop(databases);
    for lease in leases {
        lease.delete()?;
    }
    drop(presence);
    for index in &plan.indexes {
        clean_shared_index_best_effort(&plan.root, index, &plan.ids);
    }
    if let Some(remaining) = verify_remaining(plan)? {
        anyhow::bail!("删除后的原生会话数据核对未通过（残留：{remaining}）");
    }

    let mut deferred_trash = false;
    if let Some(job) = trash_job {
        if defer_trash_cleanup && staged_files >= DEFER_TRASH_FILE_THRESHOLD {
            enqueue_trash_cleanup(job);
            deferred_trash = true;
        } else {
            cleanup_trash_batch(job)?;
        }
    }
    Ok(deferred_trash)
}

pub(crate) fn call(root: &Path, request: Value) -> Value {
    let mut changed = false;
    let answer = (|| -> anyhow::Result<Value> {
        let action = request["action"].as_str().context("缺少删除操作")?;
        if matches!(action, "prepare" | "discover") {
            let extra_ids: Vec<String> = match request.get("extraNativeIds") {
                None | Some(Value::Null) => Vec::new(),
                Some(raw) => serde_json::from_value(raw.clone())?,
            };
            return Ok(
                json!({"ok":true,"plan":prepare(root, request["nativeId"].as_str().context("缺少原生会话 ID")?, &extra_ids, action == "prepare")?}),
            );
        }
        let plan: Plan = serde_json::from_value(request["plan"].clone())?;
        ensure!(plan.root == root.canonicalize()?, "删除目标所属环境已变化");
        ensure!(
            !plan.ids.is_empty() && plan.ids.len() <= 4096 && plan.extra_ids.len() <= 4096,
            "删除目标数量无效"
        );
        for id in plan.ids.iter().chain(plan.extra_ids.iter()) {
            identity(id)?;
        }
        if action == "verify" {
            let remaining = verify_remaining(&plan)?;
            let mut reply = json!({"ok":true,"deleted":remaining.is_none()});
            if let Some(path) = remaining {
                reply["remainingPath"] = json!(path);
            }
            return Ok(reply);
        }
        ensure!(action == "delete", "未知删除操作");
        let defer_trash_cleanup = request["deferTrashCleanup"] == true;
        let deferred_trash = execute(&plan, defer_trash_cleanup, &mut changed)?;
        Ok(json!({"ok":true,"deleted":true,"deferredTrash":deferred_trash}))
    })();
    answer.unwrap_or_else(|e| json!({"ok":false,"changed":changed,"message":format!("{e:#}")}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn make_proto_entry(id: &str) -> Vec<u8> {
        let mut value = vec![10, id.len() as u8];
        value.extend_from_slice(id.as_bytes());
        value.extend_from_slice(&[18, 2, 8, 7]);
        let mut entry = vec![10, value.len() as u8];
        entry.extend(value);
        entry
    }

    fn build_tree_fixture(
        session_count: usize,
        steps_per_session: usize,
        logs_per_session: usize,
    ) -> (tempfile::TempDir, PathBuf, Vec<String>) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("gemini");
        let data = root.join("antigravity-cli");
        fs::create_dir_all(data.join("conversations")).unwrap();
        fs::create_dir_all(data.join("annotations")).unwrap();
        fs::create_dir_all(data.join("cache")).unwrap();
        let ids: Vec<String> = (0..session_count)
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        let db = Connection::open(data.join("conversation_summaries.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                parent_conversation_id TEXT,
                not_fully_idle INTEGER,
                status TEXT,
                step_count INTEGER,
                app_data_dir TEXT
            )",
        )
        .unwrap();
        let mut cache = json!({"version":7,"conversations":{}});
        let mut proto = Vec::new();
        for (idx, id) in ids.iter().enumerate() {
            let parent = if idx == 0 { "" } else { ids[0].as_str() };
            db.execute(
                "INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity-cli')",
                params![id, parent],
            )
            .unwrap();
            fs::write(
                data.join("conversations").join(format!("{id}.db")),
                format!("db-{id}"),
            )
            .unwrap();
            let brain = data.join("brain").join(id);
            let steps_root = brain.join(".system_generated").join("steps");
            let logs_root = brain.join(".system_generated").join("logs");
            fs::create_dir_all(&steps_root).unwrap();
            fs::create_dir_all(&logs_root).unwrap();
            for st in 0..steps_per_session {
                let sdir = steps_root.join(st.to_string());
                fs::create_dir_all(&sdir).unwrap();
                fs::write(sdir.join("output.txt"), b"step output payload").unwrap();
            }
            for lg in 0..logs_per_session {
                fs::write(logs_root.join(format!("{lg:04}.jsonl")), b"{\"ok\":true}\n").unwrap();
            }
            cache["conversations"][id] = json!({"summary":{"ID":id}});
            proto.extend(make_proto_entry(id));
        }
        drop(db);
        fs::write(data.join("jetbox_summaries_proto.pb"), proto).unwrap();
        fs::write(
            data.join("cache/conversation_metadata.json"),
            serde_json::to_vec(&cache).unwrap(),
        )
        .unwrap();
        (temp, root, ids)
    }

    #[test]
    fn discover_is_lightweight_and_cannot_execute() {
        let (_temp, root, ids) = build_tree_fixture(2, 40, 10);
        let discovered = call(&root, json!({"action":"discover","nativeId":ids[0]}));
        assert_eq!(discovered["ok"], true, "{discovered}");
        assert_eq!(discovered["plan"]["discoverOnly"], true);
        assert_eq!(discovered["plan"]["ids"].as_array().unwrap().len(), 2);
        assert!(discovered["plan"]["files"].as_object().unwrap().is_empty());
        assert!(discovered["plan"].get("brainTrees").is_none());
        assert!(discovered["plan"]["paths"].as_array().unwrap().is_empty());

        let blocked = call(&root, json!({"action":"delete","plan":discovered["plan"]}));
        assert_eq!(blocked["ok"], false);
        assert_eq!(blocked["changed"], false);
        let verified = call(&root, json!({"action":"verify","plan":discovered["plan"]}));
        assert_eq!(
            verified["ok"], false,
            "discoverOnly 计划不能通过 verify 核对: {verified}"
        );
        assert!(
            root.join("antigravity-cli/conversations")
                .join(format!("{}.db", ids[0]))
                .exists()
        );
    }

    /// 为“仅剩残留”的会话补 brain、注释和两个索引中的条目；不创建摘要行和对话文件。
    fn add_residue(data: &Path, id: &str) {
        let logs = data.join("brain").join(id).join(".system_generated/logs");
        fs::create_dir_all(&logs).unwrap();
        fs::write(logs.join("transcript.jsonl"), b"{\"ok\":true}\n").unwrap();
        fs::write(data.join("annotations").join(format!("{id}.pbtxt")), b"a").unwrap();
        let proto_path = data.join("jetbox_summaries_proto.pb");
        let mut proto = fs::read(&proto_path).unwrap();
        proto.extend(make_proto_entry(id));
        fs::write(&proto_path, proto).unwrap();
        let cache_path = data.join("cache/conversation_metadata.json");
        let mut cache: Value = serde_json::from_slice(&fs::read(&cache_path).unwrap()).unwrap();
        cache["conversations"][id] = json!({"summary":{"ID":id}});
        fs::write(&cache_path, serde_json::to_vec(&cache).unwrap()).unwrap();
    }

    fn add_summary_row(data: &Path, id: &str, parent: &str) {
        let db = Connection::open(data.join("conversation_summaries.db")).unwrap();
        db.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,0,'CASCADE_RUN_STATUS_IDLE',2,'antigravity-cli')",
            params![id, parent],
        )
        .unwrap();
    }

    #[test]
    fn residue_only_session_without_index_or_conversation_files_can_be_deleted() {
        // AGY-001：摘要行与对话文件都已缺失、只剩 brain/注释/索引条目的扫描导入会话必须能被永久删除。
        let (_temp, root, ids) = build_tree_fixture(2, 2, 1);
        let data = root.join("antigravity-cli");
        let orphan = uuid::Uuid::new_v4().to_string();
        add_residue(&data, &orphan);

        let discovered = call(&root, json!({"action":"discover","nativeId":orphan}));
        assert_eq!(discovered["ok"], true, "{discovered}");
        assert_eq!(discovered["plan"]["ids"], json!([orphan]));
        assert_eq!(discovered["plan"]["busyIds"], json!([]));

        let prepared = call(&root, json!({"action":"prepare","nativeId":orphan}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"], json!([orphan]));
        let brain_key = format!("antigravity-cli/brain/{orphan}");
        assert!(prepared["plan"]["brainTrees"].get(&brain_key).is_some());
        assert!(
            prepared["plan"]["files"]
                .get(format!("antigravity-cli/annotations/{orphan}.pbtxt"))
                .is_some()
        );

        let deleted = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(
            call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"],
            true
        );
        assert!(!data.join("brain").join(&orphan).exists());
        assert!(
            !data
                .join("annotations")
                .join(format!("{orphan}.pbtxt"))
                .exists()
        );
        assert!(
            !fs::read_to_string(data.join("cache/conversation_metadata.json"))
                .unwrap()
                .contains(&orphan)
        );
        assert!(
            !String::from_utf8_lossy(&fs::read(data.join("jetbox_summaries_proto.pb")).unwrap())
                .contains(&orphan)
        );
        // 范围外的会话及其摘要行、对话文件、brain 不受影响。
        for id in &ids {
            assert!(data.join("conversations").join(format!("{id}.db")).exists());
            assert!(data.join("brain").join(id).exists());
        }
        let db = Connection::open(data.join("conversation_summaries.db")).unwrap();
        let count: i64 = db
            .query_row("SELECT count(*) FROM conversation_summaries", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn session_with_nothing_on_disk_but_readable_index_is_removed_without_file_changes() {
        let (_temp, root, ids) = build_tree_fixture(1, 1, 1);
        let gone = uuid::Uuid::new_v4().to_string();
        let prepared = call(&root, json!({"action":"prepare","nativeId":gone}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"], json!([gone]));
        let deleted = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert!(
            root.join("antigravity-cli/conversations")
                .join(format!("{}.db", ids[0]))
                .exists()
        );
    }

    #[test]
    fn missing_index_still_rejected_when_conversation_file_or_summary_database_is_absent() {
        let (_temp, root, _ids) = build_tree_fixture(1, 1, 1);
        let data = root.join("antigravity-cli");
        // 仍有对话文件却没有摘要行：无法确认是否在运行，保持 Fail-Closed。
        let with_db = uuid::Uuid::new_v4().to_string();
        add_residue(&data, &with_db);
        fs::write(
            data.join("conversations").join(format!("{with_db}.db")),
            b"db",
        )
        .unwrap();
        for action in ["discover", "prepare"] {
            let reply = call(&root, json!({"action":action,"nativeId":with_db}));
            assert_eq!(reply["ok"], false, "{action}: {reply}");
            assert!(
                reply["message"]
                    .as_str()
                    .unwrap()
                    .contains("缺少原生会话索引"),
                "{reply}"
            );
        }
        assert!(data.join("brain").join(&with_db).exists());

        // 一个摘要库都读不到时无法断言“索引缺失”（可能是环境或用户目录错误），同样拒绝。
        let temp = tempfile::tempdir().unwrap();
        let bare = temp.path().join("gemini");
        let lone = uuid::Uuid::new_v4().to_string();
        fs::create_dir_all(bare.join("antigravity-cli/brain").join(&lone)).unwrap();
        let reply = call(&bare, json!({"action":"prepare","nativeId":lone}));
        assert_eq!(reply["ok"], false, "{reply}");
        assert!(bare.join("antigravity-cli/brain").join(&lone).exists());
    }

    #[test]
    fn residue_only_session_held_by_presence_lock_is_rejected() {
        let (_temp, root, _ids) = build_tree_fixture(1, 1, 1);
        let data = root.join("antigravity-cli");
        let orphan = uuid::Uuid::new_v4().to_string();
        add_residue(&data, &orphan);
        fs::create_dir_all(data.join("presence")).unwrap();
        let held = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(data.join("presence").join(format!("{orphan}.lock")))
            .unwrap();
        fs2::FileExt::try_lock_exclusive(&held).unwrap();

        let discovered = call(&root, json!({"action":"discover","nativeId":orphan}));
        assert_eq!(discovered["ok"], true, "{discovered}");
        assert_eq!(discovered["plan"]["busyIds"], json!([orphan]));
        let prepared = call(&root, json!({"action":"prepare","nativeId":orphan}));
        assert_eq!(prepared["ok"], false, "{prepared}");
        assert!(data.join("brain").join(&orphan).exists());

        fs2::FileExt::unlock(&held).unwrap();
        drop(held);
        let prepared = call(&root, json!({"action":"prepare","nativeId":orphan}));
        assert_eq!(prepared["ok"], true, "{prepared}");
    }

    #[test]
    fn residue_only_parent_still_deletes_children_under_existing_rules() {
        // 子会话由其他摘要行的 parent 发现，不依赖目标自身的摘要行；子会话仍按既有规则整体删除。
        let (_temp, root, _ids) = build_tree_fixture(1, 1, 1);
        let data = root.join("antigravity-cli");
        let orphan = uuid::Uuid::new_v4().to_string();
        add_residue(&data, &orphan);
        let child = uuid::Uuid::new_v4().to_string();
        add_summary_row(&data, &child, &orphan);
        fs::write(
            data.join("conversations").join(format!("{child}.db")),
            b"db",
        )
        .unwrap();
        fs::create_dir_all(data.join("brain").join(&child)).unwrap();
        fs::write(data.join("brain").join(&child).join("a.txt"), b"x").unwrap();

        let prepared = call(&root, json!({"action":"prepare","nativeId":orphan}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"], json!([orphan, child]));
        let deleted = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert!(!data.join("brain").join(&orphan).exists());
        assert!(!data.join("brain").join(&child).exists());
        assert!(
            !data
                .join("conversations")
                .join(format!("{child}.db"))
                .exists()
        );
        let db = Connection::open(data.join("conversation_summaries.db")).unwrap();
        let rows: i64 = db
            .query_row(
                "SELECT count(*) FROM conversation_summaries WHERE conversation_id=?",
                [&child],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn superseded_id_with_residue_is_cleaned_but_with_conversation_file_is_rejected() {
        let (_temp, root, ids) = build_tree_fixture(1, 1, 1);
        let data = root.join("antigravity-cli");
        let residue_only = uuid::Uuid::new_v4().to_string();
        add_residue(&data, &residue_only);

        let prepared = call(
            &root,
            json!({"action":"prepare","nativeId":ids[0],"extraNativeIds":[residue_only]}),
        );
        assert_eq!(prepared["ok"], true, "{prepared}");
        assert_eq!(prepared["plan"]["ids"], json!([ids[0], residue_only]));
        let deleted = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert!(!data.join("brain").join(&residue_only).exists());
        assert!(!data.join("brain").join(&ids[0]).exists());

        let (_temp2, root2, ids2) = build_tree_fixture(1, 1, 1);
        let data2 = root2.join("antigravity-cli");
        let with_db = uuid::Uuid::new_v4().to_string();
        add_residue(&data2, &with_db);
        fs::write(
            data2.join("conversations").join(format!("{with_db}.pb")),
            b"pb",
        )
        .unwrap();
        let rejected = call(
            &root2,
            json!({"action":"prepare","nativeId":ids2[0],"extraNativeIds":[with_db]}),
        );
        assert_eq!(rejected["ok"], false, "{rejected}");
        assert!(data2.join("brain").join(&with_db).exists());
    }

    /// 与 `scripts/session-deletion.test.py` 读同一份夹具：本机（Rust）与 WSL（Python）两套实现
    /// 对同一目录必须给出相同的计划（ids、单文件、brain 目录）或相同的拒绝原因。
    /// 修改任一实现的计划规则时必须同步另一套并更新夹具；夹具说明见 JSON 的“说明”字段。
    #[test]
    fn prepare_matches_shared_fixture() {
        let spec: Value = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/session-deletion/agy-prepare-cases.json"
        ))
        .unwrap();
        let ids = spec["ids"].as_object().unwrap();
        let sub = |text: &str| {
            let mut out = text.to_owned();
            for (key, value) in ids {
                out = out.replace(&format!("{{{key}}}"), value.as_str().unwrap());
            }
            out
        };
        let sorted_keys = |value: &Value| -> Vec<String> {
            let mut keys: Vec<String> = value
                .as_object()
                .map(|map| map.keys().cloned().collect())
                .unwrap_or_default();
            keys.sort();
            keys
        };
        for case in spec["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("gemini");
            fs::create_dir_all(&root).unwrap();
            for (product, rows) in case["summaries"].as_object().unwrap() {
                let dir = root.join(product);
                fs::create_dir_all(&dir).unwrap();
                let db = Connection::open(dir.join("conversation_summaries.db")).unwrap();
                db.execute_batch(
                    "CREATE TABLE conversation_summaries (
                        conversation_id TEXT PRIMARY KEY,
                        parent_conversation_id TEXT,
                        not_fully_idle INTEGER,
                        status TEXT,
                        step_count INTEGER,
                        app_data_dir TEXT
                    )",
                )
                .unwrap();
                for row in rows.as_array().unwrap() {
                    let id = ids[row["id"].as_str().unwrap()].as_str().unwrap();
                    let parent = row["parent"]
                        .as_str()
                        .filter(|parent| !parent.is_empty())
                        .map_or("", |parent| ids[parent].as_str().unwrap());
                    db.execute(
                        "INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?)",
                        params![
                            id,
                            parent,
                            row["busy"].as_i64().unwrap(),
                            row["status"].as_str().unwrap(),
                            row["steps"].as_i64().unwrap(),
                            row["source"].as_str().unwrap()
                        ],
                    )
                    .unwrap();
                }
            }
            for relative in case["files"].as_array().unwrap() {
                let path = root.join(sub(relative.as_str().unwrap()));
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, b"x").unwrap();
            }
            let mut request = json!({
                "action": "prepare",
                "nativeId": ids[case["target"].as_str().unwrap()],
            });
            if let Some(extra) = case.get("extra").and_then(Value::as_array) {
                request["extraNativeIds"] = json!(
                    extra
                        .iter()
                        .map(|key| ids[key.as_str().unwrap()].clone())
                        .collect::<Vec<_>>()
                );
            }
            let reply = call(&root, request);
            let expect = &case["expect"];
            if expect["ok"] == true {
                assert_eq!(reply["ok"], true, "{name}: {reply}");
                let expected_ids: Vec<Value> = expect["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|key| ids[key.as_str().unwrap()].clone())
                    .collect();
                assert_eq!(reply["plan"]["ids"], json!(expected_ids), "{name}");
                let mut expected_files: Vec<String> = expect["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| sub(item.as_str().unwrap()))
                    .collect();
                expected_files.sort();
                assert_eq!(
                    sorted_keys(&reply["plan"]["files"]),
                    expected_files,
                    "{name}"
                );
                let mut expected_trees: Vec<String> = expect["brainTrees"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|item| sub(item.as_str().unwrap()))
                    .collect();
                expected_trees.sort();
                assert_eq!(
                    sorted_keys(&reply["plan"]["brainTrees"]),
                    expected_trees,
                    "{name}"
                );
            } else {
                assert_eq!(reply["ok"], false, "{name}: {reply}");
                let expected = expect["message"].as_str().unwrap();
                assert!(
                    reply["message"].as_str().unwrap().contains(expected),
                    "{name}: {reply}"
                );
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_brain_open_handle_blocks_staging_and_rolls_back_cleanly() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_temp, root, ids) = build_tree_fixture(2, 5, 2);
        let data = root.join("antigravity-cli");
        let prepared = call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        let proto_before = fs::read(data.join("jetbox_summaries_proto.pb")).unwrap();

        // 即便外部进程以完整读写删共享模式打开子会话深层 output.txt，
        // Windows NTFS 仍禁止重命名父目录 brain/<id>，且已暂存的前序目录必须原样回滚。
        let deep_file = data
            .join("brain")
            .join(&ids[1])
            .join(".system_generated/steps/0/output.txt");
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2 | 0x4)
            .open(&deep_file)
            .unwrap();

        let failed = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(failed["ok"], false, "{failed}");
        assert_eq!(failed["changed"], false, "{failed}");
        assert!(
            data.join("brain").join(&ids[0]).exists(),
            "前序 brain 目录必须已回滚"
        );
        assert!(data.join("brain").join(&ids[1]).exists());
        assert!(
            data.join("conversations")
                .join(format!("{}.db", ids[0]))
                .exists()
        );
        assert_eq!(
            fs::read(data.join("jetbox_summaries_proto.pb")).unwrap(),
            proto_before
        );
        assert!(!root.join(TRASH_ROOT_DIR).exists());

        drop(held);
        let ok = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(ok["ok"], true, "{ok}");
        assert_eq!(
            call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"],
            true
        );
        assert!(!root.join(TRASH_ROOT_DIR).exists());
    }

    #[test]
    fn brain_mutation_between_prepare_and_delete_rolls_back_cleanly() {
        for case in ["modify", "add", "readonly"] {
            let (_temp, root, ids) = build_tree_fixture(2, 3, 1);
            let data = root.join("antigravity-cli");
            let prepared = call(&root, json!({"action":"prepare","nativeId":ids[0]}));
            assert_eq!(prepared["ok"], true, "{case}: {prepared}");
            let target_file = data
                .join("brain")
                .join(&ids[1])
                .join(".system_generated/steps/0/output.txt");
            match case {
                "modify" => fs::write(&target_file, b"mutated payload").unwrap(),
                "add" => fs::write(
                    data.join("brain").join(&ids[1]).join("late.txt"),
                    b"late file",
                )
                .unwrap(),
                "readonly" => {
                    let mut perms = fs::metadata(&target_file).unwrap().permissions();
                    perms.set_readonly(true);
                    fs::set_permissions(&target_file, perms).unwrap();
                }
                _ => unreachable!(),
            }
            let failed = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
            assert_eq!(failed["ok"], false, "{case}: {failed}");
            assert_eq!(failed["changed"], false, "{case}: {failed}");
            assert!(
                data.join("brain").join(&ids[0]).exists(),
                "{case}: brain[0] must roll back"
            );
            assert!(
                data.join("brain").join(&ids[1]).exists(),
                "{case}: brain[1] must roll back"
            );
            assert!(
                !root.join(TRASH_ROOT_DIR).exists(),
                "{case}: staging dir must be removed"
            );
            if case == "readonly" {
                let mut perms = fs::metadata(&target_file).unwrap().permissions();
                perms.set_readonly(false);
                fs::set_permissions(&target_file, perms).unwrap();
            }
        }
    }

    #[test]
    fn brain_readonly_artifact_and_precompact_backup_delete_cleanly() {
        let (_temp, root, ids) = build_tree_fixture(2, 2, 1);
        let data = root.join("antigravity-cli");
        let ro_artifact = data
            .join("brain")
            .join(&ids[0])
            .join(".system_generated/steps/0/output.txt");
        let mut perms = fs::metadata(&ro_artifact).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_artifact, perms).unwrap();

        let precompact_dir = data.join("conversations_precompact");
        fs::create_dir_all(&precompact_dir).unwrap();
        let backup_parent = precompact_dir.join(format!("{}.db", ids[0]));
        let backup_child = precompact_dir.join(format!("{}.db", ids[1]));
        fs::write(&backup_parent, b"precompact-parent").unwrap();
        fs::write(&backup_child, b"precompact-child").unwrap();

        let prepared = call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(
            prepared["ok"], true,
            "含只读 artifact 与预压缩备份的会话应允许准备删除: {prepared}"
        );
        let del = call(&root, json!({"action":"delete","plan":prepared["plan"]}));
        assert_eq!(del["ok"], true, "{del}");
        assert_eq!(
            call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"],
            true
        );
        assert!(!backup_parent.exists(), "父会话预压缩备份必须同步清理");
        assert!(!backup_child.exists(), "子会话预压缩备份必须同步清理");
        assert!(
            !data.join("brain").join(&ids[0]).exists(),
            "含只读文件的 brain 目录必须彻底删除"
        );
    }

    #[test]
    fn defer_trash_cleanup_returns_verified_and_cleans_in_background() {
        let (_temp, root, ids) = build_tree_fixture(3, 25, 5);
        let prepared = call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        let plan_bytes = serde_json::to_vec(&prepared["plan"]).unwrap().len();
        assert!(
            plan_bytes < 8 * 1024,
            "TreeDigest 计划应远小于全量文件清单: {plan_bytes}B"
        );

        let deleted = call(
            &root,
            json!({
                "action": "delete",
                "plan": prepared["plan"],
                "deferTrashCleanup": true,
            }),
        );
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(deleted["deleted"], true);
        assert_eq!(deleted["deferredTrash"], true);
        assert_eq!(
            call(&root, json!({"action":"verify","plan":prepared["plan"]}))["deleted"],
            true
        );

        let deadline = Instant::now() + Duration::from_secs(10);
        while root.join(TRASH_ROOT_DIR).exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            !root.join(TRASH_ROOT_DIR).exists(),
            "后台清扫线程应在短时间内清空暂存目录"
        );
    }

    #[test]
    fn sweep_stale_trash_removes_unlocked_and_skips_active_locked_batch() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("gemini");
        let trash = root.join(TRASH_ROOT_DIR);
        fs::create_dir_all(&trash).unwrap();

        let stale = uuid::Uuid::new_v4().to_string();
        let stale_dir = trash.join(&stale).join("tree-0");
        fs::create_dir_all(&stale_dir).unwrap();
        let stale_file = stale_dir.join("old.txt");
        fs::write(&stale_file, b"stale").unwrap();
        // 模拟遗留暂存区中存在只读文件时仍可自愈清理，避免启动清扫永久卡死。
        let mut perms = fs::metadata(&stale_file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&stale_file, perms).unwrap();
        fs::write(trash.join(format!("{stale}.lock")), b"").unwrap();

        let active = uuid::Uuid::new_v4().to_string();
        let active_dir = trash.join(&active).join("tree-0");
        fs::create_dir_all(&active_dir).unwrap();
        fs::write(active_dir.join("live.txt"), b"live").unwrap();
        let active_lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(trash.join(format!("{active}.lock")))
            .unwrap();
        fs2::FileExt::try_lock_exclusive(&active_lock).unwrap();

        sweep_stale_trash(&root);
        assert!(!trash.join(&stale).exists());
        assert!(!trash.join(format!("{stale}.lock")).exists());
        assert!(active_dir.join("live.txt").exists(), "活跃锁批次不能被清扫");

        fs2::FileExt::unlock(&active_lock).unwrap();
        drop(active_lock);
        sweep_stale_trash(&root);
        assert!(!trash.exists(), "所有暂存批次清理后应移除空根目录");
    }

    #[test]
    fn staging_rollback_failure_marks_changed_and_drop_keeps_lock_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("gemini");
        let src = root.join("antigravity-cli/brain/tree-a");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), b"data").unwrap();
        let canonical = root.canonicalize().unwrap();

        let mut guard = StagingGuard::create(&canonical).unwrap();
        let lock_path = guard.lock_path.clone();
        let batch_dir = guard.batch_dir.clone();
        guard
            .stage_dir(canonical.join("antigravity-cli/brain/tree-a"), 0)
            .unwrap();

        // 在原路径放置非空占位目录使还原 rename 必败，验证 rollback 置 changed=true 且 Drop 不二次误删锁文件。
        let blocker = canonical.join("antigravity-cli/brain/tree-a");
        fs::create_dir_all(&blocker).unwrap();
        fs::write(blocker.join("occupy.txt"), b"blocker").unwrap();

        let mut changed = false;
        guard.rollback(&mut changed);
        assert!(changed, "还原失败必须强制置 changed=true");
        drop(guard);
        assert!(lock_path.exists(), "Drop 不得在还原失败后误删批次锁文件");
        assert!(batch_dir.join("tree-0/a.txt").exists());
    }

    #[test]
    fn deletes_readonly_brain_artifacts_and_readonly_directories_without_leaving_trash() {
        let (_temp, root, ids) = build_tree_fixture(1, 1, 1);
        let id = &ids[0];
        let data = root.join("antigravity-cli");
        let precompact_dir = data.join("conversations_precompact");
        let nested_dir = data.join(format!("brain/{id}/readonly_sub"));
        fs::create_dir_all(&precompact_dir).unwrap();
        fs::create_dir_all(&nested_dir).unwrap();
        fs::write(precompact_dir.join(format!("{id}.db")), b"pre").unwrap();
        let ro_file = nested_dir.join("report.md");
        fs::write(&ro_file, b"# readonly artifact").unwrap();

        let mut file_perms = fs::metadata(&ro_file).unwrap().permissions();
        file_perms.set_readonly(true);
        fs::set_permissions(&ro_file, file_perms).unwrap();

        let mut dir_perms = fs::metadata(&nested_dir).unwrap().permissions();
        dir_perms.set_readonly(true);
        fs::set_permissions(&nested_dir, dir_perms).unwrap();

        let prepared = call(&root, json!({"action": "prepare", "nativeId": id}));
        assert_eq!(prepared["ok"], true, "{prepared}");
        let deleted = call(&root, json!({"action": "delete", "plan": prepared["plan"]}));
        assert_eq!(
            deleted["ok"], true,
            "只读 artifact 文件与只读子目录必须完整清理：{deleted}"
        );
        assert!(!data.join(format!("brain/{id}")).exists());
        assert!(!precompact_dir.join(format!("{id}.db")).exists());
        assert!(
            !root.join(TRASH_ROOT_DIR).exists(),
            "清理只读目录后不得残留 .elves-deleting 暂存目录"
        );
    }

    #[test]
    fn concurrent_shared_index_updates_and_ghost_summary_writeback_do_not_break_deletion_or_verify()
    {
        let (_temp, root, ids) = build_tree_fixture(2, 2, 1);
        let data = root.join("antigravity-cli");
        let other = uuid::Uuid::new_v4().to_string();
        add_summary_row(&data, &other, "");
        fs::write(
            data.join("conversations").join(format!("{other}.db")),
            b"other-db",
        )
        .unwrap();

        let prepared = call(&root, json!({"action": "prepare", "nativeId": ids[0]}));
        assert_eq!(prepared["ok"], true, "{prepared}");

        // 1) 模拟 prepare 到 execute 期间其他活跃 agy 进程并发更新共享 proto / metadata（新增无关会话条目）。
        let proto_path = data.join("jetbox_summaries_proto.pb");
        let mut proto = fs::read(&proto_path).unwrap();
        proto.extend(make_proto_entry(&other));
        fs::write(&proto_path, proto).unwrap();

        let cache_path = data.join("cache/conversation_metadata.json");
        let mut cache: Value = serde_json::from_slice(&fs::read(&cache_path).unwrap()).unwrap();
        cache["conversations"][&other] = json!({"summary": {"ID": other, "Title": "并发写入会话"}});
        fs::write(&cache_path, serde_json::to_vec(&cache).unwrap()).unwrap();

        // 并发更新无关会话不得中止本次删除，且必须保留并发新写入的无关会话条目。
        let deleted = call(&root, json!({"action": "delete", "plan": prepared["plan"]}));
        assert_eq!(
            deleted["ok"], true,
            "并发共享索引变更不应阻断删除：{deleted}"
        );
        let proto_after = String::from_utf8_lossy(&fs::read(&proto_path).unwrap()).into_owned();
        assert!(!proto_after.contains(&ids[0]));
        assert!(!proto_after.contains(&ids[1]));
        assert!(
            proto_after.contains(&other),
            "必须保留并发新写入的无关会话 proto 条目"
        );
        let cache_after: Value = serde_json::from_slice(&fs::read(&cache_path).unwrap()).unwrap();
        assert!(cache_after["conversations"].get(&ids[0]).is_none());
        assert!(cache_after["conversations"].get(&ids[1]).is_none());
        assert_eq!(
            cache_after["conversations"][&other]["summary"]["Title"],
            "并发写入会话"
        );

        // 2) 模拟其他旧 agy 进程把已删会话的幽灵摘要重新写回 conversation_summaries.db 与 jetbox_summaries_proto.pb：
        // 只要目标实体文件（conversations/*.db、brain/<id> 等）已彻底清空，verify 仍须判定已删除。
        add_summary_row(&data, &ids[0], "");
        let mut resurrected_proto = fs::read(&proto_path).unwrap();
        resurrected_proto.extend(make_proto_entry(&ids[0]));
        fs::write(&proto_path, resurrected_proto).unwrap();
        let verified = call(&root, json!({"action": "verify", "plan": prepared["plan"]}));
        assert_eq!(verified["ok"], true, "{verified}");
        assert_eq!(
            verified["deleted"], true,
            "幽灵摘要回写不得使已清空实体的核对失败：{verified}"
        );

        // 3) 只要任一实体路径仍有残留，verify 必须严格判定未删除并指出残留路径。
        fs::write(
            data.join("conversations").join(format!("{}.db", ids[1])),
            b"residual",
        )
        .unwrap();
        let verified_residual = call(&root, json!({"action": "verify", "plan": prepared["plan"]}));
        assert_eq!(verified_residual["ok"], true, "{verified_residual}");
        assert_eq!(verified_residual["deleted"], false, "{verified_residual}");
        assert_eq!(
            verified_residual["remainingPath"],
            json!(format!("antigravity-cli/conversations/{}.db", ids[1]))
        );
    }

    #[test]
    #[ignore = "34 会话 / 3,264 文件 / 2,380 目录（复刻 12.2s 现场规模）性能基准验证"]
    fn large_tree_scale_benchmark() {
        let (_temp, root, ids) = build_tree_fixture(34, 66, 30);

        let t0 = Instant::now();
        let discovered = call(&root, json!({"action":"discover","nativeId":ids[0]}));
        let discover_ms = t0.elapsed().as_millis();
        assert_eq!(discovered["ok"], true, "{discovered}");
        assert_eq!(discovered["plan"]["ids"].as_array().unwrap().len(), 34);

        let t1 = Instant::now();
        let prepared = call(&root, json!({"action":"prepare","nativeId":ids[0]}));
        let prepare_ms = t1.elapsed().as_millis();
        assert_eq!(prepared["ok"], true, "{prepared}");
        let plan_bytes = serde_json::to_vec(&prepared["plan"]).unwrap().len();

        let t2 = Instant::now();
        let deleted = call(
            &root,
            json!({
                "action": "delete",
                "plan": prepared["plan"],
                "deferTrashCleanup": true,
            }),
        );
        let delete_fg_ms = t2.elapsed().as_millis();
        assert_eq!(deleted["ok"], true, "{deleted}");
        assert_eq!(deleted["deferredTrash"], true);

        let bg_start = Instant::now();
        let deadline = bg_start + Duration::from_secs(30);
        while root.join(TRASH_ROOT_DIR).exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let bg_ms = bg_start.elapsed().as_millis();
        assert!(!root.join(TRASH_ROOT_DIR).exists());

        eprintln!(
            "AGY 34-session (3264 files, 2380 dirs) benchmark: discover={discover_ms}ms, prepare={prepare_ms}ms, execute_fg={delete_fg_ms}ms, total_fg={}ms, plan_bytes={plan_bytes}B, bg_cleanup={bg_ms}ms",
            discover_ms + prepare_ms + delete_fg_ms
        );
        assert!(
            discover_ms + prepare_ms + delete_fg_ms < 2000,
            "前台总耗时应远低于 2s"
        );
    }
}
