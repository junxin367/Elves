//! 带 `(size, mtime)` 实时一致性校验的进程内有界 LRU 文件读取缓存。
//!
//! 设计依据：常驻 `elves-cmd mcp` 模式下，Agent 连续执行 `rg`、`outline`、`slice`、`head`、`tail`、`jq`
//! 往往反复扫描同一批源码文件。通过校验文件元数据 `(len, modified)`：
//! - 文件未变时直接命中内存 `Arc<String>`，省去重复打开文件与 UTF-8 校验开销；
//! - 文件一旦被编辑器或构建脚本修改，`modified` / `len` 立即失配并自动刷新，绝不返回脏缓存；
//! - 单文件上限 2 MiB、总容量上限 64 MiB、最多 1024 个条目，超限按最近最少使用（LRU 序号）淘汰。

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

pub const MAX_CACHE_TOTAL_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_CACHE_SINGLE_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_CACHE_ENTRIES: usize = 1024;

struct CacheEntry {
    len: u64,
    modified: Option<SystemTime>,
    content: Arc<String>,
    last_access_tick: u64,
}

struct CacheState {
    entries: HashMap<PathBuf, CacheEntry>,
    total_bytes: usize,
    tick: u64,
    hits: u64,
    misses: u64,
}

#[derive(Clone)]
pub struct FileReadCache {
    inner: Arc<Mutex<CacheState>>,
}

impl Default for FileReadCache {
    fn default() -> Self {
        Self::new()
    }
}

impl FileReadCache {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(CacheState {
                entries: HashMap::new(),
                total_bytes: 0,
                tick: 0,
                hits: 0,
                misses: 0,
            })),
        }
    }

    /// 读取 UTF-8 文本文件（二进制含 NUL 字节的文件返回 `InvalidData`，供 `rg` 自动跳过二进制文件）。
    pub fn read_text(&self, path: &Path) -> io::Result<Arc<String>> {
        let meta = std::fs::metadata(path)?;
        if !meta.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "目标路径不是普通文件",
            ));
        }
        let len = meta.len();
        let modified = meta.modified().ok();

        if len <= MAX_CACHE_SINGLE_FILE_BYTES {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let next_tick = guard.tick.wrapping_add(1);
            let cached_arc = guard.entries.get_mut(path).and_then(|entry| {
                if entry.len == len && entry.modified.is_some() && entry.modified == modified {
                    entry.last_access_tick = next_tick;
                    Some(Arc::clone(&entry.content))
                } else {
                    None
                }
            });
            if let Some(content) = cached_arc {
                guard.tick = next_tick;
                guard.hits = guard.hits.saturating_add(1);
                return Ok(content);
            }
            guard.misses = guard.misses.saturating_add(1);
        }

        let bytes = std::fs::read(path)?;
        if bytes.iter().take(8192).any(|&b| b == 0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "检测到二进制文件（含 NUL 字节）",
            ));
        }
        let text = String::from_utf8(bytes)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned());
        let arc = Arc::new(text);

        if len <= MAX_CACHE_SINGLE_FILE_BYTES && arc.len() <= MAX_CACHE_TOTAL_BYTES {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.tick = guard.tick.wrapping_add(1);
            let tick = guard.tick;
            if let Some(prev) = guard.entries.remove(path) {
                guard.total_bytes = guard.total_bytes.saturating_sub(prev.content.len());
            }
            evict_until_fits(&mut guard, arc.len());
            guard.total_bytes = guard.total_bytes.saturating_add(arc.len());
            guard.entries.insert(
                path.to_path_buf(),
                CacheEntry {
                    len,
                    modified,
                    content: Arc::clone(&arc),
                    last_access_tick: tick,
                },
            );
        }
        Ok(arc)
    }

    #[cfg(test)]
    pub fn stats(&self) -> (u64, u64, usize) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (guard.hits, guard.misses, guard.entries.len())
    }
}

fn evict_until_fits(state: &mut CacheState, incoming_bytes: usize) {
    while (state.entries.len() >= MAX_CACHE_ENTRIES
        || state.total_bytes.saturating_add(incoming_bytes) > MAX_CACHE_TOTAL_BYTES)
        && !state.entries.is_empty()
    {
        let oldest_key = state
            .entries
            .iter()
            .min_by_key(|(_, entry)| entry.last_access_tick)
            .map(|(k, _)| k.clone());
        let Some(key) = oldest_key else {
            break;
        };
        if let Some(removed) = state.entries.remove(&key) {
            state.total_bytes = state.total_bytes.saturating_sub(removed.content.len());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_hits_unchanged_file_invalidates_on_edit_and_rejects_binary() {
        let temp = tempfile::tempdir().expect("tempdir");
        let file = temp.path().join("sample.txt");
        std::fs::write(&file, "line1\nline2\n").expect("write");

        let cache = FileReadCache::new();
        let first = cache.read_text(&file).expect("first read");
        assert_eq!(first.as_str(), "line1\nline2\n");
        let second = cache.read_text(&file).expect("second read");
        assert!(
            Arc::ptr_eq(&first, &second),
            "未修改文件应命中同一 Arc 缓存"
        );
        let (hits, misses, _) = cache.stats();
        assert_eq!((hits, misses), (1, 1));

        // 修改文件长度/内容后必须立即失效重读，绝不返回脏数据
        std::fs::write(&file, "line1\nline2\nline3-updated\n").expect("update");
        let third = cache.read_text(&file).expect("third read");
        assert!(third.contains("line3-updated"));

        // 含 NUL 的二进制文件返回 InvalidData
        let bin = temp.path().join("bin.dat");
        std::fs::write(&bin, b"abc\0def").expect("write bin");
        let err = cache.read_text(&bin).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}
