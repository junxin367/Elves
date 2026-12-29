//! 仅由安装程序调用的 Harness 格式升级。业务启动不得调用本模块来兼容旧数据。
//! 程序替换与数据库切换不是同一事务，因此先落盘恢复清单，未提交时禁止新程序接受业务写入。
use anyhow::{Context, ensure};
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

use crate::storage::{self, Domain};

const MAX_JSON: u64 = 64 * 1024 * 1024;
const DONE: &str = storage::COMPLETION_MARKER;
/// 安装器刚结束残余 Elves 进程后，Windows 内核释放文件句柄与映像映射存在短暂窗口；
/// 对共享/锁占用冲突按 3 秒总预算做指数退避重试，非占用类错误（如权限拒绝）立即失败。
const TRANSIENT_CONFLICT_RETRY_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);
const TRANSIENT_CONFLICT_INITIAL_DELAY: std::time::Duration = std::time::Duration::from_millis(50);
const TRANSIENT_CONFLICT_MAX_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

fn retry_on_transient_conflict<T, E, F, P>(
    budget: std::time::Duration,
    mut should_retry: P,
    mut op: F,
) -> Result<T, E>
where
    F: FnMut() -> Result<T, E>,
    P: FnMut(&E) -> bool,
{
    let deadline = std::time::Instant::now() + budget;
    let mut delay = TRANSIENT_CONFLICT_INITIAL_DELAY;
    loop {
        match op() {
            Ok(value) => return Ok(value),
            Err(error) => {
                if !should_retry(&error) {
                    return Err(error);
                }
                let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now())
                else {
                    return Err(error);
                };
                if remaining.is_zero() {
                    return Err(error);
                }
                std::thread::sleep(delay.min(remaining));
                delay = delay.saturating_mul(2).min(TRANSIENT_CONFLICT_MAX_DELAY);
            }
        }
    }
}

fn is_transient_lock_conflict(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::WouldBlock || matches!(error.raw_os_error(), Some(32 | 33))
}

#[cfg(windows)]
fn is_transient_move_conflict(error: &windows::core::Error) -> bool {
    use windows::Win32::Foundation::{
        ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION, ERROR_USER_MAPPED_FILE,
    };
    use windows::core::HRESULT;

    let code = error.code();
    code == HRESULT::from_win32(ERROR_SHARING_VIOLATION.0)
        || code == HRESULT::from_win32(ERROR_LOCK_VIOLATION.0)
        || code == HRESULT::from_win32(ERROR_USER_MAPPED_FILE.0)
}

