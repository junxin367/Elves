#[cfg(any(windows, target_os = "macos"))]
const DESKTOP_TAURI_COMMANDS: &[&str] = &[
    "client_startup_state",
    "client_retry_startup",
    "client_recover_authentication",
    "client_titlebar_theme",
    "client_unread_badge",
    "client_cache_status",
    "client_cache_refresh",
    "client_cache_activity",
    "client_open_session_window",
    "client_choose_inputs",
    "client_paste_inputs",
    "client_project_navigation",
    "client_update_state",
    "client_update_action",
    "client_update_check",
    "client_close_about",
];

fn main() {
    emit_desktop_build_number();
    #[cfg(windows)]
    {
        generate_bundled_tools_meta();
        // 用户要求唯一 Elves 程序直接打开本机工作区；客户端和后台沿用 asInvoker，不主动请求管理员权限。
        let mut windows = tauri_build::WindowsAttributes::new()
            .app_manifest(include_str!("windows-app-manifest.xml"));
        #[cfg(feature = "debug-edition")]
        {
            // 用户要求（2026-12-11）：Debug 并存版使用独立橙色角标图标，便于任务栏、资源管理器与 AI CUA 区分正式版。
            println!("cargo:rerun-if-changed=tauri.debug.conf.json");
            println!("cargo:rerun-if-changed=icons/elves-debug-icon.ico");
            println!("cargo:rerun-if-changed=icons/elves-debug-icon.png");
            windows = windows.window_icon_path("icons/elves-debug-icon.ico");
        }
        let attributes = tauri_build::Attributes::new()
            .windows_attributes(windows)
            .app_manifest(tauri_build::AppManifest::new().commands(DESKTOP_TAURI_COMMANDS));
        tauri_build::try_build(attributes).expect("failed to build Elves");
    }
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=tauri.macos.conf.json");
        println!("cargo:rerun-if-changed=Info.plist");
        println!("cargo:rerun-if-changed=Entitlements.plist");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon.icns");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon.png");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon-512.png");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon-256.png");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon-128.png");
        println!("cargo:rerun-if-changed=icons/elves-macos-icon-32.png");
        let attributes = tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(DESKTOP_TAURI_COMMANDS));
        tauri_build::try_build(attributes).expect("failed to build Elves for macOS");
    }
}

/// 编译期读取桌面端同版本构建号（`apps/elves/build-number.txt`，正整数 >= 1），
/// 通过 `ELVES_DESKTOP_BUILD_NUMBER` 注入程序供自动更新按 `(version, build)` 判定同版本热修及关于页展示。
fn emit_desktop_build_number() {
    use std::path::Path;

    let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let build_number_path = Path::new(&manifest_dir).join("../build-number.txt");
    println!("cargo:rerun-if-changed=../build-number.txt");
    let raw =
        std::fs::read_to_string(&build_number_path).expect("read apps/elves/build-number.txt");
    let parsed: u64 = raw
        .trim()
        .parse()
        .expect("apps/elves/build-number.txt 必须是正整数（>= 1）");
    assert!(parsed >= 1, "apps/elves/build-number.txt 必须 >= 1");
    println!("cargo:rustc-env=ELVES_DESKTOP_BUILD_NUMBER={parsed}");
}

/// 编译期预校验内嵌固定工具（rg.exe / node_repl.exe）与 `tool-manifest.json` 摘要并输出预计算清单哈希，
/// 消除每次 `--harness-service` 冷启动运行时重复对 ~18 MiB 静态字节做 SHA-256 的开销。
#[cfg(windows)]
fn generate_bundled_tools_meta() {
    use std::path::Path;

    let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let tools_root = Path::new(&manifest_dir).join("../../../tools");
    let manifest_path = tools_root.join("tool-manifest.json");
    let rg_path = tools_root.join("windows-x64/rg.exe");
    let node_path = tools_root.join("windows-x64/node_repl.exe");
    println!("cargo:rerun-if-changed=../../../tools/tool-manifest.json");
    println!("cargo:rerun-if-changed=../../../tools/windows-x64/rg.exe");
    println!("cargo:rerun-if-changed=../../../tools/windows-x64/node_repl.exe");

    let manifest_bytes = std::fs::read(&manifest_path).expect("read tool-manifest.json");
    let manifest_text = std::str::from_utf8(&manifest_bytes).expect("utf8 tool-manifest.json");
    let manifest_sha256 = sha256_hex(&manifest_bytes);

    for (label, path) in [
        ("windows-x64/rg.exe", &rg_path),
        ("windows-x64/node_repl.exe", &node_path),
    ] {
        let actual = sha256_hex(&std::fs::read(path).expect("read bundled tool"));
        assert!(
            manifest_text.to_ascii_lowercase().contains(&actual),
            "内置工具 {label} 编译期 SHA-256 ({actual}) 与 tool-manifest.json 不匹配"
        );
    }

    let code = format!("const MANIFEST_SHA256: &str = {manifest_sha256:?};\n");
    let target =
        Path::new(&std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("bundled_tools_meta.rs");
    if std::fs::read(&target).ok().as_deref() != Some(code.as_bytes()) {
        std::fs::write(target, code).expect("write bundled_tools_meta.rs");
    }
}

#[cfg(windows)]
fn sha256_hex(data: &[u8]) -> String {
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
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let compress = |state: &mut [u32; 8], block: &[u8; 64]| {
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
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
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
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    };

    let mut chunks = data.chunks_exact(64);
    for chunk in &mut chunks {
        let mut block = [0u8; 64];
        block.copy_from_slice(chunk);
        compress(&mut state, &block);
    }
    let rem = chunks.remainder();
    let mut block = [0u8; 64];
    block[..rem.len()].copy_from_slice(rem);
    block[rem.len()] = 0x80;
    if rem.len() >= 56 {
        compress(&mut state, &block);
        block = [0u8; 64];
    }
    block[56..64].copy_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    compress(&mut state, &block);

    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for word in state {
        for b in word.to_be_bytes() {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}
