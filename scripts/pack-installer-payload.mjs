#!/usr/bin/env node
// 用户要求将 Windows 安装包编译速度提升一倍以上（消除 NSIS 单线程固实 LZMA 4～5 分钟瓶颈）：
// 使用 Node 22 内置多线程 zstd 将 elves.exe、elves-manager.exe 与无窗口轻量回调器 elves-callback.exe 打包为自校验二进制载荷 elves-payload.zst，
// 供 NSIS 携带的轻量 Rust 解压器 crates/elves-unpack 在安装阶段流式解压并校验 SHA-256。
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";

const MAGIC = Buffer.from("ELVPAY01", "ascii");
const REQUIRED_FILES = ["elves.exe", "elves-manager.exe", "elves-callback.exe"];

if (typeof zlib.zstdCompressSync !== "function") {
  throw new Error(`当前 Node 版本（${process.version}）不支持内置 zstdCompressSync，请使用 Node 22.15+。`);
}

const args = process.argv.slice(2);
const fastMode = args.includes("--fast");
const positional = args.filter(arg => !arg.startsWith("--"));
const appDir = resolve(positional[0] || "dist/windows/app");

const t0 = performance.now();
const entries = REQUIRED_FILES.map(name => {
  const filePath = join(appDir, name);
  if (!existsSync(filePath)) {
    throw new Error(`缺少安装载荷输入文件：${filePath}`);
  }
  const data = readFileSync(filePath);
  const sha256 = createHash("sha256").update(data).digest();
  const nameBuf = Buffer.from(name, "utf8");
  return { name, nameBuf, data, sha256 };
});

const headerCount = Buffer.alloc(4);
headerCount.writeUInt32LE(entries.length, 0);

const parts = [MAGIC, headerCount];
let totalRawBytes = 0;
for (const entry of entries) {
  totalRawBytes += entry.data.length;
  const nameLen = Buffer.alloc(2);
  nameLen.writeUInt16LE(entry.nameBuf.length, 0);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeBigUInt64LE(BigInt(entry.data.length), 0);
  parts.push(nameLen, entry.nameBuf, sizeBuf, entry.sha256, entry.data);
}

const bundle = Buffer.concat(parts);
const workers = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length);
// 正式默认 L9 + LDM（128 MiB 窗口，兼顾 ~2s 极速压缩与跨 EXE 公共代码去重）；--fast 走 L3 追求极致本地打包速度。
const params = fastMode
  ? {
      [zlib.constants.ZSTD_c_compressionLevel]: 3,
      [zlib.constants.ZSTD_c_nbWorkers]: workers,
    }
  : {
      [zlib.constants.ZSTD_c_compressionLevel]: 9,
      [zlib.constants.ZSTD_c_nbWorkers]: workers,
      [zlib.constants.ZSTD_c_enableLongDistanceMatching]: 1,
      [zlib.constants.ZSTD_c_windowLog]: 27,
    };

const compressed = zlib.zstdCompressSync(bundle, { params });
const outPath = join(appDir, "elves-payload.zst");
const tempPath = `${outPath}.${process.pid}.tmp`;
try {
  writeFileSync(tempPath, compressed);
  renameSync(tempPath, outPath);
} catch (error) {
  rmSync(tempPath, { force: true });
  throw error;
}

const elapsedSec = (performance.now() - t0) / 1000;
const ratio = ((compressed.length / totalRawBytes) * 100).toFixed(1);
console.log(
  `[OK] Payload packed (${fastMode ? "zstd-fast L3" : "zstd L9+LDM"}, ${workers} workers): ` +
    `${(totalRawBytes / 1048576).toFixed(2)} MiB -> ${(compressed.length / 1048576).toFixed(2)} MiB ` +
    `(${ratio}%) in ${elapsedSec.toFixed(2)} s`,
);
