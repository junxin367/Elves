// 用户要求缩短网页改动后的编译：公开资源只在这个轻量 crate 内嵌一次，供 Harness 和客户端共用。
// 扫描规则与 scripts/harness-resources.mjs、Android build.gradle 保持一致；正式程序仍包含全部资源。
// 启动优化：在编译期纯标准库预计算各文件 SHA-256 与清单摘要，避免客户端和 Harness 冷启动各重算一遍 11+ MiB SHA-256。
use std::fmt::Write as _;
use std::path::Path;

fn main() {
    // 构建脚本可能跨 worktree 复用；必须读取运行时的包路径，监视路径也按当前包相对解析。
    // 不能把首次编译脚本时的 CARGO_MANIFEST_DIR 固化到可执行文件，否则会嵌入另一个检出的网页。
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let root = Path::new(&manifest).join("../../assets/harness");
    println!("cargo:rerun-if-changed=../../assets/harness");
    println!("cargo:rerun-if-changed=../../assets/harness/resource-revision.txt");
    println!("cargo:rerun-if-changed=../../assets/harness/app");
    println!("cargo:rerun-if-changed=../../assets/harness/app/chunks");
    let workspace_islands_entry = root.join("app/workspace-islands.js");
    assert!(
        workspace_islands_entry.is_file(),
        "缺少工作区前端构建产物 {}，请先在仓库根目录执行 `npm run workspace:build`",
        workspace_islands_entry.display()
    );
    let workspace_islands_css = root.join("app/workspace-islands.css");
    assert!(
        workspace_islands_css.is_file(),
        "缺少工作区前端构建产物 {}，请先在仓库根目录执行 `npm run workspace:build`",
        workspace_islands_css.display()
    );
    let revision = std::fs::read_to_string(root.join("resource-revision.txt"))
        .expect("missing web resource revision")
        .trim()
        .parse::<u64>()
        .expect("invalid web resource revision");
    assert!(revision > 0, "web resource revision must be positive");
    let mut resources = Vec::new();
    walk(&root, &root, &mut resources);
    resources.sort();

    let mut manifest_hasher = Sha256::new();
    let mut legacy_code = String::from("static WEB_ASSETS: &[WebAsset] = &[\n");
    let mut entry_code = String::from("static WEB_ASSET_ENTRIES: &[WebAssetEntry] = &[\n");
    for (route, mime, rel_path, file) in resources {
        println!("cargo:rerun-if-changed=../../assets/harness/{rel_path}");
        let bytes = std::fs::read(&file).expect("read web asset for sha256");
        let digest = sha256_hex(&bytes);
        for field in [route.as_bytes(), mime.as_bytes()] {
            manifest_hasher.update(&(field.len() as u64).to_be_bytes());
            manifest_hasher.update(field);
        }
        manifest_hasher.update(&(bytes.len() as u64).to_be_bytes());
        manifest_hasher.update(&(digest.len() as u64).to_be_bytes());
        manifest_hasher.update(digest.as_bytes());

        writeln!(
            &mut legacy_code,
            "    ({route:?}, {mime:?}, include_bytes!({file:?})),"
        )
        .unwrap();
        writeln!(
            &mut entry_code,
            "    WebAssetEntry {{ path: {route:?}, content_type: {mime:?}, bytes: include_bytes!({file:?}), sha256: {digest:?} }},"
        )
        .unwrap();
    }
    legacy_code.push_str("];\n");
    entry_code.push_str("];\n");
    let manifest_version = hex_lower(&manifest_hasher.finalize());
    let mut code = String::with_capacity(legacy_code.len() + entry_code.len() + 128);
    code.push_str(&legacy_code);
    code.push_str(&entry_code);
    writeln!(
        &mut code,
        "static WEB_ASSETS_MANIFEST_VERSION: &str = {manifest_version:?};"
    )
    .unwrap();

    let target = Path::new(&std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("web_assets.rs");
    // 扫描到的文件集合与内容摘要均未变时不重写生成文件，避免仅有时间戳变化也让 Rust 重新解析资源表。
    if std::fs::read(&target).ok().as_deref() != Some(code.as_bytes()) {
        std::fs::write(target, code).expect("write web asset table");
    }
}

fn walk(
    root: &Path,
    directory: &Path,
    resources: &mut Vec<(String, &'static str, String, String)>,
) {
    for entry in std::fs::read_dir(directory).expect("read web assets") {
        let path = entry.expect("read web asset entry").path();
        let relative = path
            .strip_prefix(root)
            .expect("web asset under root")
            .to_string_lossy()
            .replace('\\', "/");
        // 代理管理器拥有独立的 Tauri 资源；Harness 不再内嵌供应商和会话管理页面。
        if relative == "management" || relative.starts_with("management/") {
            continue;
        }
        if path.is_dir() {
            println!("cargo:rerun-if-changed=../../assets/harness/{relative}");
            walk(root, &path, resources);
            continue;
        }
        // 缓存恢复页及脚本独立提供（no-store），不进入版本壳清单；同时排除构建期元数据 app/manifest.json。
        if matches!(
            relative.as_str(),
            "cache-recovery.html" | "cache-recovery.js" | "app/manifest.json"
        ) {
            continue;
        }
        let mime = match path.extension().and_then(|value| value.to_str()) {
            Some("html") => "text/html; charset=utf-8",
            Some("js" | "mjs") => "application/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") => "application/json; charset=utf-8",
            Some("png") => "image/png",
            Some("svg") => "image/svg+xml",
            Some("webmanifest") => "application/manifest+json; charset=utf-8",
            _ => continue,
        };
        let route = if relative == "index.html" {
            "/".to_owned()
        } else {
            format!("/{relative}")
        };
        resources.push((
            route,
            mime,
            relative,
            path.canonicalize()
                .expect("canonical web asset path")
                .to_string_lossy()
                .into_owned(),
        ));
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_lower(&hasher.finalize())
}

fn hex_lower(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 纯标准库 FIPS 180-4 SHA-256 实现，避免给轻量 `elves-assets` 增加 build-dependencies 改动 Cargo.lock。
struct Sha256 {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            block: [0; 64],
            block_len: 0,
            total_len: 0,
        }
    }

    fn update(&mut self, mut input: &[u8]) {
        self.total_len += input.len() as u64;
        if self.block_len > 0 {
            let take = (64 - self.block_len).min(input.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&input[..take]);
            self.block_len += take;
            input = &input[take..];
            if self.block_len == 64 {
                let block = self.block;
                self.compress(&block);
                self.block_len = 0;
            }
        }
        while input.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&input[..64]);
            self.compress(&block);
            input = &input[64..];
        }
        if !input.is_empty() {
            self.block[..input.len()].copy_from_slice(input);
            self.block_len = input.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len * 8;
        self.block[self.block_len] = 0x80;
        self.block_len += 1;
        if self.block_len > 56 {
            self.block[self.block_len..].fill(0);
            let block = self.block;
            self.compress(&block);
            self.block_len = 0;
        }
        self.block[self.block_len..56].fill(0);
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.block;
        self.compress(&block);
        let mut out = [0u8; 32];
        for (i, &word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}
