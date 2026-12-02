//! Antigravity 本机原生历史清理；原生关联树决定范围，绝不删除工作区或子代理 worktree。
use anyhow::{Context, ensure};
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    path::{Component, Path, PathBuf},
    time::UNIX_EPOCH,
};

const PRODUCTS: [&str; 3] = ["antigravity-cli", "antigravity", "antigravity-ide"];
const MAX_INDEX: u64 = 64 * 1024 * 1024;
const MAX_WAL_INSPECT_BYTES: u64 = 256 * 1024 * 1024;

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
struct Plan {
    root: PathBuf,
    ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", rename = "extraIds")]
    extra_ids: Vec<String>,
    paths: Vec<String>,
    files: BTreeMap<String, Stamp>,
    directories: Vec<String>,
    indexes: Vec<Index>,
    databases: Vec<String>,
    #[serde(rename = "busyIds")]
    busy_ids: Vec<String>,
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
        let Ok(file) = OpenOptions::new().read(true).write(true).open(&path) else {
            return false;
        };
        if fs2::FileExt::try_lock_exclusive(&file).is_err() {
            return false;
        }
        let _ = fs2::FileExt::unlock(&file);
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
        let Ok(db) = Connection::open_with_flags(&temp_db, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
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
            if !ids.iter().any(|id| id == keys[0]) {
                output.extend_from_slice(raw);
            }
        }
        return Ok(output);
    }
    let mut value: Value = serde_json::from_slice(bytes)?;
    let rows = value["conversations"]
        .as_object_mut()
        .context("原生会话缓存格式无效")?;
    rows.retain(|id, _| !ids.contains(id));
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
                product, parent, busy: busy != 0, status, steps, source,
            });
        }
        databases.push(relative);
    }
    Ok((rows, databases))
}

fn collect(root: &Path, relative: &str, plan: &mut Plan) -> anyhow::Result<()> {
    let path = safe(root, relative)?;
    if !path.try_exists()? {
        return Ok(());
    }
    if path.is_dir() {
        plan.directories.push(relative.to_owned());
        let mut children = fs::read_dir(&path)?.collect::<Result<Vec<_>, _>>()?;
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            let name = child
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("会话文件名编码无效"))?;
            collect(root, &format!("{relative}/{name}"), plan)?;
        }
    } else {
        let meta = fs::metadata(&path)?;
        ensure!(
            meta.is_file() && !meta.permissions().readonly(),
            "会话记录不是可清理的普通文件"
        );
        ensure!(plan.files.len() < 100000, "会话文件数量过多");
        plan.files.insert(relative.to_owned(), stamp(&path)?);
    }
    Ok(())
}

