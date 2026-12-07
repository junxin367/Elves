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
                meta.is_file() && !storage::is_link(&meta),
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
                metadata.is_dir() && !storage::is_link(&metadata),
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
                "elves.exe" | "elves-manager.exe"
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
                    meta.is_dir() && !storage::is_link(&meta),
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
        matches!(value, "manifest.json" | "database.new")
            || value.strip_prefix("before-").is_some_and(digits)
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
        metadata.is_dir() && !storage::is_link(&metadata),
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
            installer_backup_file(&name) && metadata.is_file() && !storage::is_link(&metadata),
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
            metadata.is_dir() && !storage::is_link(&metadata),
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

fn migrate_claude(pending: &mut Pending, value: &mut Value) -> anyhow::Result<()> {
    crate::claude::validate_storage(value)?;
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
        // 与当前正文适配器一致：只有规范 ID 才作为侧文件名，其他已支持身份保留内联正文，不重命名或丢弃。
        if canonical && object.get("shared") == Some(&Value::Bool(true)) {
            let relative = format!("claude-session-turns/{id}.json");
            let inline = object.get("turns").cloned().unwrap_or_else(|| json!([]));
            let mut turns = if inline.as_array().is_some_and(|v| !v.is_empty()) {
                inline
            } else {
                pending.json_source(&relative)?.unwrap_or_else(|| json!([]))
            };
            for turn in turns.as_array_mut().context("Claude 正文不是轮次数组")? {
                if let Some(items) = turn["items"].as_array_mut() {
                    items.retain(|item| {
                        item["_nativePreview"] != true
                            && !item["id"]
                                .as_str()
                                .is_some_and(|id| id.starts_with("native-live-"))
                    });
                }
            }
            object.insert(
                "lastTurnStatus".into(),
                turns
                    .as_array()
                    .unwrap()
                    .last()
                    .map_or(Value::Null, |turn| turn["status"].clone()),
            );
            if object["lastTurnStatus"].is_null() {
                object.insert("lastTurnStatus".into(), json!(""));
            }
            object.insert("turns".into(), json!([]));
            pending.stage_json(&relative, &turns)?;
        }
    }
    crate::claude::validate_storage(value)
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
    let doc_obj = document
        .as_object_mut()
        .context("共享设置文档不是对象")?;
    let revision = doc_obj
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let values = doc_obj
        .entry("values")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .context("共享设置 values 不是对象")?;
    if values.contains_key("promptOptimization") {
        report.invalidated_caches += 1;
        return Ok(false);
    }
    values.insert("promptOptimization".into(), serde_json::to_value(&validated)?);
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
            let check: String =
                connection.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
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
            migrate_claude(pending, &mut value)?;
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
            name == format!("quota-snapshot-v1-{}.json", crate::hash(&binding)),
            "额度快照文件与实例绑定不符"
        );
        crate::quota_snapshot::validate_storage(&record)?;
        let scope = record["scope"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("额度快照缺少账号范围")?
            .to_owned();
        record.as_object_mut().unwrap().remove("version");
        let mut values =
            storage::read_document(&connection, Domain::Quota)?.unwrap_or_else(|| json!({}));
        let key = crate::quota_snapshot::scoped_key(&binding, &scope);
        values.as_object_mut().unwrap().insert(key, record);
        storage::replace_document(&mut connection, Domain::Quota, &values, None)?;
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
        migrations.is_dir() && !storage::is_link(&migrations),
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
mod tests {
    use super::*;

    #[test]
    fn storage_handoff_current_database_business_values_are_validated_before_upgrade() {
        for (domain, value) in [
            (
                Domain::SharedSettings,
                json!({"revision":1,"values":"broken"}),
            ),
            (
                Domain::Quota,
                json!({"instance":{"binding":"another-instance","scope":"account","usage":null}}),
            ),
            (
                Domain::Receipts,
                json!({"device:request":{
                    "deviceId":"device","requestId":"request","payloadHash":"a".repeat(64),
                    "createdAtMs":1,"state":"unsupported","result":null,"compacted":false
                }}),
            ),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let database = storage::Database::open(directory.path()).unwrap();
            database.write(domain, &value).unwrap();
            drop(database);
            let before = std::fs::read(directory.path().join(storage::FILE)).unwrap();
            assert!(
                migrate_fixture(directory.path()).is_err(),
                "页面完整性与 JSON 合法不能替代业务校验：{domain:?}"
            );
            assert_eq!(
                std::fs::read(directory.path().join(storage::FILE)).unwrap(),
                before
            );
            assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
        }
    }

    #[test]
    fn storage_handoff_oversized_deletion_guard_is_rejected_before_activation() {
        let directory = tempfile::tempdir().unwrap();
        let native = uuid::Uuid::new_v4().to_string();
        let thread = format!("claude-{native}");
        let record = json!({&thread:{
            "threadId":thread,"instanceId":"claude:wsl:fixture","nativeIds":vec![native;4097],
            "threadIds":[thread],"deviceId":"device","requestId":"request","state":"pending",
            "plan":{},"environment":{},"payloadHash":"a".repeat(64)
        }});
        let original = serde_json::to_vec(&record).unwrap();
        let path = directory.path().join("claude-permanent-deletions.json");
        std::fs::write(&path, &original).unwrap();
        assert!(
            migrate_fixture(directory.path()).is_err(),
            "不能迁入运行时必然拒绝的删除保护记录"
        );
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(!directory.path().join(storage::FILE).exists());
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn boundary_recovery_rejects_a_pending_plan_that_disagrees_with_its_manifest() {
        for damage in ["pending", "missing-manifest", "changed-manifest"] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("remote-shared-settings.json");
            std::fs::write(&path, b"old").unwrap();
            let mut pending = pending(directory.path());
            pending
                .stage_json("remote-shared-settings.json", &json!({"new":true}))
                .unwrap();
            pending.persist().unwrap();
            pending.apply().unwrap();
            let active = std::fs::read(&path).unwrap();
            if damage == "pending" {
                let mut damaged = serde_json::to_value(&pending).unwrap();
                damaged["operations"] = json!([]);
                std::fs::write(
                    directory.path().join(storage::UPGRADE_PENDING),
                    damaged.to_string(),
                )
                .unwrap();
            } else {
                let manifest = pending.backup_dir().unwrap().join("manifest.json");
                if damage == "missing-manifest" {
                    std::fs::remove_file(manifest).unwrap();
                } else {
                    std::fs::write(manifest, b"{}").unwrap();
                }
            }
            assert!(recover(&pending.state_directory, None).is_err(), "{damage}");
            assert!(directory.path().join(storage::UPGRADE_PENDING).exists());
            assert_eq!(std::fs::read(&path).unwrap(), active);
        }
    }

    #[test]
    fn boundary_committed_recovery_does_not_unlock_modified_targets() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remote-shared-settings.json");
        std::fs::write(&path, b"old").unwrap();
        let mut pending = pending(directory.path());
        pending
            .stage_json("remote-shared-settings.json", &json!({"new":true}))
            .unwrap();
        pending.persist().unwrap();
        pending.apply().unwrap();
        pending.phase = "committed".into();
        pending.persist().unwrap();
        let active = std::fs::read(&path).unwrap();
        std::fs::write(&path, b"changed-after-commit").unwrap();
        assert!(recover(&pending.state_directory, None).is_err());
        assert!(directory.path().join(storage::UPGRADE_PENDING).exists());
        assert_eq!(std::fs::read(&path).unwrap(), b"changed-after-commit");
        std::fs::write(&path, active).unwrap();
        recover(&pending.state_directory, None).unwrap();
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn boundary_rollback_preflights_every_target_before_restoring_any_file() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("remote-shared-settings.json");
        let second = directory.path().join("remote-instance-preferences.json");
        std::fs::write(&first, b"first-before").unwrap();
        std::fs::write(&second, b"second-before").unwrap();
        let mut pending = pending(directory.path());
        pending
            .stage_json("remote-shared-settings.json", &json!({"first":"after"}))
            .unwrap();
        pending
            .stage_json(
                "remote-instance-preferences.json",
                &json!({"second":"after"}),
            )
            .unwrap();
        pending.persist().unwrap();
        pending.apply().unwrap();
        let second_after = std::fs::read(&second).unwrap();
        std::fs::write(&first, b"changed-externally").unwrap();
        assert!(pending.rollback().is_err());
        assert_eq!(std::fs::read(&first).unwrap(), b"changed-externally");
        assert_eq!(
            std::fs::read(second).unwrap(),
            second_after,
            "不能先恢复一个文件再发现其他文件已被改动"
        );
    }

    #[test]
    fn boundary_existing_database_is_checked_beyond_sqlite_page_integrity() {
        let directory = tempfile::tempdir().unwrap();
        let database = storage::Database::open(directory.path()).unwrap();
        database
            .write(Domain::Codex, &json!({"threadPins":["keep"]}))
            .unwrap();
        drop(database);
        let connection = rusqlite::Connection::open(directory.path().join(storage::FILE)).unwrap();
        connection
            .execute("DELETE FROM document_shapes WHERE domain='codex'", [])
            .unwrap();
        drop(connection);
        let original = std::fs::read(directory.path().join(storage::FILE)).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert_eq!(
            std::fs::read(directory.path().join(storage::FILE)).unwrap(),
            original
        );
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn boundary_future_price_cache_is_invalidated_and_committed_backup_is_cleaned() {
        let directory = tempfile::tempdir().unwrap();
        let price = json!({"format":999,"source":crate::public_prices::SOURCE,
            "fetchedAtMs":123,"models":{"sample":{"input_cost_per_token":0.00001}}});
        let filename = "claude-public-model-prices.json";
        std::fs::write(directory.path().join(filename), price.to_string()).unwrap();
        let report = migrate_fixture(directory.path()).unwrap();
        assert_eq!(report.invalidated_caches, 1);
        assert!(!directory.path().join(filename).exists());
        assert!(!report.backup_directory.exists());
        assert_eq!(report.cleanup.removed_directories, 1);
        assert!(report.cleanup.warnings.is_empty());
    }

    fn receipt(state: &str) -> Value {
        serde_json::to_value(crate::Receipt {
            device_id: "device".into(),
            request_id: "request".into(),
            payload_hash: "a".repeat(64),
            created_at_ms: 123,
            state: state.into(),
            result: Some(json!({"messageId":"native-message"})),
            compacted: false,
        })
        .unwrap()
    }

    #[test]
    fn installer_replays_receipts_without_changing_identity_or_discarding_unknown_results() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("remote-access-receipts.json"),
            json!({"device:request":receipt("pending")}).to_string(),
        )
        .unwrap();
        let journal = format!(
            "{}\n{{\"v\":1,\"key\":\"unfinished\"",
            json!({
            "v":1,"key":"device:request","receipt":receipt("unknown")})
        );
        std::fs::write(
            directory.path().join("remote-access-receipts.journal"),
            journal,
        )
        .unwrap();
        migrate_fixture(directory.path()).unwrap();
        let value = storage::read_only(directory.path(), Domain::Receipts)
            .unwrap()
            .unwrap();
        assert_eq!(value["device:request"], receipt("unknown"));
        assert!(
            !directory
                .path()
                .join("remote-access-receipts.json")
                .exists()
        );
        assert!(
            !directory
                .path()
                .join("remote-access-receipts.journal")
                .exists()
        );
    }

    #[test]
    fn invalid_completed_journal_lines_and_future_versions_stop_before_activation() {
        for text in ["{\"v\":2,\"key\":\"d:r\"}\n", "{broken}\n", "{broken\n{}\n"] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("remote-access-receipts.journal");
            std::fs::write(&path, text).unwrap();
            assert!(migrate_fixture(directory.path()).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
            assert!(!directory.path().join(storage::FILE).exists());
            assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
        }
    }

    #[test]
    fn old_quota_pairs_keep_collection_time_scope_and_windows() {
        let directory = tempfile::tempdir().unwrap();
        let at = crate::now_ms() - 10 * 86_400_000;
        let usage = json!({"source":"claude-native-usage","observedAtMs":at,
            "fiveHour":{"usedPercentage":12,"resetsAt":at+18_000_000},
            "sevenDay":{"usedPercentage":38,"resetsAt":at+604_800_000}});
        let record =
            json!({"version":1,"binding":"instance-binding","scope":"account-scope","usage":usage});
        let file = format!("quota-snapshot-v1-{}.json", crate::hash("instance-binding"));
        std::fs::write(directory.path().join(&file), record.to_string()).unwrap();
        migrate_fixture(directory.path()).unwrap();
        let database = storage::Database::open(directory.path()).unwrap();
        let key = crate::quota_snapshot::scoped_key("instance-binding", "account-scope");
        let restored = database.record(Domain::Quota, &key).unwrap().unwrap();
        assert_eq!(restored["usage"], usage);
        assert_eq!(restored["scope"], "account-scope");
        assert!(!directory.path().join(file).exists());
    }

    #[test]
    fn migration_requires_exclusive_access_and_never_reimports_over_new_writes() {
        let directory = tempfile::tempdir().unwrap();
        let database = storage::Database::open(directory.path()).unwrap();
        database
            .write(Domain::Codex, &json!({"threadPins":["new"]}))
            .unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        drop(database);
        assert!(migrate_fixture(directory.path()).unwrap().already_current);
        assert_eq!(
            storage::read_only(directory.path(), Domain::Codex)
                .unwrap()
                .unwrap()["threadPins"],
            json!(["new"])
        );
    }

    #[test]
    fn completed_upgrade_cleans_backups_but_keeps_missing_database_protection() {
        let directory = tempfile::tempdir().unwrap();
        let original = br#"{"threadPins":["keep"]}"#;
        let filename = "remote-harness-state.json";
        std::fs::write(directory.path().join(filename), original).unwrap();
        let report = migrate_fixture(directory.path()).unwrap();
        assert!(!report.backup_directory.exists());
        assert_eq!(report.cleanup.removed_directories, 1);
        assert!(report.cleanup.warnings.is_empty());
        assert_eq!(
            storage::read_only(directory.path(), Domain::Codex)
                .unwrap()
                .unwrap()["threadPins"],
            json!(["keep"])
        );
        assert!(directory.path().join(storage::FORMAT_MARKER).is_file());
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());

        std::fs::remove_file(directory.path().join(storage::FILE)).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert!(!directory.path().join(storage::FILE).exists());
        // 即使格式标记意外丢失，成功升级报告仍证明此处已有数据，不能重新导入空状态。
        std::fs::remove_file(directory.path().join(storage::FORMAT_MARKER)).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert!(!directory.path().join(storage::FILE).exists());
        assert!(directory.path().join(DONE).is_file());
    }

    #[test]
    fn existing_database_marker_is_verified_and_registered_by_upgrade() {
        let directory = tempfile::tempdir().unwrap();
        drop(storage::Database::open(directory.path()).unwrap());
        std::fs::remove_file(directory.path().join(storage::FORMAT_MARKER)).unwrap();
        assert!(migrate_fixture(directory.path()).unwrap().already_current);
        assert_eq!(
            json_file(&directory.path().join(storage::FORMAT_MARKER)).unwrap(),
            Some(storage::format_marker())
        );
        std::fs::write(
            directory.path().join(storage::FORMAT_MARKER),
            br#"{"format":999}"#,
        )
        .unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert_eq!(
            std::fs::read(directory.path().join(storage::FORMAT_MARKER)).unwrap(),
            br#"{"format":999}"#
        );
    }

    fn pending(directory: &Path) -> Pending {
        let value = Pending {
            version: 1,
            id: uuid::Uuid::new_v4().to_string(),
            phase: "prepared".into(),
            state_directory: directory.canonicalize().unwrap(),
            install_directory: None,
            operations: Vec::new(),
        };
        std::fs::create_dir_all(value.backup_dir().unwrap()).unwrap();
        value
    }

    #[test]
    fn conversion_uses_the_backup_and_detects_source_changes_or_new_files() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("remote-harness-state.json");
        std::fs::write(&source, br#"{"threadPins":["old"]}"#).unwrap();
        let mut pending = pending(directory.path());
        let snapshot = pending
            .json_source("remote-harness-state.json")
            .unwrap()
            .unwrap();
        assert_eq!(snapshot["threadPins"], json!(["old"]));
        std::fs::write(&source, br#"{"threadPins":["changed"]}"#).unwrap();
        assert!(pending.verify_sources().is_err());
        assert_eq!(
            pending
                .json_source("remote-harness-state.json")
                .unwrap()
                .unwrap(),
            snapshot
        );

        std::fs::write(&source, br#"{"threadPins":["old"]}"#).unwrap();
        assert!(
            pending
                .json_source("remote-instance-preferences.json")
                .unwrap()
                .is_none()
        );
        std::fs::write(
            directory.path().join("remote-instance-preferences.json"),
            b"{}",
        )
        .unwrap();
        assert!(pending.verify_sources().is_err());
    }

    #[test]
    fn a_program_replacement_failure_does_not_retire_legacy_data_first() {
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("installed");
        std::fs::create_dir(&installed).unwrap();
        let source = directory.path().join("remote-harness-state.json");
        std::fs::write(&source, b"old-data").unwrap();
        std::fs::write(installed.join("elves.exe"), b"old-program").unwrap();
        let package = directory.path().join("new-program");
        std::fs::write(&package, b"new-program").unwrap();
        let mut pending = pending(directory.path());
        pending.install_directory = Some(installed.clone());
        pending.capture("remote-harness-state.json").unwrap();
        pending.add("install", "elves.exe", Some(&package)).unwrap();
        let program = pending.operations.last().unwrap();
        std::fs::write(
            pending.backup_dir().unwrap().join(&program.staged),
            b"damaged",
        )
        .unwrap();
        pending.persist().unwrap();
        assert!(pending.apply().is_err());
        assert_eq!(std::fs::read(&source).unwrap(), b"old-data");
        assert_eq!(
            std::fs::read(installed.join("elves.exe")).unwrap(),
            b"old-program"
        );
        pending.rollback().unwrap();
    }

    #[test]
    fn duplicate_record_keys_are_rejected_without_losing_the_original() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("remote-harness-state.json");
        let bytes = br#"{"localProjects":{"same":{"path":"one"},"same":{"path":"two"}}}"#;
        std::fs::write(&source, bytes).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert_eq!(std::fs::read(source).unwrap(), bytes);
        assert!(!directory.path().join(storage::FILE).exists());
    }

    #[test]
    fn malformed_priority_records_are_not_activated_as_an_unreadable_database() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("harness-recent-priority.json");
        let bytes = br#"["valid-id",{"id":"unexpected-object"}]"#;
        std::fs::write(&source, bytes).unwrap();
        assert!(migrate_fixture(directory.path()).is_err());
        assert_eq!(std::fs::read(source).unwrap(), bytes);
        assert!(!directory.path().join(storage::FILE).exists());
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn interrupted_activation_blocks_runtime_and_restores_the_old_combination() {
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("installed");
        std::fs::create_dir(&installed).unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(installed.join(name), b"old-program").unwrap();
        }
        let package = directory.path().join("new-program");
        std::fs::write(&package, b"new-program").unwrap();
        let path = directory.path().join("remote-harness-state.json");
        let original = br#"{"threadPins":["keep"]}"#;
        std::fs::write(&path, original).unwrap();
        let mut pending = pending(directory.path());
        pending.install_directory = Some(installed.clone());
        prepare_data(&mut pending, &mut Report::default()).unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            pending.add("install", name, Some(&package)).unwrap();
        }
        pending.persist().unwrap();
        pending.apply().unwrap();
        assert!(!path.exists());
        assert!(directory.path().join(storage::FILE).is_file());
        assert_eq!(
            std::fs::read(installed.join("elves.exe")).unwrap(),
            b"new-program"
        );
        assert!(storage::Database::open(directory.path()).is_err());
        recover(
            &pending.state_directory,
            pending.install_directory.as_deref(),
        )
        .unwrap();
        assert_eq!(std::fs::read(path).unwrap(), original);
        for name in ["elves.exe", "elves-manager.exe"] {
            assert_eq!(std::fs::read(installed.join(name)).unwrap(), b"old-program");
        }
        assert!(!directory.path().join(storage::FILE).exists());
        assert!(!directory.path().join(storage::FORMAT_MARKER).exists());
        assert!(!directory.path().join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn installation_cleans_backups_and_reinstall_does_not_copy_unchanged_files() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let installed = directory.path().join("installed");
        let package = directory.path().join("package");
        for path in [&state, &installed, &package] {
            std::fs::create_dir(path).unwrap();
        }
        std::fs::write(
            state.join("remote-harness-state.json"),
            br#"{"threadPins":["old"]}"#,
        )
        .unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(installed.join(name), format!("old-{name}")).unwrap();
            std::fs::write(package.join(name), format!("new-{name}")).unwrap();
        }
        let report = install(&state, &installed, &package).unwrap();
        assert!(report.backup_files >= 3);
        assert!(!report.backup_directory.exists());
        assert!(report.cleanup.warnings.is_empty());
        for name in ["elves.exe", "elves-manager.exe"] {
            assert_eq!(
                std::fs::read(installed.join(name)).unwrap(),
                format!("new-{name}").as_bytes()
            );
        }
        let database = storage::Database::open(&state).unwrap();
        assert_eq!(
            database.read(Domain::Codex).unwrap().unwrap()["threadPins"],
            json!(["old"])
        );
        database
            .write(Domain::Codex, &json!({"threadPins":["new-write"]}))
            .unwrap();
        drop(database);
        let reinstalled = install(&state, &installed, &package).unwrap();
        assert!(reinstalled.already_current);
        assert_eq!(reinstalled.changed_files, 0);
        assert_eq!(reinstalled.backup_files, 0);
        assert!(!reinstalled.backup_directory.exists());
        assert!(reinstalled.cleanup.warnings.is_empty());
        assert_eq!(
            storage::read_only(&state, Domain::Codex).unwrap().unwrap()["threadPins"],
            json!(["new-write"])
        );
        assert!(!report.backup_directory.exists());
        assert!(state.join(DONE).is_file());
        assert!(!state.join(storage::UPGRADE_PENDING).exists());
    }

    #[test]
    fn unchanged_files_are_checked_without_creating_payload_copies() {
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("installed");
        std::fs::create_dir(&installed).unwrap();
        let program = installed.join("elves.exe");
        std::fs::write(&program, b"same-program").unwrap();
        let marker = directory.path().join(storage::FORMAT_MARKER);
        std::fs::write(
            &marker,
            serde_json::to_vec(&storage::format_marker()).unwrap(),
        )
        .unwrap();
        let mut pending = pending(directory.path());
        pending.install_directory = Some(installed);
        pending.add("install", "elves.exe", Some(&program)).unwrap();
        pending
            .stage_json(storage::FORMAT_MARKER, &storage::format_marker())
            .unwrap();
        assert_eq!(
            std::fs::read_dir(pending.backup_dir().unwrap())
                .unwrap()
                .count(),
            0
        );
        pending.apply().unwrap();
        std::fs::write(&program, b"changed-externally").unwrap();
        assert!(
            pending.verify_sources().is_err(),
            "未复制不等于可以省略并发改动校验"
        );
    }

    #[test]
    fn first_install_stages_new_files_without_backing_up_missing_files() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let installed = directory.path().join("installed");
        let package = directory.path().join("package");
        std::fs::create_dir(&package).unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(package.join(name), b"new-program").unwrap();
        }
        let report = install(&state, &installed, &package).unwrap();
        assert_eq!(report.backup_files, 0);
        assert_eq!(report.changed_files, 4);
        assert!(!report.backup_directory.exists());
        assert!(storage::Database::open(&state).is_ok());
    }

    fn legacy_program_backup(state: &Path, installed: &Path) -> Pending {
        let mut pending = pending(state);
        pending.install_directory = Some(installed.canonicalize().unwrap());
        let staged = state.join("package-fixture");
        std::fs::write(&staged, b"new-program").unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(installed.join(name), b"old-program").unwrap();
            pending.add("install", name, Some(&staged)).unwrap();
        }
        std::fs::write(
            pending.backup_dir().unwrap().join("manifest.json"),
            serde_json::to_vec(&pending.manifest()).unwrap(),
        )
        .unwrap();
        pending
    }

    #[test]
    fn successful_install_reclaims_legacy_program_backups_but_preserves_unknown_data() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let installed = directory.path().join("installed");
        let package = directory.path().join("package");
        for path in [&state, &installed, &package] {
            std::fs::create_dir(path).unwrap();
        }
        drop(storage::Database::open(&state).unwrap());
        let legacy = legacy_program_backup(&state, &installed);
        let failed = pending(&state);
        std::fs::write(failed.backup_dir().unwrap().join("unidentified"), b"keep").unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(package.join(name), b"next-program").unwrap();
        }
        let report = install(&state, &installed, &package).unwrap();
        assert!(!legacy.backup_dir().unwrap().exists());
        assert!(!report.backup_directory.exists());
        assert_eq!(report.cleanup.removed_directories, 2);
        assert!(report.cleanup.reclaimed_bytes > 0);
        assert_eq!(report.cleanup.warnings.len(), 1);
        assert_eq!(
            std::fs::read(failed.backup_dir().unwrap().join("unidentified")).unwrap(),
            b"keep"
        );
    }

    #[test]
    fn cleanup_never_runs_while_an_upgrade_is_pending() {
        let directory = tempfile::tempdir().unwrap();
        let active = pending(directory.path());
        active.persist().unwrap();
        let unfinished = pending(directory.path());
        std::fs::write(
            unfinished.backup_dir().unwrap().join("before-0"),
            b"only-backup",
        )
        .unwrap();
        let marker = directory.path().join(storage::UPGRADE_PENDING);
        // 甚至标记损坏或变成目录也属于“存在”，不能推断没有进行中的安装。
        for marker_is_directory in [false, true] {
            if marker_is_directory {
                std::fs::remove_file(&marker).unwrap();
                std::fs::create_dir(&marker).unwrap();
            } else {
                std::fs::write(&marker, b"broken").unwrap();
            }
            let report = cleanup_completed_backups(&active.state_directory);
            assert_eq!(report.removed_directories, 0);
            assert_eq!(report.warnings.len(), 1);
            assert!(active.backup_dir().unwrap().join("manifest.json").exists());
            assert!(unfinished.backup_dir().unwrap().join("before-0").exists());
        }
    }

    #[test]
    fn cleanup_preflights_unknown_entries_and_retries_interrupted_deletion() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("remote-harness-state.json");
        std::fs::write(&source, b"old").unwrap();
        let mut pending = pending(directory.path());
        pending.capture("remote-harness-state.json").unwrap();
        pending.persist().unwrap();
        std::fs::remove_file(directory.path().join(storage::UPGRADE_PENDING)).unwrap();
        let backup = pending.backup_dir().unwrap();
        std::fs::write(backup.join("after-0"), b"staged").unwrap();
        std::fs::create_dir(backup.join("unexpected")).unwrap();
        let mut report = CleanupReport::default();
        assert!(cleanup_backup(&pending.state_directory, &backup, &mut report).is_err());
        assert_eq!(
            report.reclaimed_bytes, 0,
            "预检不通过时不得删除或计入释放空间"
        );
        assert_eq!(std::fs::read(backup.join("before-0")).unwrap(), b"old");
        std::fs::remove_dir(backup.join("unexpected")).unwrap();
        // 清理不需要凭据：删除了部分副本和清单后中断，下次仍可删完剩余的 after-0。
        std::fs::remove_file(backup.join("before-0")).unwrap();
        std::fs::remove_file(backup.join("manifest.json")).unwrap();
        assert!(cleanup_backup(&pending.state_directory, &backup, &mut report).is_ok());
        assert_eq!(report.reclaimed_bytes, b"staged".len() as u64);
        assert_eq!(report.removed_directories, 1);
        assert!(!backup.exists());
        assert_eq!(std::fs::read(source).unwrap(), b"old");
    }

    #[test]
    fn cleanup_removes_partial_batches_and_backup_only_originals_without_manifest_identity() {
        for manifest in [None, Some(b"{broken".as_slice()), Some(b"{}".as_slice())] {
            let directory = tempfile::tempdir().unwrap();
            let backup = pending(directory.path());
            let path = backup.backup_dir().unwrap();
            for name in [
                "before-0",
                "after-123",
                "database.new",
                ".elves-upgrade-interrupted.tmp",
                "manifest.json.123-0.tmp",
                "before-0.123-1.tmp",
                "after-1.123-2.tmp",
                "database.new.123-3.tmp",
                ".elves-upgrade-part.tmp.123-4.tmp",
            ] {
                std::fs::write(path.join(name), b"only-existing-original").unwrap();
            }
            if let Some(bytes) = manifest {
                std::fs::write(path.join("manifest.json"), bytes).unwrap();
            }
            let report = cleanup_completed_backups(&backup.state_directory);
            assert_eq!(report.removed_directories, 1);
            assert!(report.warnings.is_empty());
            assert!(!path.exists(), "方案 B 包含仅在备份中存在的原件");
        }
    }

    #[test]
    fn cleanup_removes_rolled_back_batches_after_pending_is_cleared() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("remote-harness-state.json");
        std::fs::write(&source, b"old").unwrap();
        let mut batch = pending(directory.path());
        batch
            .stage_json("remote-harness-state.json", &json!({"threadPins":[]}))
            .unwrap();
        batch.persist().unwrap();
        batch.apply().unwrap();
        recover(&batch.state_directory, None).unwrap();
        assert_eq!(std::fs::read(&source).unwrap(), b"old");
        let report = cleanup_completed_backups(&batch.state_directory);
        assert_eq!(report.removed_directories, 1);
        assert!(report.warnings.is_empty());
        assert!(!batch.backup_dir().unwrap().exists());
        assert_eq!(std::fs::read(source).unwrap(), b"old");
    }

    #[test]
    fn cleanup_preserves_entire_directory_with_unknown_names() {
        for name in [
            "user.txt",
            "before-",
            "before-abc",
            "manifest.json.x-1.tmp",
            "before-0.1-x.tmp",
            "cleanup-ready.json",
        ] {
            let directory = tempfile::tempdir().unwrap();
            let batch = pending(directory.path());
            let backup = batch.backup_dir().unwrap();
            std::fs::write(backup.join("before-0"), b"keep").unwrap();
            std::fs::write(backup.join(name), b"unknown").unwrap();
            let report = cleanup_completed_backups(&batch.state_directory);
            assert_eq!(report.removed_directories, 0, "{name}");
            assert_eq!(report.warnings.len(), 1);
            assert!(report.warnings[0].contains(&backup.display().to_string()));
            assert_eq!(std::fs::read(backup.join("before-0")).unwrap(), b"keep");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_cleanup_counts_deleted_files_when_directory_removal_fails() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        let directory = tempfile::tempdir().unwrap();
        let batch = pending(directory.path());
        let backup = batch.backup_dir().unwrap();
        let files = [
            ("before-0", b"old".as_slice()),
            ("after-0", b"staged".as_slice()),
        ];
        let expected_bytes: u64 = files.iter().map(|(_, bytes)| bytes.len() as u64).sum();
        for (name, bytes) in files {
            std::fs::write(backup.join(name), bytes).unwrap();
        }
        // 只阻止批次目录删除，允许所有子文件正常删除，稳定覆盖“已释放空间但整批收尾失败”。
        let held = OpenOptions::new()
            .read(true)
            .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
            .open(&backup)
            .unwrap();
        let partial = cleanup_completed_backups(&batch.state_directory);
        assert!(backup.exists());
        assert_eq!(std::fs::read_dir(&backup).unwrap().count(), 0);
        assert_eq!(partial.removed_directories, 0);
        assert_eq!(partial.warnings.len(), 1);
        assert_eq!(partial.reclaimed_bytes, expected_bytes);
        assert!(partial.warnings[0].contains(&backup.display().to_string()));

        drop(held);
        let retried = cleanup_completed_backups(&batch.state_directory);
        assert!(!backup.exists());
        assert_eq!(retried.removed_directories, 1);
        assert_eq!(retried.reclaimed_bytes, 0, "重试不得重复累计已经删除的文件");
        assert!(retried.warnings.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn windows_locked_backup_does_not_fail_install_and_is_cleaned_on_retry() {
        use std::os::windows::fs::OpenOptionsExt;

        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let installed = directory.path().join("installed");
        let package = directory.path().join("package");
        for path in [&state, &installed, &package] {
            std::fs::create_dir(path).unwrap();
        }
        drop(storage::Database::open(&state).unwrap());
        let previous = legacy_program_backup(&state, &installed);
        let backup = previous.backup_dir().unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(backup.join("before-0"))
            .unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(package.join(name), b"next-program").unwrap();
        }
        let installed_report = install(&state, &installed, &package).unwrap();
        assert_eq!(installed_report.cleanup.warnings.len(), 1);
        assert!(backup.exists());
        assert!(!state.join(storage::UPGRADE_PENDING).exists());
        assert_eq!(
            std::fs::read(installed.join("elves.exe")).unwrap(),
            b"next-program"
        );
        drop(held);
        let retried = install(&state, &installed, &package).unwrap();
        assert!(retried.cleanup.warnings.is_empty());
        assert!(!backup.exists());
        assert_eq!(retried.backup_files, 0);
    }

    #[test]
    fn partial_activation_rolls_back_but_external_changes_are_not_overwritten() {
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("remote-shared-settings.json");
        let second = directory.path().join("remote-instance-preferences.json");
        std::fs::write(&first, b"one").unwrap();
        std::fs::write(&second, b"two").unwrap();
        let mut pending = pending(directory.path());
        pending
            .stage_json("remote-shared-settings.json", &json!({"new":1}))
            .unwrap();
        pending
            .stage_json("remote-instance-preferences.json", &json!({"new":2}))
            .unwrap();
        std::fs::write(
            pending
                .backup_dir()
                .unwrap()
                .join(&pending.operations[1].staged),
            b"damaged",
        )
        .unwrap();
        pending.persist().unwrap();
        assert!(pending.apply().is_err());
        pending.rollback().unwrap();
        assert_eq!(std::fs::read(&first).unwrap(), b"one");
        assert_eq!(std::fs::read(&second).unwrap(), b"two");
        std::fs::write(&first, b"external").unwrap();
        assert!(pending.rollback().is_err());
        assert_eq!(std::fs::read(first).unwrap(), b"external");
    }

    #[test]
    fn invalid_business_data_never_replaces_installed_programs() {
        let directory = tempfile::tempdir().unwrap();
        let state = directory.path().join("state");
        let installed = directory.path().join("installed");
        let package = directory.path().join("package");
        for path in [&state, &installed, &package] {
            std::fs::create_dir(path).unwrap();
        }
        std::fs::write(state.join("remote-harness-state.json"), b"{broken").unwrap();
        for name in ["elves.exe", "elves-manager.exe"] {
            std::fs::write(installed.join(name), b"old").unwrap();
            std::fs::write(package.join(name), b"new").unwrap();
        }
        assert!(install(&state, &installed, &package).is_err());
        assert_eq!(std::fs::read(installed.join("elves.exe")).unwrap(), b"old");
        assert_eq!(
            std::fs::read(installed.join("elves-manager.exe")).unwrap(),
            b"old"
        );
        assert!(!state.join(storage::FILE).exists());
    }

    #[test]
    fn migration_paths_cannot_escape_user_data_or_change_proxy_files() {
        let directory = tempfile::tempdir().unwrap();
        let pending = pending(directory.path());
        for name in [
            "../outside",
            "C:/outside",
            "settings.json",
            "remote-access-key.json",
        ] {
            let operation = Operation {
                root: "state".into(),
                relative: name.into(),
                before: None,
                after: None,
                backup: "b".into(),
                staged: "a".into(),
            };
            assert!(pending.target(&operation).is_err(), "{name}");
        }
    }

    #[test]
    fn transient_conflict_retry_waits_for_lock_release_and_skips_non_conflict_errors() {
        // 1. 共享/占用冲突重试并在短暂延迟后成功。
        let mut attempts = 0usize;
        let value = retry_on_transient_conflict(
            std::time::Duration::from_millis(500),
            is_transient_lock_conflict,
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(std::io::Error::new(
                        std::io::ErrorKind::WouldBlock,
                        "temporarily locked",
                    ))
                } else {
                    Ok("acquired")
                }
            },
        )
        .unwrap();
        assert_eq!(value, "acquired");
        assert_eq!(attempts, 3);

        // 2. 非冲突错误（例如权限拒绝）必须立即失败，不空等重试预算。
        let mut denied_attempts = 0usize;
        let denied = retry_on_transient_conflict(
            std::time::Duration::from_secs(2),
            is_transient_lock_conflict,
            || -> Result<(), std::io::Error> {
                denied_attempts += 1;
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "access denied",
                ))
            },
        );
        assert!(denied.is_err());
        assert_eq!(denied_attempts, 1);

        // 3. 真实独占锁在后台短暂释放后，lock() 能成功接管。
        let directory = tempfile::tempdir().unwrap();
        let holder = lock(directory.path(), "transient.lock").unwrap();
        let release_thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            drop(holder);
        });
        let acquired = lock(directory.path(), "transient.lock").unwrap();
        drop(acquired);
        release_thread.join().unwrap();

        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{
                ERROR_ACCESS_DENIED, ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION,
                ERROR_USER_MAPPED_FILE,
            };
            use windows::core::{Error as WinError, HRESULT};
            assert!(is_transient_move_conflict(&WinError::from_hresult(
                HRESULT::from_win32(ERROR_SHARING_VIOLATION.0)
            )));
            assert!(is_transient_move_conflict(&WinError::from_hresult(
                HRESULT::from_win32(ERROR_LOCK_VIOLATION.0)
            )));
            assert!(is_transient_move_conflict(&WinError::from_hresult(
                HRESULT::from_win32(ERROR_USER_MAPPED_FILE.0)
            )));
            assert!(!is_transient_move_conflict(&WinError::from_hresult(
                HRESULT::from_win32(ERROR_ACCESS_DENIED.0)
            )));
        }
    }

    #[test]
    fn prompt_optimization_install_migration_handles_existing_db_legacy_v4_and_fresh_db() {
        // 1) 已有 harness.db + 合法旧 prompt-optimize-settings.json → 迁入 shared_settings 并删除旧文件，再次运行幂等。
        {
            let dir = tempfile::tempdir().unwrap();
            let db = storage::Database::open(dir.path()).unwrap();
            db.write(
                Domain::SharedSettings,
                &json!({"revision": 2, "values": {"conversationWidth": 1100}}),
            )
            .unwrap();
            drop(db);

            let valid_opt = json!({
                "instanceId": "codex:local",
                "model": "gpt-5.4",
                "reasoningEffort": "high",
                "style": "coding",
                "includeRecentContext": true,
                "prompts": {
                    "concise": "自定义简洁模板",
                    "structured": "自定义结构化模板",
                    "coding": "自定义编程模板"
                }
            });
            std::fs::write(
                dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
                serde_json::to_vec(&valid_opt).unwrap(),
            )
            .unwrap();

            let report = run(dir.path(), None).unwrap();
            assert!(!report.already_current);
            assert_eq!(report.imported_records.get("prompt-optimization"), Some(&1));
            assert!(
                !dir.path()
                    .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                    .exists(),
                "迁移提交后必须清理旧独立设置文件"
            );

            let stored = storage::read_only(dir.path(), Domain::SharedSettings)
                .unwrap()
                .unwrap();
            assert_eq!(stored["revision"], 3);
            assert_eq!(stored["values"]["conversationWidth"], 1100);
            assert_eq!(stored["values"]["promptOptimization"]["model"], "gpt-5.4");
            assert_eq!(
                stored["values"]["promptOptimization"]["prompts"]["coding"],
                "自定义编程模板"
            );

            // 再次安装升级必须幂等返回 already_current
            let second = run(dir.path(), None).unwrap();
            assert!(second.already_current);
        }

        // 2) 已有 harness.db + 早期本地代理 v4 格式 → 静默丢弃并清理旧文件，不破坏现有 shared_settings。
        {
            let dir = tempfile::tempdir().unwrap();
            let db = storage::Database::open(dir.path()).unwrap();
            db.write(
                Domain::SharedSettings,
                &json!({"revision": 1, "values": {"projectThreadLimit": 20}}),
            )
            .unwrap();
            drop(db);

            std::fs::write(
                dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
                serde_json::to_vec(&json!({
                    "version": 4,
                    "model": "legacy-relay-model",
                    "reasoningEffort": "medium",
                    "style": "concise",
                    "includeRecentContext": true,
                    "prompts": {"concise": "old", "structured": "old", "coding": "old"}
                }))
                .unwrap(),
            )
            .unwrap();

            let report = run(dir.path(), None).unwrap();
            assert_eq!(report.invalidated_caches, 1);
            assert!(
                !dir.path()
                    .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                    .exists()
            );
            let stored = storage::read_only(dir.path(), Domain::SharedSettings)
                .unwrap()
                .unwrap();
            assert_eq!(stored["revision"], 1);
            assert_eq!(stored["values"]["projectThreadLimit"], 20);
            assert!(stored["values"].get("promptOptimization").is_none());
        }

        // 3) 无 harness.db（全新从旧 JSON 迁移）+ remote-shared-settings.json + prompt-optimize-settings.json
        //    → legacy_present() 拦截直接开空库；安装迁移合并二者并清理旧文件。
        {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(
                dir.path().join("remote-shared-settings.json"),
                serde_json::to_vec(&json!({"revision": 4, "values": {"conversationWidth": 1200}}))
                    .unwrap(),
            )
            .unwrap();
            std::fs::write(
                dir.path().join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE),
                serde_json::to_vec(&json!({
                    "instanceId": "codex:local",
                    "model": "gpt-5.3-codex",
                    "reasoningEffort": "medium",
                    "style": "structured",
                    "includeRecentContext": false,
                    "prompts": {"concise": "a", "structured": "b", "coding": "c"}
                }))
                .unwrap(),
            )
            .unwrap();

            assert!(storage::legacy_present(dir.path()).unwrap());
            let report = run(dir.path(), None).unwrap();
            assert!(!report.already_current);
            assert_eq!(report.imported_records.get("prompt-optimization"), Some(&1));
            assert!(!dir.path().join("remote-shared-settings.json").exists());
            assert!(
                !dir.path()
                    .join(storage::LEGACY_PROMPT_OPTIMIZATION_FILE)
                    .exists()
            );
            let stored = storage::read_only(dir.path(), Domain::SharedSettings)
                .unwrap()
                .unwrap();
            assert_eq!(stored["revision"], 5);
            assert_eq!(stored["values"]["conversationWidth"], 1200);
            assert_eq!(
                stored["values"]["promptOptimization"]["model"],
                "gpt-5.3-codex"
            );
            assert_eq!(stored["values"]["promptOptimization"]["style"], "structured");
        }
    }
}
