use std::fs;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub(crate) const MAX_LOG_FILE_BYTES: u64 = 30 * 1024 * 1024;
/// 用户要求（2026-11-29）：诊断日志超过上限时不能整个清空，保留最近两份历史（`.1` 最新、`.2` 次之）。
pub(crate) const LOG_HISTORY_FILES: usize = 2;

pub(crate) fn history_path(path: &Path, index: usize) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

/// 调用方须已持有 `file` 的独占锁。多个进程长期持有同一日志的句柄，改名会让它们继续写进历史文件，
/// 因此先把现有内容复制到历史文件，再原地清空。复制必须用持锁句柄：Windows 的锁会拒绝其他句柄读取。
/// 历史副本写失败时仍清空以守住上限，并把失败原因返回给调用方记入日志。
pub(crate) fn rotate_if_append_would_exceed(
    file: &mut fs::File,
    path: &Path,
    incoming_bytes: u64,
) -> io::Result<Option<io::Error>> {
    let current_len = file.metadata()?.len();
    if current_len.saturating_add(incoming_bytes) <= MAX_LOG_FILE_BYTES {
        file.seek(SeekFrom::End(0))?;
        return Ok(None);
    }
    let history_error = (current_len > 0)
        .then(|| copy_to_history(file, path).err())
        .flatten();
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    Ok(history_error)
}

fn copy_to_history(file: &mut fs::File, path: &Path) -> io::Result<()> {
    let pending = history_path(path, 0);
    file.seek(SeekFrom::Start(0))?;
    // 先写完整的临时副本，成功后才挪动已有历史，复制中途失败不会丢掉旧历史。
    let copied = (|| {
        let mut output = fs::File::create(&pending)?;
        io::copy(&mut *file, &mut output)?;
        output.flush()
    })();
    if let Err(error) = copied {
        let _ = fs::remove_file(&pending);
        return Err(error);
    }
    for index in (1..LOG_HISTORY_FILES).rev() {
        let from = history_path(path, index);
        if from.exists() {
            fs::rename(&from, history_path(path, index + 1))?;
        }
    }
    fs::rename(&pending, history_path(path, 1))
}
