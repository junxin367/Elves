//! Elves Windows 安装包轻量载荷解压器。
//!
//! 用户要求显著缩短正式安装包编译耗时（消除 NSIS 单线程固实 LZMA 4～5 分钟瓶颈）：
//! 构建期由 Node 多线程 zstd 将 `elves.exe` 与 `elves-manager.exe` 预压为 `elves-payload.zst`，
//! NSIS 安装阶段将本程序释放到临时 `$PLUGINSDIR` 执行流式解压与 SHA-256 逐文件完整性校验，
//! 本程序不安装到目标目录 `$INSTDIR`，安装结束后随 `$PLUGINSDIR` 一并清理。

use std::env;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use ruzstd::StreamingDecoder;
use sha2::{Digest, Sha256};

const MAGIC: &[u8; 8] = b"ELVPAY01";
const MAX_FILES: u32 = 64;
const MAX_NAME_LEN: usize = 128;
const COPY_BUF_LEN: usize = 256 * 1024;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("[ERROR] {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let args: Vec<PathBuf> = env::args_os().skip(1).map(PathBuf::from).collect();
    if args.len() != 2 {
        return Err("用法: elves-unpack.exe <payload.zst> <output-dir>".to_owned());
    }
    unpack_payload(&args[0], &args[1])
}

fn unpack_payload(payload_path: &Path, output_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(output_dir)
        .map_err(|err| format!("创建解压目录失败（{}）：{err}", output_dir.display()))?;

    let payload_file = File::open(payload_path)
        .map_err(|err| format!("打开安装载荷失败（{}）：{err}", payload_path.display()))?;
    let reader = BufReader::with_capacity(1024 * 1024, payload_file);
    let mut decoder = StreamingDecoder::new(reader)
        .map_err(|err| format!("初始化 zstd 解码器失败：{err}"))?;

    let mut magic = [0u8; 8];
    read_exact_checked(&mut decoder, &mut magic, "载荷魔数")?;
    if &magic != MAGIC {
        return Err("安装载荷格式不匹配（魔数校验失败）".to_owned());
    }

    let file_count = read_u32_le(&mut decoder, "文件数量")?;
    if file_count == 0 || file_count > MAX_FILES {
        return Err(format!("安装载荷文件数量异常：{file_count}"));
    }

    let mut buf = vec![0u8; COPY_BUF_LEN];
    for index in 0..file_count {
        let name_len = read_u16_le(&mut decoder, "文件名长度")? as usize;
        if name_len == 0 || name_len > MAX_NAME_LEN {
            return Err(format!("第 {index} 个条目的文件名长度非法：{name_len}"));
        }
        let mut name_bytes = vec![0u8; name_len];
        read_exact_checked(&mut decoder, &mut name_bytes, "文件名")?;
        let name = String::from_utf8(name_bytes)
            .map_err(|err| format!("第 {index} 个条目的文件名非合法 UTF-8：{err}"))?;
        validate_leaf_name(&name)?;

        let expected_size = read_u64_le(&mut decoder, "文件大小")?;
        let mut expected_sha256 = [0u8; 32];
        read_exact_checked(&mut decoder, &mut expected_sha256, "文件 SHA-256")?;

        let dest_path = output_dir.join(&name);
        let dest_file = File::create(&dest_path)
            .map_err(|err| format!("创建目标文件失败（{}）：{err}", dest_path.display()))?;
        let mut writer = BufWriter::with_capacity(COPY_BUF_LEN, dest_file);
        let mut hasher = Sha256::new();

        let mut remaining = expected_size;
        while remaining > 0 {
            let chunk_len = remaining.min(buf.len() as u64) as usize;
            let read = decoder
                .read(&mut buf[..chunk_len])
                .map_err(|err| format!("解压 {name} 时读取失败：{err}"))?;
            if read == 0 {
                return Err(format!(
                    "解压 {name} 提前结束，缺少 {remaining} 字节"
                ));
            }
            writer
                .write_all(&buf[..read])
                .map_err(|err| format!("写入 {name} 失败：{err}"))?;
            hasher.update(&buf[..read]);
            remaining -= read as u64;
        }
        writer
            .flush()
            .map_err(|err| format!("刷新 {name} 写入缓冲失败：{err}"))?;

        let actual_sha256: [u8; 32] = hasher.finalize().into();
        if actual_sha256 != expected_sha256 {
            let _ = fs::remove_file(&dest_path);
            return Err(format!("解压校验失败：{name} 的 SHA-256 不匹配"));
        }
        println!("已解压并校验 {name}（{expected_size} 字节）");
    }

    let mut trailing = [0u8; 1];
    let extra = decoder
        .read(&mut trailing)
        .map_err(|err| format!("校验载荷结尾失败：{err}"))?;
    if extra != 0 {
        return Err("安装载荷末尾存在多余数据，文件可能已损坏".to_owned());
    }
    Ok(())
}

fn validate_leaf_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains('\0')
    {
        return Err(format!("安装载荷包含非法文件名：{name:?}"));
    }
    Ok(())
}

fn read_exact_checked<R: Read>(reader: &mut R, dst: &mut [u8], label: &str) -> Result<(), String> {
    let mut offset = 0;
    while offset < dst.len() {
        match reader.read(&mut dst[offset..]) {
            Ok(0) => return Err(format!("读取{label}时意外到达文件末尾")),
            Ok(n) => offset += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(format!("读取{label}失败：{err}")),
        }
    }
    Ok(())
}

fn read_u16_le<R: Read>(reader: &mut R, label: &str) -> Result<u16, String> {
    let mut bytes = [0u8; 2];
    read_exact_checked(reader, &mut bytes, label)?;
    Ok(u16::from_le_bytes(bytes))
}

fn read_u32_le<R: Read>(reader: &mut R, label: &str) -> Result<u32, String> {
    let mut bytes = [0u8; 4];
    read_exact_checked(reader, &mut bytes, label)?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64_le<R: Read>(reader: &mut R, label: &str) -> Result<u64, String> {
    let mut bytes = [0u8; 8];
    read_exact_checked(reader, &mut bytes, label)?;
    Ok(u64::from_le_bytes(bytes))
}