fn prepare(root: &Path, id: &str, extra_ids: &[String], check_idle: bool) -> anyhow::Result<Plan> {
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
    ensure!(
        rows.contains_key(id),
        "缺少原生会话索引，无法核对关联子会话"
    );
    let mut ids = vec![id.to_owned()];
    // 单轮 `/rewind` 清空重建新原生会话后，被替代的旧原生 ID 一并纳入同一删除计划；
    // 若旧原生会话已被用户从外部删除且磁盘无任何残留文件则跳过，若磁盘仍有残留却缺索引则 Fail-Closed 拦截。
    for extra in &normalized_extras {
        if rows.contains_key(extra) {
            if !ids.contains(extra) {
                ensure!(ids.len() < 4096, "原生子会话关联重复、循环或过多");
                ids.push(extra.clone());
            }
        } else {
            let mut residual = false;
            for product in PRODUCTS {
                for relative in [
                    format!("{product}/conversations/{extra}.db"),
                    format!("{product}/conversations/{extra}.pb"),
                    format!("{product}/brain/{extra}"),
                    format!("{product}/annotations/{extra}.pbtxt"),
                ] {
                    if safe(&root, &relative)?.try_exists()? {
                        residual = true;
                        break;
                    }
                }
                if residual {
                    break;
                }
            }
            ensure!(
                !residual,
                "被替代的旧原生会话缺少索引，无法确认状态，本次未删除"
            );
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
    let mut plan = Plan {
        root: root.clone(),
        ids: ids.clone(),
        extra_ids: normalized_extras,
        paths: vec![],
        files: BTreeMap::new(),
        directories: vec![],
        indexes: vec![],
        databases,
        busy_ids: Vec::new(),
    };
    for id in &ids {
        let mut owners = Vec::new();
        for product in PRODUCTS {
            if safe(&root, &format!("{product}/conversations/{id}.db"))?.try_exists()?
                || safe(&root, &format!("{product}/conversations/{id}.pb"))?.try_exists()?
            {
                owners.push(product);
            }
        }
        ensure!(owners.len() == 1, "无法唯一定位原生会话数据目录");
        let product = owners[0];
        let copies = &rows[id];
        let row = copies.iter().find(|row| row.product == product)
            .context("原生会话所属目录缺少索引，无法确认状态，本次未删除")?;
        ensure!(row.source.is_empty() || row.source == product,
            "原生会话所属目录与索引归属不符，本次未删除");
        ensure!(copies.iter().all(|copy| copy.parent == row.parent),
            "目标或关联子会话的父子关联索引互相冲突，本次未删除");
        // 只对本次删除范围校验关联；执行状态以实际数据所属目录为基础，
        // 任何副本明确忙碌或返回未知状态仍阻止删除。副本的空状态不能替代所属目录的空闲证据；
        // 若所属目录自身因原生 `ListConversations` 同步而为空状态且已有步数，则必须经原生 `.db` 占用锁与 `steps` 终态联合核验。
        let replicas_clean = copies
            .iter()
            .all(|copy| !copy.busy && (copy.status.is_empty() || copy.status == "CASCADE_RUN_STATUS_IDLE"));
        let owner_idle = !row.busy
            && (row.status == "CASCADE_RUN_STATUS_IDLE"
                || row.status.is_empty()
                    && (row.steps == 0 || native_db_idle(&root, product, id)));
        let idle = owner_idle && replicas_clean;
        if !idle {
            plan.busy_ids.push(id.clone());
        }
        ensure!(!check_idle || idle, "会话或关联子会话仍在执行或状态未知");
        for suffix in [".db", ".db-wal", ".db-shm", ".pb"] {
            plan.paths
                .push(format!("{product}/conversations/{id}{suffix}"));
        }
        plan.paths.push(format!("{product}/brain/{id}"));
        plan.paths.push(format!("{product}/annotations/{id}.pbtxt"));
    }
    for relative in plan.paths.clone() {
        collect(&root, &relative, &mut plan)?;
    }
    for product in PRODUCTS {
        for (tail, kind) in [
            ("jetbox_summaries_proto.pb", "proto"),
            ("cache/conversation_metadata.json", "json"),
        ] {
            let relative = format!("{product}/{tail}");
            let path = safe(&root, &relative)?;
            if path.try_exists()? {
                filter_index(kind, &read(&path)?, &ids)?;
                plan.indexes.push(Index {
                    path: relative,
                    kind: kind.into(),
                    stamp: stamp(&path)?,
                });
            }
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

fn verify(plan: &Plan) -> anyhow::Result<bool> {
    for relative in &plan.paths {
        if safe(&plan.root, relative)?.try_exists()? {
            return Ok(false);
        }
    }
    for relative in &plan.databases {
        let path = safe(&plan.root, relative)?;
        if !path.try_exists()? {
            continue;
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        for id in &plan.ids {
            if db.query_row(
                "SELECT count(*) FROM conversation_summaries WHERE conversation_id=?",
                [id],
                |row| row.get::<_, i64>(0),
            )? != 0
            {
                return Ok(false);
            }
        }
    }
    for index in &plan.indexes {
        let path = safe(&plan.root, &index.path)?;
        if !path.try_exists()? {
            continue;
        }
        let bytes = read(&path)?;
        let filtered = filter_index(&index.kind, &bytes, &plan.ids)?;
        let same = if index.kind == "proto" {
            bytes == filtered
        } else {
            serde_json::from_slice::<Value>(&bytes)? == serde_json::from_slice::<Value>(&filtered)?
        };
        if !same {
            return Ok(false);
        }
    }
    Ok(true)
}

fn execute(plan: &Plan, changed: &mut bool) -> anyhow::Result<()> {
    ensure!(
        &prepare(&plan.root, &plan.ids[0], &plan.extra_ids, true)? == plan,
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
    let mut leases = Vec::new();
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
    let mut databases = Vec::new();
    for relative in &plan.databases {
        let db = Connection::open_with_flags(
            safe(&plan.root, relative)?,
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        db.busy_timeout(std::time::Duration::ZERO)?;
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
    let mut replacements = Vec::new();
    for index in &plan.indexes {
        let path = safe(&plan.root, &index.path)?;
        ensure!(stamp(&path)? == index.stamp, "会话索引并发变化，未删除");
        replacements.push((
            path.clone(),
            filter_index(&index.kind, &read(&path)?, &plan.ids)?,
            index.stamp.clone(),
        ));
    }
    *changed = true;
    for (path, bytes, expected) in replacements {
        ensure!(stamp(&path)? == expected, "会话索引并发变化，停止清理");
        crate::settings::atomic_write(&path, &bytes)?;
    }
    for db in &databases {
        for id in &plan.ids {
            db.execute(
                "DELETE FROM conversation_summaries WHERE conversation_id=?",
                params![id],
            )?;
        }
        db.execute_batch("COMMIT")?;
    }
    for lease in leases {
        lease.delete()?;
    }
    let mut directories = plan.directories.clone();
    directories.sort_by_key(|path| std::cmp::Reverse(Path::new(path).components().count()));
    for relative in directories {
        fs::remove_dir(safe(&plan.root, &relative)?)?;
    }
    drop(databases);
    drop(presence);
    ensure!(verify(plan)?, "删除后的原生会话数据核对未通过");
    Ok(())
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
            return Ok(json!({"ok":true,"deleted":verify(&plan)?}));
        }
        ensure!(action == "delete", "未知删除操作");
        execute(&plan, &mut changed)?;
        Ok(json!({"ok":true,"deleted":true}))
    })();
    answer.unwrap_or_else(|e| json!({"ok":false,"changed":changed,"message":format!("{e:#}")}))
}
