//! 单 EXE 自带本机后台所需的固定工具；只在明确启动本机后台时释放到用户缓存，不修改系统 PATH。
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::ensure;

include!(concat!(env!("OUT_DIR"), "/bundled_tools_meta.rs"));

const READY_STAMP: &str = ".ready";
const MANIFEST: &[u8] = include_bytes!("../../../../tools/tool-manifest.json");
const FILES: &[(&str, &[u8])] = &[
    ("tool-manifest.json", MANIFEST),
    (
        "windows-x64/rg.exe",
        include_bytes!("../../../../tools/windows-x64/rg.exe"),
    ),
    (
        "windows-x64/node_repl.exe",
        include_bytes!("../../../../tools/windows-x64/node_repl.exe"),
    ),
    (
        "windows-x64/LICENSE-MIT.txt",
        include_bytes!("../../../../tools/windows-x64/LICENSE-MIT.txt"),
    ),
    (
        "windows-x64/LICENSE-UNLICENSE.txt",
        include_bytes!("../../../../tools/windows-x64/LICENSE-UNLICENSE.txt"),
    ),
    (
        "windows-x64/LICENSE-NODE.txt",
        include_bytes!("../../../../tools/windows-x64/LICENSE-NODE.txt"),
    ),
];

fn regular_target(path: &Path) -> anyhow::Result<Option<std::fs::Metadata>> {
    if let Ok(metadata) = std::fs::symlink_metadata(path) {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            !metadata.file_type().is_symlink() && metadata.file_attributes() & 0x400 == 0,
            "本机工具缓存不能是符号链接或重解析点"
        );
        return Ok(Some(metadata));
    }
    Ok(None)
}

fn expected_ready_stamp() -> String {
    let mut stamp = format!("v1:{MANIFEST_SHA256}\n");
    for &(name, bytes) in FILES {
        stamp.push_str(&format!("{name}:{}\n", bytes.len()));
    }
    stamp
}

/// 常规启动快检：版本隔离目录已按 `MANIFEST_SHA256` 区分，若完成哨兵与全部目标文件（非符号链接/重解析点）
/// 字节长度均精确匹配，则跳过 ~18 MiB 全量读盘比对；缺失或长度异常时自动回落完整校验与原子释放。
fn fast_verified(directory: &Path) -> anyhow::Result<bool> {
    let stamp_path = directory.join(READY_STAMP);
    if regular_target(&stamp_path)?.is_none() {
        return Ok(false);
    }
    let Ok(saved_stamp) = std::fs::read_to_string(&stamp_path) else {
        return Ok(false);
    };
    if saved_stamp != expected_ready_stamp() {
        return Ok(false);
    }
    for &(name, bytes) in FILES {
        let target = directory.join(name);
        let Some(metadata) = regular_target(&target)? else {
            return Ok(false);
        };
        if !metadata.is_file() || metadata.len() != bytes.len() as u64 {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn prepare(state_directory: &Path) -> anyhow::Result<PathBuf> {
    // 固定版本工具随 Elves 客户端内嵌；独立代理管理器不重复携带这些执行工具。
    // 内嵌工具 SHA-256 已在 build.rs 编译期校验，此处复用预计算 MANIFEST_SHA256 并优先走哨兵+长度快检。
    std::fs::create_dir_all(state_directory)?;
    let cache = state_directory.join("tool-runtime");
    regular_target(&cache)?;
    std::fs::create_dir_all(&cache)?;
    let directory = cache.join(MANIFEST_SHA256);
    regular_target(&directory)?;
    std::fs::create_dir_all(&directory)?;
    let bin_directory = directory.join("windows-x64");
    regular_target(&bin_directory)?;
    std::fs::create_dir_all(&bin_directory)?;
    ensure!(
        directory
            .canonicalize()?
            .starts_with(state_directory.canonicalize()?),
        "本机工具缓存目录越界"
    );
    if fast_verified(&directory)? {
        return Ok(directory);
    }
    for &(name, bytes) in FILES {
        let target = directory.join(name);
        regular_target(&target)?;
        if std::fs::read(&target).is_ok_and(|saved| saved == bytes) {
            continue;
        }
        let mut temporary = tempfile::NamedTempFile::new_in(target.parent().unwrap())?;
        temporary.write_all(bytes)?;
        temporary.as_file().sync_all()?;
        if let Err(error) = temporary.persist(&target) {
            // 两个客户端同时首次启动时，另一进程可能已写入同一份已校验工具。
            ensure!(
                std::fs::read(&target).is_ok_and(|saved| saved == bytes),
                "释放本机工具失败：{error}"
            );
        }
    }
    let stamp_path = directory.join(READY_STAMP);
    regular_target(&stamp_path)?;
    if let Ok(mut temporary) = tempfile::NamedTempFile::new_in(&directory)
        && temporary
            .write_all(expected_ready_stamp().as_bytes())
            .is_ok()
    {
        let _ = temporary.persist(&stamp_path);
    }
    Ok(directory)
}
