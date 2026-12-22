fn main() {
    for path in [
        "tauri.conf.json",
        "tauri.macos.conf.json",
        "Info.plist",
        "Entitlements.plist",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    #[cfg(target_os = "macos")]
    for icon in [
        "icons/macos-icon.icns",
        "icons/macos-icon.png",
        "icons/macos-icon-512.png",
        "icons/macos-icon-256.png",
        "icons/macos-icon-128.png",
        "icons/macos-icon-32.png",
    ] {
        println!("cargo:rerun-if-changed={icon}");
    }
    tauri_build::build();
}