// 迁移不能像普通 Value 解析那样静默接受重复键，否则重复会话/请求身份会在校验前丢失。
struct CheckedValue;
impl<'de> Deserialize<'de> for CheckedValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = CheckedValue;
            fn expecting(&self, output: &mut std::fmt::Formatter) -> std::fmt::Result {
                output.write_str("字段唯一的 JSON 数据")
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_string<E: serde::de::Error>(self, _: String) -> Result<Self::Value, E> {
                Ok(CheckedValue)
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut sequence: A,
            ) -> Result<Self::Value, A::Error> {
                while sequence.next_element::<CheckedValue>()?.is_some() {}
                Ok(CheckedValue)
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut keys = HashSet::new();
                while let Some((key, _)) = map.next_entry::<String, CheckedValue>()? {
                    if !keys.insert(key) {
                        return Err(serde::de::Error::custom(
                            "数据包含重复字段或记录身份，未自动选择覆盖值",
                        ));
                    }
                }
                Ok(CheckedValue)
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub already_current: bool,
    pub backup_directory: PathBuf,
    pub imported_records: BTreeMap<String, usize>,
    pub invalidated_caches: usize,
    pub changed_files: usize,
    pub backup_files: usize,
    // 完成标记先于清理落盘；清理结果通过安装输出和诊断日志报告，不把旧结果写成当前占用。
    #[serde(skip)]
    pub cleanup: CleanupReport,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub removed_directories: usize,
    pub reclaimed_bytes: u64,
    pub warnings: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    root: String,
    relative: String,
    before: Option<String>,
    after: Option<String>,
    backup: String,
    staged: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    version: u32,
    id: String,
    phase: String,
    state_directory: PathBuf,
    install_directory: Option<PathBuf>,
    operations: Vec<Operation>,
}

fn safe_relative(value: &str) -> anyhow::Result<&Path> {
    let path = Path::new(value);
    ensure!(
        !value.is_empty() && path.components().all(|p| matches!(p, Component::Normal(_))),
        "迁移清单包含越界路径"
    );
    Ok(path)
}

fn regular(path: &Path) -> anyhow::Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => {
            ensure!(
                meta.is_file() && !elves_core::is_link_metadata(&meta),
                "迁移来源不是普通文件：{}",
                path.display()
            );
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn digest(path: &Path) -> anyhow::Result<Option<String>> {
    if !regular(path)? {
        return Ok(None);
    }
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let len = file.read(&mut buffer)?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
    }
    Ok(Some(format!("{:x}", hash.finalize())))
}

fn json_file(path: &Path) -> anyhow::Result<Option<Value>> {
    if !regular(path)? {
        return Ok(None);
    }
    ensure!(
        path.metadata()?.len() <= MAX_JSON,
        "迁移文件超过 64 MiB：{}",
        path.display()
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_JSON + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_JSON,
        "迁移文件读取期间超过大小限制"
    );
    serde_json::from_slice::<CheckedValue>(&bytes)
        .with_context(|| format!("旧业务记录损坏：{}", path.display()))?;
    Ok(Some(serde_json::from_slice(&bytes)?))
}

fn sync_parent(path: &Path) -> anyhow::Result<()> {
    #[cfg(unix)]
    File::open(path.parent().context("迁移目标缺少父目录")?)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn replace_file(source: &Path, target: &Path) -> anyhow::Result<()> {
    ensure!(regular(source)?, "安装暂存文件缺失");
    let parent = target.parent().context("安装目标缺少父目录")?;
    std::fs::create_dir_all(parent)
        .with_context(|| format!("无法创建目标目录 {}", parent.display()))?;
    let temp = parent.join(format!(".elves-upgrade-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> anyhow::Result<()> {
        let mut from = File::open(source)
            .with_context(|| format!("无法读取安装暂存文件 {}", source.display()))?;
        let mut to = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .with_context(|| {
                format!(
                    "无法写入目标目录 {}（请确认目录写入权限或关闭占用程序）",
                    parent.display()
                )
            })?;
        std::io::copy(&mut from, &mut to)
            .with_context(|| format!("写入临时文件失败 {}", temp.display()))?;
        to.flush()?;
        to.sync_all()?;
        drop(to);
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows::Win32::Storage::FileSystem::{
                MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
            };
            use windows::core::PCWSTR;
            let from: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
            let to: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
            retry_on_transient_conflict(
                TRANSIENT_CONFLICT_RETRY_BUDGET,
                is_transient_move_conflict,
                || unsafe {
                    MoveFileExW(
                        PCWSTR(from.as_ptr()),
                        PCWSTR(to.as_ptr()),
                        MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                    )
                },
            )
            .with_context(|| {
                format!(
                    "无法替换目标文件 {}（请确认目录写入权限或文件未被占用）",
                    target.display()
                )
            })?;
        }
        #[cfg(not(windows))]
        std::fs::rename(&temp, target)
            .with_context(|| format!("无法替换目标文件 {}", target.display()))?;
        sync_parent(target)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn lock(directory: &Path, name: &str) -> anyhow::Result<File> {
    let path = directory.join(name);
    regular(&path)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    retry_on_transient_conflict(
        TRANSIENT_CONFLICT_RETRY_BUDGET,
        is_transient_lock_conflict,
        || file.try_lock_exclusive(),
    )
    .with_context(|| format!("Harness 尚有使用者，不能开始安装迁移：{name}"))?;
    Ok(file)
}

impl Pending {
    fn backup_dir(&self) -> anyhow::Result<PathBuf> {
        ensure!(uuid::Uuid::parse_str(&self.id).is_ok(), "升级批次身份无效");
        let path = self
            .state_directory
            .join("migrations")
            .join(format!("harness-storage-{}", self.id));
        match path.symlink_metadata() {
            Ok(metadata) => ensure!(
                metadata.is_dir() && !elves_core::is_link_metadata(&metadata),
                "升级备份路径不是普通目录"
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("无法核对升级备份目录"),
        }
        Ok(path)
    }

    fn target(&self, operation: &Operation) -> anyhow::Result<PathBuf> {
        let root = match operation.root.as_str() {
            "state" => &self.state_directory,
            "install" => self
                .install_directory
                .as_ref()
                .context("升级清单缺少安装目录")?,
            _ => anyhow::bail!("升级清单目标域无效"),
        };
        let relative = safe_relative(&operation.relative)?;
        let allowed = if operation.root == "install" {
            matches!(
                operation.relative.as_str(),
                "elves.exe" | "elves-manager.exe" | "elves-callback.exe"
            )
        } else {
            let first = relative
                .components()
                .next()
                .unwrap()
                .as_os_str()
                .to_string_lossy();
            matches!(
                first.as_ref(),
                "harness.db"
                    | crate::session_store_bridge::SESSION_STORE_DB_FILE
                    | storage::FORMAT_MARKER
                    | "claude-session-turns"
                    | "antigravity-session-turns"
                    | "remote-harness-task-records.json"
                    | "remote-access-receipts.journal"
                    | "remote-claude-sessions.json.pre-sharding"
                    | "claude-public-model-prices.json"
                    | storage::LEGACY_PROMPT_OPTIMIZATION_FILE
            ) || first.starts_with("quota-snapshot-v1-") && first.ends_with(".json")
                || Domain::ALL
                    .iter()
                    .any(|d| d.legacy_file() == Some(first.as_ref()))
        };
        ensure!(allowed, "迁移目标不在 Harness 数据范围");
        let target = root.join(relative);
        let mut parent = target.parent();
        while let Some(path) = parent.filter(|p| *p != root) {
            match path.symlink_metadata() {
                Ok(meta) => ensure!(
                    meta.is_dir() && !elves_core::is_link_metadata(&meta),
                    "迁移目录存在符号链接或非目录"
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error).context("无法核对迁移目标目录"),
            }
            parent = path.parent();
        }
        Ok(target)
    }

    fn add(
        &mut self,
        root: &str,
        relative: &str,
        replacement: Option<&Path>,
    ) -> anyhow::Result<()> {
        ensure!(
            !self
                .operations
                .iter()
                .any(|o| o.root == root && o.relative == relative),
            "迁移目标重复：{relative}"
        );
        let index = self.operations.len();
        let mut operation = Operation {
            root: root.into(),
            relative: relative.into(),
            before: None,
            after: None,
            backup: format!("before-{index}"),
            staged: format!("after-{index}"),
        };
        let target = self.target(&operation)?;
        operation.before = digest(&target)?;
        operation.after = replacement.map(digest).transpose()?.flatten();
        ensure!(
            replacement.is_none() || operation.after.is_some(),
            "安装暂存文件缺失"
        );
        // 用户要求按实际变更备份：相同程序只登记指纹供最终复核，不复制新旧 EXE。
        if operation.before == operation.after {
            self.operations.push(operation);
            return Ok(());
        }
        let backup_dir = self.backup_dir()?;
        if operation.before.is_some() {
            replace_file(&target, &backup_dir.join(&operation.backup))?;
            ensure!(
                digest(&backup_dir.join(&operation.backup))? == operation.before,
                "迁移备份校验失败"
            );
        }
        if let Some(replacement) = replacement {
            replace_file(replacement, &backup_dir.join(&operation.staged))?;
            ensure!(
                digest(&backup_dir.join(&operation.staged))? == operation.after,
                "安装暂存来源在复制期间变化"
            );
        }
        self.operations.push(operation);
        Ok(())
    }

    fn capture(&mut self, relative: &str) -> anyhow::Result<Option<PathBuf>> {
        safe_relative(relative)?;
        let backup_dir = self.backup_dir()?;
        if let Some(operation) = self
            .operations
            .iter()
            .find(|op| op.root == "state" && op.relative == relative)
        {
            return Ok(operation
                .before
                .as_ref()
                .map(|_| backup_dir.join(&operation.backup)));
        }
        // 缺失也登记指纹：转换期间新出现的同名业务文件不能被静默跳过。
        self.add("state", relative, None)?;
        let operation = self.operations.last().unwrap();
        Ok(operation
            .before
            .as_ref()
            .map(|_| backup_dir.join(&operation.backup)))
    }

    fn json_source(&mut self, relative: &str) -> anyhow::Result<Option<Value>> {
        let Some(backup) = self.capture(relative)? else {
            return Ok(None);
        };
        // 转换只读固定备份；最终核对的是备份时的源指纹，不能漏掉读完后、备份前的改动。
        json_file(&backup).with_context(|| format!("旧记录 {relative} 无法转换"))
    }

    fn stage_json(&mut self, relative: &str, value: &Value) -> anyhow::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        let index = if let Some(index) = self
            .operations
            .iter()
            .position(|op| op.root == "state" && op.relative == relative)
        {
            ensure!(
                self.operations[index].after.is_none(),
                "迁移目标重复：{relative}"
            );
            index
        } else {
            let index = self.operations.len();
            let mut operation = Operation {
                root: "state".into(),
                relative: relative.into(),
                before: None,
                after: Some(format!("{:x}", Sha256::digest(&bytes))),
                backup: format!("before-{index}"),
                staged: format!("after-{index}"),
            };
            operation.before = digest(&self.target(&operation)?)?;
            // 当前格式标记没有变化时，也只登记指纹，不生成两份相同的小文件。
            if operation.before == operation.after {
                self.operations.push(operation);
                return Ok(());
            }
            self.add("state", relative, None)?;
            self.operations.len() - 1
        };
        let staged = self.backup_dir()?.join(&self.operations[index].staged);
        crate::settings::atomic_write(&staged, &bytes)?;
        self.operations[index].after = digest(&staged)?;
        Ok(())
    }

    fn activation_order(&self) -> Vec<&Operation> {
        let mut operations: Vec<_> = self.operations.iter().collect();
        operations.sort_by_key(|operation| {
            if operation.root == "install" {
                0
            } else if operation.after.is_none() {
                3
            } else if operation.relative == storage::FILE {
                2
            } else {
                1
            }
        });
        operations
    }

    fn manifest(&self) -> Value {
        json!({
            "version": self.version,
            "id": self.id,
            "stateDirectory": self.state_directory,
            "installDirectory": self.install_directory,
            "operations": self.operations,
        })
    }

    fn verify_manifest(&self) -> anyhow::Result<()> {
        let existing = json_file(&self.backup_dir()?.join("manifest.json"))?
            .context("升级备份清单缺失，未自动恢复或解除保护")?;
        ensure!(
            existing == self.manifest(),
            "升级恢复记录与固定备份清单不一致，未改动数据"
        );
        Ok(())
    }

    fn persist(&self) -> anyhow::Result<()> {
        let bytes = serde_json::to_vec(self)?;
        ensure!(
            bytes.len() as u64 <= MAX_JSON,
            "升级恢复清单超过读取上限，未开始启用新版"
        );
        // 安装期间保留原路径与前后指纹；用户要求成功后清理，失败/中断时必须保留完整恢复材料。
        // 此清单固定描述同一批次；实时阶段只以根目录 pending 为准，不能从备份清单发起自动降级。
        let manifest = self.manifest();
        let path = self.backup_dir()?.join("manifest.json");
        if let Some(existing) = json_file(&path)? {
            ensure!(existing == manifest, "升级备份清单已被修改，未覆盖原记录");
        } else {
            crate::settings::atomic_write(&path, &serde_json::to_vec(&manifest)?)?;
        }
        crate::settings::atomic_write(&self.state_directory.join(storage::UPGRADE_PENDING), &bytes)
    }

    fn verify_sources(&self) -> anyhow::Result<()> {
        for operation in &self.operations {
            ensure!(
                digest(&self.target(operation)?)? == operation.before,
                "迁移期间来源已变化，未启用新版：{}",
                operation.relative
            );
        }
        Ok(())
    }

    fn apply(&self) -> anyhow::Result<()> {
        self.verify_sources()?;
        let backup = self.backup_dir()?;
        // 用户要求失败保留完整旧组合：先装入能识别 pending 的程序，数据启用后才归档旧源文件。
        for operation in self.activation_order() {
            if operation.before == operation.after {
                continue;
            }
            let target = self.target(operation)?;
            if let Some(expected) = &operation.after {
                let staged = backup.join(safe_relative(&operation.staged)?);
                ensure!(
                    digest(&staged)?.as_ref() == Some(expected),
                    "迁移暂存文件校验失败"
                );
                replace_file(&staged, &target)?;
            } else if operation.before.is_some() {
                std::fs::remove_file(&target)?;
                sync_parent(&target)?;
            }
            ensure!(digest(&target)? == operation.after, "迁移目标校验失败");
        }
        Ok(())
    }

    fn rollback(&self) -> anyhow::Result<()> {
        // 仅恢复未提交批次：新版被 pending 标记阻止启动，不能覆盖已经接受新业务写入的数据。
        ensure!(self.phase != "committed", "已经启用的新版不允许自动降级");
        let backup = self.backup_dir()?;
        // 恢复前先核对全部目标和所需原件，避免发现后面的损坏时已经还原了前面的文件。
        for operation in &self.operations {
            let current = digest(&self.target(operation)?)?;
            ensure!(
                current == operation.before || current == operation.after,
                "恢复目标被其他程序修改，请保留现场：{}",
                operation.relative
            );
            if current != operation.before
                && let Some(expected) = &operation.before
            {
                ensure!(
                    digest(&backup.join(safe_relative(&operation.backup)?))?.as_ref()
                        == Some(expected),
                    "旧版备份校验失败，未开始恢复"
                );
            }
        }
        // 先恢复旧数据，最后恢复旧程序；旧程序不认识新 pending 标记，不能提前恢复并让它读到半套数据。
        for operation in self.activation_order().into_iter().rev() {
            let target = self.target(operation)?;
            let current = digest(&target)?;
            if current == operation.before {
                continue;
            }
            ensure!(
                current == operation.after,
                "恢复目标被其他程序修改，请保留现场：{}",
                operation.relative
            );
            if let Some(expected) = &operation.before {
                let source = backup.join(safe_relative(&operation.backup)?);
                ensure!(
                    digest(&source)?.as_ref() == Some(expected),
                    "旧版备份校验失败"
                );
                replace_file(&source, &target)?;
            } else if current.is_some() {
                std::fs::remove_file(&target)?;
                sync_parent(&target)?;
            }
            ensure!(
                digest(&target)? == operation.before,
                "旧版恢复校验失败，未解除升级保护"
            );
        }
        Ok(())
    }
}

fn recover(state: &Path, install: Option<&Path>) -> anyhow::Result<()> {
    let marker = state.join(storage::UPGRADE_PENDING);
    let Some(value) = json_file(&marker)? else {
        return Ok(());
    };
    let pending: Pending = serde_json::from_value(value)?;
    ensure!(
        pending.version == 1
            && pending.state_directory == state
            && pending.install_directory.as_deref() == install,
        "未完成升级的用户或安装目录不匹配"
    );
    ensure!(
        matches!(pending.phase.as_str(), "prepared" | "committed"),
        "无法识别升级阶段，未自动恢复或覆盖数据"
    );
    // 用户要求未知/损坏状态保留现场：不能仅凭一份可解析的 pending 就恢复或开放业务。
    pending.verify_manifest()?;
    if pending.phase != "committed" {
        pending.rollback()?;
    } else {
        for operation in &pending.operations {
            ensure!(
                digest(&pending.target(operation)?)? == operation.after,
                "已提交升级的目标发生变化，未解除保护：{}",
                operation.relative
            );
        }
    }
    std::fs::remove_file(&marker)?;
    sync_parent(&marker)?;
    Ok(())
}

fn ensure_no_pending_upgrade(state: &Path) -> anyhow::Result<()> {
    let marker = state.join(storage::UPGRADE_PENDING);
    match marker.symlink_metadata() {
        Ok(_) => anyhow::bail!("仍有未完成安装，未清理任何备份：{}", marker.display()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => {
            Err(error).with_context(|| format!("无法核对未完成安装标记：{}", marker.display()))
        }
    }
}

fn installer_backup_file(name: &str) -> bool {
    let digits = |value: &str| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit());
    let base = |value: &str| {
        matches!(
            value,
            "manifest.json" | "database.new" | "session-store.db.new"
        ) || value.strip_prefix("before-").is_some_and(digits)
            || value.strip_prefix("after-").is_some_and(digits)
            || value
                .strip_prefix(".elves-upgrade-")
                .and_then(|value| value.strip_suffix(".tmp"))
                .is_some_and(|value| !value.is_empty())
    };
    base(name)
        || name
            .strip_suffix(".tmp")
            .and_then(|value| value.rsplit_once('.'))
            .is_some_and(|(name, suffix)| {
                base(name)
                    && suffix
                        .split_once('-')
                        .is_some_and(|(pid, sequence)| digits(pid) && digits(sequence))
            })
}

fn cleanup_backup(
    state: &Path,
    directory: &Path,
    report: &mut CleanupReport,
) -> anyhow::Result<()> {
    ensure_no_pending_upgrade(state)?;
    ensure!(
        directory.parent() == Some(state.join("migrations").as_path())
            && directory
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix("harness-storage-"))
                .is_some_and(
                    |id| uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
                ),
        "清理目标不在当前用户的安装备份目录"
    );
    let metadata = directory.symlink_metadata()?;
    ensure!(
        metadata.is_dir() && !elves_core::is_link_metadata(&metadata),
        "安装备份不是普通目录"
    );
    let entries: Vec<_> = std::fs::read_dir(directory)?.collect::<Result<_, _>>()?;
    // 用户于 2026-12-04 选定方案 B：pending 存在时，所有批次都是恢复材料，一个不删；
    // 安装成功且 pending 不存在时，所有批次都只是副本，包括仅存于备份的旧数据原件，一起删除。
    // 不依赖清单、身份或提交凭据，半成品、已回滚及删除中断的批次按同一文件白名单清理。
    // 必须在删除第一个文件前校验整个目录；不递归、不跟随 junction，也不删除未知附加文件。
    let mut files = Vec::new();
    for entry in entries {
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("备份文件名无效"))?;
        let metadata = entry.path().symlink_metadata()?;
        ensure!(
            installer_backup_file(&name)
                && metadata.is_file()
                && !elves_core::is_link_metadata(&metadata),
            "备份目录包含未知文件、子目录或链接，整批保留：{}",
            entry.path().display()
        );
        files.push((entry.path(), metadata.len()));
    }
    for (path, bytes) in files {
        ensure!(regular(&path)?, "待清理备份文件发生变化");
        std::fs::remove_file(path)?;
        // 用户要求清理统计反映实际完成量：后续文件或目录删除失败，也不能丢掉已删除文件的字节数。
        report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(bytes);
    }
    std::fs::remove_dir(directory)?;
    report.removed_directories += 1;
    sync_parent(directory)?;
    Ok(())
}

fn cleanup_completed_backups(state: &Path) -> CleanupReport {
    let mut report = CleanupReport::default();
    let result = (|| -> anyhow::Result<()> {
        // 调用者始终持有服务与数据库独占锁；只在本次成功提交且 pending 已解除后执行。
        ensure_no_pending_upgrade(state)?;
        let migrations = state.join("migrations");
        let metadata = migrations.symlink_metadata()?;
        ensure!(
            metadata.is_dir() && !elves_core::is_link_metadata(&metadata),
            "迁移目录不是普通目录"
        );
        for entry in std::fs::read_dir(&migrations)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name
                .to_str()
                .and_then(|name| name.strip_prefix("harness-storage-"))
            else {
                continue;
            };
            if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id) {
                continue;
            }
            if let Err(error) = cleanup_backup(state, &entry.path(), &mut report) {
                report
                    .warnings
                    .push(format!("{}：{error:#}", entry.path().display()));
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        report.warnings.push(format!("{error:#}"));
    }
    report
}

fn read_receipts(pending: &mut Pending) -> anyhow::Result<Option<Value>> {
    let snapshot = pending.json_source("remote-access-receipts.json")?;
    let journal = pending.capture("remote-access-receipts.journal")?;
    if snapshot.is_none() && journal.is_none() {
        return Ok(None);
    }
    let mut records = snapshot.unwrap_or_else(|| json!({}));
    let map = records.as_object_mut().context("旧回执主存档必须是对象")?;
    if let Some(journal) = journal {
        ensure!(
            journal.metadata()?.len() <= MAX_JSON,
            "回执日志超过迁移大小限制"
        );
        let bytes = std::fs::read(&journal)?;
        let parts: Vec<_> = bytes.split(|b| *b == b'\n').collect();
        for (index, line) in parts.iter().enumerate() {
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let entry: Value = match serde_json::from_slice::<CheckedValue>(line) {
                Ok(_) => serde_json::from_slice(line)?,
                // 只忽略没有换行终止、且解析器明确判断为未写完的末行；非法 JSON 或未知版本不吞掉。
                Err(e) if index + 1 == parts.len() && !bytes.ends_with(b"\n") && e.is_eof() => {
                    break;
                }
                Err(e) => return Err(e).context("旧回执日志损坏，未开始迁移"),
            };
            ensure!(entry["v"] == 1, "不支持的回执日志版本");
            let key = entry["key"]
                .as_str()
                .filter(|v| !v.is_empty())
                .context("回执日志缺少请求身份")?;
            if entry["receipt"].is_null() {
                map.remove(key);
            } else {
                map.insert(key.into(), entry["receipt"].clone());
            }
        }
    }
    Ok(Some(records))
}

fn migrate_claude(
    pending: &mut Pending,
    value: &mut Value,
) -> anyhow::Result<Vec<(elves_session_store::SessionMeta, Vec<Value>)>> {
    crate::claude::validate_storage(value)?;
    let mut session_store_seeds = Vec::new();
    for (id, conversation) in value["conversations"]
        .as_object_mut()
        .context("Claude 会话目录损坏")?
    {
        let canonical = id.strip_prefix("claude-").is_some_and(|native| {
            uuid::Uuid::parse_str(native).is_ok_and(|uuid| uuid.hyphenated().to_string() == native)
        });
        let object = conversation
            .as_object_mut()
            .context("Claude 会话记录损坏")?;
        object.remove("nativeJobId");
        // 与当前正文适配器一致：只有规范 ID 的共享会话正文迁入 SQLite 主存储，其他身份保留内联正文。
        if canonical && object.get("shared") == Some(&Value::Bool(true)) {
            let relative = format!("claude-session-turns/{id}.json");
            let inline = object.get("turns").cloned().unwrap_or_else(|| json!([]));
            let mut turns = if inline.as_array().is_some_and(|v| !v.is_empty()) {
                inline
            } else {
                pending.json_source(&relative)?.unwrap_or_else(|| json!([]))
            };
            let turn_list = turns.as_array_mut().context("Claude 正文不是轮次数组")?;
            for turn in turn_list.iter_mut() {
                if let Some(items) = turn["items"].as_array_mut() {
                    // 仅保留旧存档升级清理：移除历史版本曾误落盘的 `_nativePreview` 与 `native-live-*` 临时预览气泡。
                    items.retain(|item| {
                        item.get("_nativePreview").and_then(Value::as_bool) != Some(true)
                            && !item["id"]
                                .as_str()
                                .is_some_and(|id| id.starts_with("native-live-"))
                    });
                }
            }
            object.insert(
                "lastTurnStatus".into(),
                turn_list
                    .last()
                    .map_or(Value::Null, |turn| turn["status"].clone()),
            );
            if object["lastTurnStatus"].is_null() {
                object.insert("lastTurnStatus".into(), json!(""));
            }
            object.insert("turns".into(), json!([]));
            let native_id = object
                .get("nativeId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let title = object
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let created_at = object.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
            let updated_at = object
                .get("updatedAt")
                .and_then(Value::as_u64)
                .unwrap_or(created_at);
            let instance_id = object
                .get("config")
                .and_then(|cfg| cfg.get("distribution"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map_or_else(|| "claude:local".to_owned(), |d| format!("claude:{d}"));
            let mut meta = elves_session_store::SessionMeta::new(
                id.clone(),
                "claude".to_owned(),
                instance_id,
                native_id,
                title,
                i64::try_from(created_at).unwrap_or(i64::MAX),
                i64::try_from(updated_at).unwrap_or(i64::MAX),
            );
            meta.content_generation = 1;
            session_store_seeds.push((meta, std::mem::take(turn_list)));
        }
    }
    crate::claude::validate_storage(value)?;
    Ok(session_store_seeds)
}

fn upgrade_prices(mut value: Value) -> Option<Value> {
    let source = value["source"].as_str()?;
    let current_source = source == crate::public_prices::SOURCE;
    let legacy_litellm = source == crate::public_prices::LITELLM_SOURCE;
    if !current_source && !legacy_litellm {
        return None;
    }
    // 只转换当前及历史已知版本，不能把未来格式冒充当前版本计价；未知格式原件仅在安装事务内临时备份，成功后按方案 B 删除。
    if value.get("format").is_some_and(|format| {
        format
            .as_u64()
            .is_none_or(|v| v > crate::public_prices::FORMAT)
    }) {
        return None;
    }
    let models = crate::public_prices::normalize(&value["models"])?;
    if !current_source || value["format"] != crate::public_prices::FORMAT {
        // 旧单源或旧格式可能缺多源模型及新计价字段，安装时转成当前格式并要求下次采集；不伪造新的采集时间。
        value["needsRefresh"] = json!(true);
    }
    value["source"] = json!(crate::public_prices::SOURCE);
    value["format"] = json!(crate::public_prices::FORMAT);
    value["models"] = models;
    Some(value)
}

fn validate_domain(domain: Domain, value: &Value) -> anyhow::Result<()> {
    // 用户要求兼容转换止于安装阶段：无论新导入还是已存在的库，都必须通过业务实际读取校验。
    match domain {
        Domain::Codex => crate::codex::validate_storage(value),
        Domain::Claude => crate::claude::validate_storage(value),
        Domain::Antigravity => crate::antigravity::validate_storage(value),
        Domain::SharedSettings => crate::shared_settings::validate_storage(value),
        Domain::InstancePreferences => crate::instance_settings::validate_storage(value),
        Domain::Permissions => crate::permissions::validate_storage(value),
        Domain::Naming => crate::conversation_naming::validate_storage(value),
        Domain::Priority => {
            let _: Vec<String> =
                serde_json::from_value(value.clone()).context("优先事项名单损坏，未启用新版")?;
            Ok(())
        }
        Domain::Receipts => crate::receipts::validate_storage(value),
        Domain::ClaudeDeletions | Domain::AntigravityDeletions => {
            crate::session_deletion::validate_storage(value)
        }
        Domain::Quota => {
            for (id, record) in value.as_object().context("额度记录必须是对象")? {
                crate::quota_snapshot::validate_storage(record)?;
                ensure!(
                    crate::quota_snapshot::record_key_matches(id, record),
                    "额度快照绑定与记录身份不符，原记录未覆盖"
                );
            }
            Ok(())
        }
        Domain::InstanceConnections => crate::account_profile::validate_connections_storage(value),
        Domain::AccountProfiles => crate::account_profile::validate_accounts_storage(value),
        Domain::ApiProfiles => crate::account_profile::validate_apis_storage(value),
        Domain::ProfilePreferences => crate::account_profile::validate_preferences_storage(value),
        Domain::QuoteReferences => crate::quote_refs::validate_storage(value),
        Domain::ModelCatalogCache => crate::model_catalog_cache::validate_storage(value),
    }
}

fn validate_database(state: &Path) -> anyhow::Result<()> {
    ensure!(regular(&state.join(storage::FILE))?, "Harness 主库缺失");
    storage::check_format_marker(state)?;
    let connection = storage::open_connection(&state.join(storage::FILE), false)?;
    let check: String = connection.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    ensure!(check == "ok", "Harness 数据库完整性校验失败");
    for domain in Domain::ALL {
        if let Some(value) = storage::read_document(&connection, domain)? {
            validate_domain(domain, &value)?;
        }
    }
    Ok(())
}

/// 将历史独立的 `prompt-optimize-settings.json` 迁入 SQLite `Domain::SharedSettings`（`values.promptOptimization`），
/// 并通过 `pending.capture` 在安装提交时原子清理旧文件、失败时完整回滚；
/// 不符合新 schema（例如早期本地代理版 `version: 4`）或 `shared_settings` 已有该配置时，仅清理旧文件并记录为已失效缓存，避免阻塞升级。
/// 返回 `Ok(true)` 表示已对 `connection` 写入了新的共享设置文档。
fn migrate_prompt_optimization_into_db(
    pending: &mut Pending,
    connection: &mut rusqlite::Connection,
    report: &mut Report,
) -> anyhow::Result<bool> {
    let Some(backup) = pending.capture(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)? else {
        return Ok(false);
    };
    let parsed = json_file(&backup)
        .ok()
        .flatten()
        .and_then(|value| crate::prompt_optimization::validate_settings(&value, false).ok());
    let Some(validated) = parsed else {
        report.invalidated_caches += 1;
        return Ok(false);
    };

    let mut document = storage::read_document(connection, Domain::SharedSettings)?
        .unwrap_or_else(|| json!({"revision": 0, "values": {}}));
    let doc_obj = document.as_object_mut().context("共享设置文档不是对象")?;
    let revision = doc_obj.get("revision").and_then(Value::as_u64).unwrap_or(0);
    let values = doc_obj
        .entry("values")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("共享设置 values 不是对象")?;
    if values.contains_key("promptOptimization") {
        report.invalidated_caches += 1;
        return Ok(false);
    }
    values.insert(
        "promptOptimization".into(),
        serde_json::to_value(&validated)?,
    );
    let next_revision = revision
        .checked_add(1)
        .filter(|rev| *rev <= crate::shared_settings::MAX_REVISION)
        .context("共享设置修订号超出上限")?;
    doc_obj.insert("revision".into(), json!(next_revision));

    // 合并后若整体文档超过 shared_settings 256 KiB 上限，则不写入会导致后续保存永久 413 的超限文档，
    // 而是安全丢弃该旧独立文件并记入失效缓存，保障升级后共享设置始终可读写。
    if serde_json::to_vec(&document)?.len() > crate::shared_settings::MAX_BYTES {
        report.invalidated_caches += 1;
        return Ok(false);
    }

    validate_domain(Domain::SharedSettings, &document)?;
    storage::replace_document(connection, Domain::SharedSettings, &document, None)?;
    ensure!(
        storage::read_document(connection, Domain::SharedSettings)? == Some(document),
        "提示词优化设置迁入共享设置后回读校验失败"
    );
    report
        .imported_records
        .insert("prompt-optimization".into(), 1);
    Ok(true)
}

fn prepare_data(pending: &mut Pending, report: &mut Report) -> anyhow::Result<()> {
    let state = pending.state_directory.clone();
    ensure!(
        !storage::missing_database(&state)?,
        "Harness 主库缺失但仍有格式标记或恢复记录，未覆盖数据"
    );
    storage::check_format_marker(&state)?;
    if regular(&state.join(storage::FILE))? {
        validate_database(&state)?;
        // 用户要求：已有 harness.db 但仍遗留旧独立 prompt-optimize-settings.json 时，在安装阶段识别迁入 shared_settings 并删除旧文件。
        if regular(&state.join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE))? {
            let staged_db = pending.backup_dir()?.join("database.new");
            let source_ro = rusqlite::Connection::open_with_flags(
                state.join(storage::FILE),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            source_ro.execute(
                "VACUUM INTO ?1",
                rusqlite::params![staged_db.to_string_lossy().as_ref()],
            )?;
            drop(source_ro);
            let mut connection = storage::open_connection(&staged_db, false)?;
            let db_updated = migrate_prompt_optimization_into_db(pending, &mut connection, report)?;
            let check: String = connection.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
            ensure!(check == "ok", "迁移数据库完整性校验失败");
            connection.close().map_err(|(_, e)| e)?;
            if db_updated {
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&staged_db)?
                    .sync_all()?;
                pending.add("state", storage::FILE, Some(&staged_db))?;
            } else {
                let _ = std::fs::remove_file(&staged_db);
            }
            pending.stage_json(storage::FORMAT_MARKER, &storage::format_marker())?;
            return Ok(());
        }
        pending.stage_json(storage::FORMAT_MARKER, &storage::format_marker())?;
        report.already_current = true;
        return Ok(());
    }
    let staged_db = pending.backup_dir()?.join("database.new");
    let mut connection = storage::open_connection(&staged_db, true)?;
    let mut claude_session_seeds: Vec<(elves_session_store::SessionMeta, Vec<Value>)> = Vec::new();
    for domain in Domain::ALL {
        let Some(file) = domain.legacy_file() else {
            continue;
        };
        let value = if domain == Domain::Receipts {
            read_receipts(pending)?
        } else {
            pending.json_source(file)?
        };
        let Some(mut value) = value else { continue };
        if domain == Domain::Codex {
            let object = value.as_object_mut().context("Codex 主存档不是对象")?;
            object.remove("taskRecords");
        } else if domain == Domain::Claude {
            claude_session_seeds = migrate_claude(pending, &mut value)?;
        }
        validate_domain(domain, &value)?;
        storage::replace_document(&mut connection, domain, &value, None)?;
        ensure!(
            storage::read_document(&connection, domain)? == Some(value.clone()),
            "迁移回读校验失败：{file}"
        );
        report.imported_records.insert(
            domain.name().into(),
            storage::record_count(&connection, domain)?,
        );
    }
    // 将遗留的独立 prompt-optimize-settings.json 一并迁入新建库的 shared_settings。
    let _ = migrate_prompt_optimization_into_db(pending, &mut connection, report)?;
    for entry in std::fs::read_dir(&state)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("quota-snapshot-v1-") || !name.ends_with(".json") {
            continue;
        }
        let mut record = pending.json_source(&name)?.context("完整额度来源消失")?;
        ensure!(record["version"] == 1, "不支持的完整额度快照版本");
        let binding = record["binding"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("额度快照缺少实例绑定")?
            .to_owned();
        ensure!(
            name == format!(
                "quota-snapshot-v1-{}.json",
                elves_core::sha256_hex(&binding)
            ),
            "额度快照文件与实例绑定不符"
        );
        crate::quota_snapshot::validate_storage(&record)?;
        let scope = record["scope"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("额度快照缺少账号范围")?
            .to_owned();
        if let Some(obj) = record.as_object_mut() {
            obj.remove("version");
        }
        let mut values = match storage::read_document(&connection, Domain::Quota)? {
            Some(Value::Object(map)) => map,
            _ => serde_json::Map::new(),
        };
        let key = crate::quota_snapshot::scoped_key(&binding, &scope);
        values.insert(key, record);
        storage::replace_document(&mut connection, Domain::Quota, &Value::Object(values), None)?;
        *report.imported_records.entry("quota".into()).or_default() += 1;
    }
    for name in [
        "remote-access-receipts.journal",
        "remote-harness-task-records.json",
        "remote-claude-sessions.json.pre-sharding",
    ] {
        pending.capture(name)?;
    }
    let prices = state.join("claude-public-model-prices.json");
    if regular(&prices)? {
        let backup = pending
            .capture("claude-public-model-prices.json")?
            .context("公开价格缓存来源消失")?;
        match json_file(&backup).ok().flatten().and_then(upgrade_prices) {
            Some(prices) => pending.stage_json("claude-public-model-prices.json", &prices)?,
            None => {
                report.invalidated_caches += 1;
            }
        }
    }
    let check: String = connection.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    ensure!(check == "ok", "迁移数据库完整性校验失败");
    connection.close().map_err(|(_, e)| e)?;
    OpenOptions::new()
        .read(true)
        .write(true)
        .open(&staged_db)?
        .sync_all()?;
    pending.add("state", storage::FILE, Some(&staged_db))?;
    if !claude_session_seeds.is_empty() {
        let staged_session_db = pending.backup_dir()?.join("session-store.db.new");
        let existing_session_db = state.join(crate::session_store_bridge::SESSION_STORE_DB_FILE);
        if regular(&existing_session_db)? {
            let source_ro = rusqlite::Connection::open_with_flags(
                &existing_session_db,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            source_ro.execute(
                "VACUUM INTO ?1",
                rusqlite::params![staged_session_db.to_string_lossy().as_ref()],
            )?;
        }
        let session_conn = rusqlite::Connection::open(&staged_session_db)?;
        elves_session_store::init_schema(&session_conn)?;
        for (meta, turns) in &claude_session_seeds {
            let dirty_turns: Vec<(i64, &Value)> = turns
                .iter()
                .enumerate()
                .map(|(idx, turn)| (idx as i64, turn))
                .collect();
            let patch = elves_session_store::IncrementalTurnPatch {
                total_active_turns: turns.len(),
                dirty_turns,
            };
            elves_session_store::sync_session_turns_incremental(&session_conn, meta, &patch)?;
        }
        let session_check: String =
            session_conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        ensure!(session_check == "ok", "迁移会话主库完整性校验失败");
        session_conn.close().map_err(|(_, e)| e)?;
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(&staged_session_db)?
            .sync_all()?;
        pending.add(
            "state",
            crate::session_store_bridge::SESSION_STORE_DB_FILE,
            Some(&staged_session_db),
        )?;
    }
    pending.stage_json(storage::FORMAT_MARKER, &storage::format_marker())?;
    Ok(())
}

fn run(state: &Path, package: Option<(&Path, &Path)>) -> anyhow::Result<Report> {
    ensure!(
        state.is_absolute(),
        "安装迁移必须指定实际用户的绝对数据目录"
    );
    std::fs::create_dir_all(state)?;
    let state = state.canonicalize()?;
    let install = package
        .map(|(install, _)| {
            ensure!(install.is_absolute(), "安装目录必须是绝对路径");
            std::fs::create_dir_all(install)?;
            Ok::<_, anyhow::Error>(install.canonicalize()?)
        })
        .transpose()?;
    std::fs::create_dir_all(state.join("migrations"))?;
    let migrations = state.join("migrations").symlink_metadata()?;
    ensure!(
        migrations.is_dir() && !elves_core::is_link_metadata(&migrations),
        "迁移备份目录不能是符号链接"
    );
    // 同时阻止当前库使用者与尚未支持新存储锁的旧 Harness 服务重新启动。
    let _service = lock(&state, "harness-service.lock")?;
    let _storage = lock(&state, storage::USE_LOCK)?;
    recover(&state, install.as_deref())?;
    let mut pending = Pending {
        version: 1,
        id: uuid::Uuid::new_v4().to_string(),
        phase: "prepared".into(),
        state_directory: state.clone(),
        install_directory: install,
        operations: Vec::new(),
    };
    let backup_directory = pending.backup_dir()?;
    std::fs::create_dir(&backup_directory)?;
    let mut report = Report {
        backup_directory,
        ..Report::default()
    };
    prepare_data(&mut pending, &mut report)?;
    if let Some((_, staged)) = package {
        for name in ["elves.exe", "elves-manager.exe"] {
            ensure!(regular(&staged.join(name))?, "安装包缺少 {name}");
            pending.add("install", name, Some(&staged.join(name)))?;
        }
        if regular(&staged.join("elves-callback.exe"))? {
            pending.add(
                "install",
                "elves-callback.exe",
                Some(&staged.join("elves-callback.exe")),
            )?;
        }
    }
    report.changed_files = pending
        .operations
        .iter()
        .filter(|op| op.before != op.after)
        .count();
    report.backup_files = pending
        .operations
        .iter()
        .filter(|op| op.before.is_some() && op.before != op.after)
        .count();
    // 先验证备份和原数据未改变，再写启动阻断标记。直到 committed，任何失败都恢复旧组合。
    pending.verify_sources()?;
    pending.persist()?;
    // 用户要求“安装成功且没有问题”后清理：替换校验之外，再用运行时同一规则回读实际主库。
    if let Err(failure) = pending.apply().and_then(|_| validate_database(&state)) {
        match pending.rollback() {
            Ok(()) => {
                let marker = state.join(storage::UPGRADE_PENDING);
                std::fs::remove_file(&marker)?;
                sync_parent(&marker)?;
                return Err(failure).context("安装迁移失败，已保留旧程序和旧数据");
            }
            Err(recovery) => anyhow::bail!(
                "安装迁移失败：{failure:#}；恢复未完成：{recovery:#}。请保留备份并重新运行安装程序"
            ),
        }
    }
    pending.phase = "committed".into();
    pending.persist()?;
    crate::settings::atomic_write(&state.join(DONE), &serde_json::to_vec(&report)?)?;
    let marker = state.join(storage::UPGRADE_PENDING);
    std::fs::remove_file(&marker)?;
    sync_parent(&marker)?;
    // 清理是提交后的空间回收；失败只报告并留待下次成功安装重试，不能回滚已提交的新数据。
    report.cleanup = cleanup_completed_backups(&state);
    Ok(report)
}

/// 安装器必须在旧客户端退出后调用；迁移、程序替换和数据启用由同一份可恢复清单管理。
pub fn install(
    state: &Path,
    install_directory: &Path,
    package_directory: &Path,
) -> anyhow::Result<Report> {
    run(state, Some((install_directory, package_directory)))
}

#[cfg(test)]
pub(crate) fn migrate_fixture(state: &Path) -> anyhow::Result<Report> {
    run(state, None)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod legacy_preview_cleanup_tests {
    use super::*;

    #[test]
    fn upgrade_claude_strips_legacy_native_live_and_preview_items() {
        let directory = tempfile::tempdir().unwrap();
        let native_id = "11111111-2222-4333-8444-555555555555";
        let thread_id = format!("claude-{native_id}");
        let legacy = json!({
            "conversations": {
                &thread_id: {
                    "id": thread_id,
                    "backend": "claude",
                    "nativeId": native_id,
                    "title": "旧版存档",
                    "cwd": "E:\\fixture",
                    "linuxCwd": "/fixture",
                    "config": { "distribution": "wsl-elves-us", "user": "elves-test", "executable": "claude" },
                    "projectId": "p1",
                    "model": "claude-sonnet-4-5",
                    "effort": "low",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "pinned": false,
                    "unread": false,
                    "deleted": false,
                    "resumed": true,
                    "shared": true,
                    "turns": [{
                        "id": "turn-1",
                        "status": "completed",
                        "items": [
                            { "id": "u-1", "type": "userMessage", "content": [{ "type": "text", "text": "question" }] },
                            { "id": "native-live-native-user", "type": "agentMessage", "text": "legacy live fragment" },
                            { "id": "a-preview", "type": "agentMessage", "text": "legacy marked fragment", "_nativePreview": true },
                            { "id": "reply-0", "type": "agentMessage", "text": "canonical reply", "status": "completed" }
                        ]
                    }]
                }
            }
        });
        std::fs::write(
            directory.path().join("remote-claude-sessions.json"),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();
        migrate_fixture(directory.path()).unwrap();
        let store = elves_session_store::SessionStore::open(
            directory
                .path()
                .join(crate::session_store_bridge::SESSION_STORE_DB_FILE),
        )
        .unwrap();
        let upgraded = store
            .load_session_turns_hydrated(&thread_id)
            .unwrap()
            .expect("升级后共享会话正文应已写入 session-store.db");
        let items = upgraded[0]["items"].as_array().unwrap();
        let ids: Vec<&str> = items.iter().map(|i| i["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["u-1", "reply-0"]);
    }
}
